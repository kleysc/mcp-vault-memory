/**
 * register-accounts.ts
 *
 * Registers this MCP server in Claude Code config for the default account
 * and every ~/.claude-* multi-account dir. Idempotent.
 *
 * Usage:
 *   tsx scripts/register-accounts.ts                  # auto-discover all accounts
 *   tsx scripts/register-accounts.ts --dry-run        # show what would change
 *   tsx scripts/register-accounts.ts --only=setlife   # only register in one account
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { loadConfig } from "../src/config.js";

const HOME = os.homedir();
const SERVER_NAME = "mcp-vault-memory";

type Args = { dryRun: boolean; only?: string };

function parseArgs(): Args {
  const a: Args = { dryRun: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--dry-run") a.dryRun = true;
    else if (arg.startsWith("--only=")) a.only = arg.slice("--only=".length);
  }
  return a;
}

type ConfigFile = { mcpServers?: Record<string, unknown> } & Record<string, unknown>;

type Account = { name: string; configFile: string };

async function discoverAccounts(): Promise<Account[]> {
  const out: Account[] = [];
  // Default account: ~/.claude.json
  try { await fs.access(path.join(HOME, ".claude.json")); out.push({ name: "default", configFile: path.join(HOME, ".claude.json") }); } catch {}

  // Multi-account: CLAUDE_CONFIG_DIR=~/.claude-<name> stores its config inside that dir.
  const entries = await fs.readdir(HOME, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(".claude-")) continue;
    const dir = path.join(HOME, e.name);
    const candidates = [path.join(dir, ".claude.json"), path.join(dir, "claude.json")];
    let found: string | undefined;
    for (const c of candidates) {
      try { await fs.access(c); found = c; break; } catch {}
    }
    // If no config file exists yet, create an empty one — Claude Code will populate on next launch.
    const configFile = found ?? path.join(dir, ".claude.json");
    out.push({ name: e.name.slice(".claude-".length), configFile });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function readConfig(p: string): Promise<ConfigFile> {
  try {
    const raw = await fs.readFile(p, "utf8");
    return JSON.parse(raw) as ConfigFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

async function writeConfig(p: string, cfg: ConfigFile): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

function which(bin: string): string {
  try {
    return execSync(`command -v ${bin}`, { encoding: "utf8" }).trim();
  } catch {
    throw new Error(`Required binary not found in PATH: ${bin}`);
  }
}

function buildEntry(vaultPath: string, ollamaUrl: string, embedModel: string, chatModel: string) {
  // Resolve absolute paths because Claude Code may launch the MCP server with a
  // minimal PATH that excludes the user's package manager bin dir (e.g. /opt/homebrew/bin).
  const repoRoot = path.resolve(new URL("..", import.meta.url).pathname);
  const entryPoint = path.join(repoRoot, "src", "index.ts");
  const npxPath = which("npx");
  const nodePath = which("node");
  // PATH passed to the child includes the dirs of node and npx so that `npx -y tsx`
  // can spawn nested processes.
  const childPath = [...new Set([path.dirname(nodePath), path.dirname(npxPath), "/usr/bin", "/bin"])].join(":");
  return {
    type: "stdio",
    command: npxPath,
    args: ["-y", "tsx", entryPoint],
    env: {
      PATH: childPath,
      VAULT_PATH: vaultPath,
      OLLAMA_URL: ollamaUrl,
      EMBED_MODEL: embedModel,
      CHAT_MODEL: chatModel,
    },
  };
}

async function main() {
  const args = parseArgs();
  const cfg = await loadConfig();
  if (!cfg.vaultPath) {
    console.error("ERROR: vaultPath not configured. Run `mcp-vault-memory init` first.");
    process.exit(1);
  }
  const entry = buildEntry(cfg.vaultPath, cfg.ollamaUrl, cfg.embedModel, cfg.chatModel);

  let accounts = await discoverAccounts();
  if (args.only) accounts = accounts.filter((a) => a.name === args.only);
  if (accounts.length === 0) {
    console.log("No Claude Code accounts found.");
    return;
  }

  for (const acc of accounts) {
    const file = await readConfig(acc.configFile);
    const servers = (file.mcpServers ?? {}) as Record<string, unknown>;
    const existing = servers[SERVER_NAME];
    const same = existing && JSON.stringify(existing) === JSON.stringify(entry);
    if (same) {
      console.log(`  ✓ ${acc.name.padEnd(12)} already registered`);
      continue;
    }
    servers[SERVER_NAME] = entry;
    file.mcpServers = servers;
    if (args.dryRun) {
      console.log(`  [DRY] ${acc.name.padEnd(12)} would ${existing ? "update" : "add"} → ${acc.configFile}`);
    } else {
      await writeConfig(acc.configFile, file);
      console.log(`  ${existing ? "↻" : "+"} ${acc.name.padEnd(12)} ${existing ? "updated" : "added"} → ${acc.configFile}`);
    }
  }

  if (!args.dryRun) {
    console.log(`\nRestart any active Claude Code sessions to pick up the changes.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
