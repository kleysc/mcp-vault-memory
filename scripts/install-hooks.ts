/**
 * install-hooks.ts
 *
 * Registers the Stop hook in every Claude Code account's settings.json. Idempotent.
 * The hook calls scripts/vault-hook.ts which decides whether to checkpoint.
 *
 * Usage:
 *   tsx scripts/install-hooks.ts                # install in all accounts
 *   tsx scripts/install-hooks.ts --dry-run
 *   tsx scripts/install-hooks.ts --only=setlife
 *   tsx scripts/install-hooks.ts --uninstall    # remove the hook
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";

const HOME = os.homedir();
const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const HOOK_SCRIPT = path.join(REPO_ROOT, "scripts", "vault-hook.ts");
const HOOK_ID = "mcp-vault-memory:stop";   // marker so we can find/update our entry

type Args = { dryRun: boolean; only?: string; uninstall: boolean };

function parseArgs(): Args {
  const a: Args = { dryRun: false, uninstall: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--dry-run") a.dryRun = true;
    else if (arg === "--uninstall") a.uninstall = true;
    else if (arg.startsWith("--only=")) a.only = arg.slice("--only=".length);
  }
  return a;
}

function which(bin: string): string {
  return execSync(`command -v ${bin}`, { encoding: "utf8" }).trim();
}

async function discoverSettings(): Promise<Array<{ name: string; path: string }>> {
  const out: Array<{ name: string; path: string }> = [];
  const def = path.join(HOME, ".claude", "settings.json");
  try { await fs.access(path.dirname(def)); out.push({ name: "default", path: def }); } catch {}
  const entries = await fs.readdir(HOME, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(".claude-")) continue;
    out.push({ name: e.name.slice(".claude-".length), path: path.join(HOME, e.name, "settings.json") });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function readSettings(p: string): Promise<Record<string, unknown>> {
  try { return JSON.parse(await fs.readFile(p, "utf8")); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return {}; throw e; }
}

async function writeSettings(p: string, s: Record<string, unknown>) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(s, null, 2) + "\n", "utf8");
}

type HookEntry = {
  matcher?: string;
  hooks: Array<{ type: "command"; command: string; timeout?: number; description?: string }>;
};

function buildHookEntry(): HookEntry {
  const npx = which("npx");
  const node = which("node");
  // Wrap in env so PATH includes the dirs of node/npx for the spawned `claude` later.
  const childPath = [...new Set([path.dirname(node), path.dirname(npx), "/usr/bin", "/bin"])].join(":");
  return {
    hooks: [{
      type: "command",
      command: `PATH="${childPath}:$PATH" ${npx} -y tsx ${HOOK_SCRIPT}`,
      timeout: 10,
      description: HOOK_ID,
    }],
  };
}

function isOurEntry(entry: HookEntry): boolean {
  return entry.hooks?.some((h) => h.description === HOOK_ID);
}

async function main() {
  const args = parseArgs();
  let accounts = await discoverSettings();
  if (args.only) accounts = accounts.filter((a) => a.name === args.only);
  if (accounts.length === 0) { console.log("No accounts found."); return; }

  const newEntry = args.uninstall ? null : buildHookEntry();

  for (const acc of accounts) {
    const settings = await readSettings(acc.path);
    const hooks = (settings.hooks as Record<string, HookEntry[]> | undefined) ?? {};
    const stopHooks = hooks.Stop ?? [];

    // Drop any prior entry of ours.
    const filtered = stopHooks.filter((e) => !isOurEntry(e));
    const beforeCount = stopHooks.length;
    const afterCount = filtered.length;
    const hadOurs = beforeCount !== afterCount;

    if (args.uninstall) {
      if (!hadOurs) { console.log(`  ✓ ${acc.name.padEnd(12)} no hook to remove`); continue; }
      hooks.Stop = filtered;
      if (hooks.Stop.length === 0) delete hooks.Stop;
      settings.hooks = hooks;
      if (args.dryRun) console.log(`  [DRY] ${acc.name.padEnd(12)} would remove hook`);
      else { await writeSettings(acc.path, settings); console.log(`  − ${acc.name.padEnd(12)} hook removed`); }
      continue;
    }

    const updated = [...filtered, newEntry!];
    hooks.Stop = updated;
    settings.hooks = hooks;
    const action = hadOurs ? "updated" : "added";
    if (args.dryRun) console.log(`  [DRY] ${acc.name.padEnd(12)} would ${action} hook → ${acc.path}`);
    else { await writeSettings(acc.path, settings); console.log(`  ${hadOurs ? "↻" : "+"} ${acc.name.padEnd(12)} hook ${action}`); }
  }

  if (!args.dryRun && !args.uninstall) {
    console.log(`\nHook log will be written to ~/.config/mcp-vault-memory/hook.log`);
    console.log(`Restart any active Claude Code sessions to pick up the changes.`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
