/**
 * vault-hook.ts
 *
 * Stop hook handler. Reads the Claude Code Stop event from stdin, applies a
 * triviality heuristic, and if the session is non-trivial, spawns a headless
 * Claude process to run /vault on the transcript.
 *
 * Triviality rules (skip if ANY is true):
 *   1. Fewer than MIN_USER_TURNS user prompts in the session.
 *   2. Zero meaningful tool uses (Edit, Write, MultiEdit, NotebookEdit, or Bash
 *      with side-effecting commands).
 *   3. Only mcp-vault-memory tool calls (pure reads, nothing to checkpoint).
 *
 * Logs decisions to ~/.config/mcp-vault-memory/hook.log.
 */

import { promises as fs, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";

const MIN_USER_TURNS = 3;
const MEANINGFUL_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SIDE_EFFECT_BASH = /\b(git\s+(commit|push|merge|reset)|npm\s+(install|i|publish)|pnpm\s+(add|install)|yarn\s+add|mv|rm|mkdir|cp\s+|tee\s+|>\s*\S|>>\s*\S)\b/;
const VAULT_MCP_PREFIX = "mcp__mcp-vault-memory__";

const LOG_PATH = path.join(os.homedir(), ".config", "mcp-vault-memory", "hook.log");
const LOCK_PATH = path.join(os.homedir(), ".config", "mcp-vault-memory", "hook.lock");
const SENTINEL_ENV = "CLAUDE_VAULT_HOOK_RUNNING";
/** Lock is considered stale after this many ms — long enough that a real /vault distillation would have finished. */
const STALE_LOCK_MS = 5 * 60 * 1000;

type HookInput = {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  stop_hook_active?: boolean;
};

type Decision = {
  ts: string;
  session_id: string;
  cwd: string;
  decision: "SKIP" | "RUN";
  reason: string;
  user_turns: number;
  meaningful_tool_uses: number;
  vault_only: boolean;
};

async function appendLog(d: Decision) {
  await fs.mkdir(path.dirname(LOG_PATH), { recursive: true });
  await fs.appendFile(LOG_PATH, JSON.stringify(d) + "\n", "utf8");
}

function readStdinSync(): string {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

function analyzeTranscript(transcriptPath: string): {
  userTurns: number;
  meaningfulToolUses: number;
  hadAnyToolUse: boolean;
  vaultOnly: boolean;
} {
  let userTurns = 0;
  let meaningfulToolUses = 0;
  let hadAnyToolUse = false;
  let onlyVaultToolCalls = true;

  const raw = readFileSync(transcriptPath, "utf8");
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }

    if (r.type === "user") {
      const content = r.message?.content;
      let isRealPrompt = false;
      if (typeof content === "string" && content.trim()) isRealPrompt = true;
      else if (Array.isArray(content)) {
        isRealPrompt = content.some((c: any) => c?.type === "text" && typeof c.text === "string" && c.text.trim());
      }
      if (isRealPrompt) userTurns++;
    } else if (r.type === "assistant") {
      const content = r.message?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c?.type !== "tool_use") continue;
        hadAnyToolUse = true;
        const name: string = c.name ?? "";
        if (!name.startsWith(VAULT_MCP_PREFIX)) onlyVaultToolCalls = false;
        if (MEANINGFUL_TOOLS.has(name)) {
          meaningfulToolUses++;
        } else if (name === "Bash") {
          const cmd: string = c.input?.command ?? "";
          if (SIDE_EFFECT_BASH.test(cmd)) meaningfulToolUses++;
        }
      }
    }
  }
  return {
    userTurns,
    meaningfulToolUses,
    hadAnyToolUse,
    vaultOnly: hadAnyToolUse && onlyVaultToolCalls,
  };
}

async function main() {
  // Re-entrancy guard: don't trigger ourselves recursively when we spawn claude.
  if (process.env[SENTINEL_ENV] === "1") {
    process.exit(0);
  }

  const stdin = readStdinSync();
  let input: HookInput = {};
  try { input = JSON.parse(stdin) as HookInput; } catch {}

  const transcript = input.transcript_path;
  const sessionId = input.session_id ?? "?";
  const cwd = input.cwd ?? "?";
  const ts = new Date().toISOString();

  if (!transcript) {
    await appendLog({
      ts, session_id: sessionId, cwd,
      decision: "SKIP", reason: "no transcript_path",
      user_turns: 0, meaningful_tool_uses: 0, vault_only: false,
    });
    process.exit(0);
  }

  const a = analyzeTranscript(transcript);

  let decision: "SKIP" | "RUN" = "RUN";
  let reason = "passed heuristic";

  if (a.userTurns < MIN_USER_TURNS) {
    decision = "SKIP"; reason = `< ${MIN_USER_TURNS} user turns`;
  } else if (a.meaningfulToolUses === 0) {
    decision = "SKIP"; reason = "no meaningful tool uses";
  } else if (a.vaultOnly) {
    decision = "SKIP"; reason = "only vault MCP reads";
  }

  await appendLog({
    ts, session_id: sessionId, cwd, decision, reason,
    user_turns: a.userTurns,
    meaningful_tool_uses: a.meaningfulToolUses,
    vault_only: a.vaultOnly,
  });

  if (decision === "SKIP") process.exit(0);

  // Single-flight lock. If another vault hook is mid-distillation, skip with a
  // clear log entry so the user can correlate against hook.log.
  const lockTaken = await acquireHookLock();
  if (!lockTaken) {
    await appendLog({
      ts, session_id: sessionId, cwd,
      decision: "SKIP", reason: "another vault hook holds the lock",
      user_turns: a.userTurns,
      meaningful_tool_uses: a.meaningfulToolUses,
      vault_only: a.vaultOnly,
    });
    process.exit(0);
  }

  // Spawn `claude -p /vault` in the background, detached, with sentinel env so
  // its own Stop hook is a no-op. Output goes to hook.log too. The spawned
  // child is responsible for releasing the lock when it exits — we wrap the
  // command in a sh -c that runs claude and removes the lock unconditionally.
  const log = await fs.open(LOG_PATH, "a");
  // `trap ... EXIT` runs even if the shell receives SIGTERM/SIGKILL on its
  // children, guaranteeing the lock is released. Plain `;` would leak the lock
  // on hard kills.
  const cmd = `trap "rm -f ${JSON.stringify(LOCK_PATH)}" EXIT; claude -p /vault --resume ${JSON.stringify(sessionId)}`;
  const child = spawn("sh", ["-c", cmd], {
    cwd: cwd && cwd !== "?" ? cwd : undefined,
    env: { ...process.env, [SENTINEL_ENV]: "1" },
    detached: true,
    stdio: ["ignore", log.fd, log.fd],
  });
  child.unref();
  await log.close();
  process.exit(0);
}

async function acquireHookLock(): Promise<boolean> {
  await fs.mkdir(path.dirname(LOCK_PATH), { recursive: true });
  try {
    const fh = await fs.open(LOCK_PATH, "wx");
    await fh.write(`${process.pid}\n${new Date().toISOString()}\n`);
    await fh.close();
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // Lock present — is it stale?
    try {
      const stat = await fs.stat(LOCK_PATH);
      if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
        await fs.unlink(LOCK_PATH).catch(() => {});
        // One retry after clearing the stale lock.
        try {
          const fh = await fs.open(LOCK_PATH, "wx");
          await fh.write(`${process.pid}\n${new Date().toISOString()}\n`);
          await fh.close();
          return true;
        } catch { return false; }
      }
    } catch {}
    return false;
  }
}

main().catch(async (e) => {
  try {
    await fs.mkdir(path.dirname(LOG_PATH), { recursive: true });
    await fs.appendFile(LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), error: (e as Error).message }) + "\n", "utf8");
  } catch {}
  process.exit(0); // never block Claude Code on hook failure
});
