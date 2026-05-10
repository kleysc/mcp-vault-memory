/**
 * install-commands.ts
 *
 * Copies the slash commands from the repo's commands dir into every Claude Code
 * account's commands directory. Idempotent.
 *
 * Usage:
 *   tsx scripts/install-commands.ts                # install in all accounts
 *   tsx scripts/install-commands.ts --dry-run
 *   tsx scripts/install-commands.ts --only=setlife
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();
const REPO_ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const SRC_DIR = path.join(REPO_ROOT, "commands");

type Args = { dryRun: boolean; only?: string };

function parseArgs(): Args {
  const a: Args = { dryRun: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--dry-run") a.dryRun = true;
    else if (arg.startsWith("--only=")) a.only = arg.slice("--only=".length);
  }
  return a;
}

async function discoverAccountDirs(): Promise<Array<{ name: string; commandsDir: string }>> {
  const out: Array<{ name: string; commandsDir: string }> = [];
  // Default
  const defDir = path.join(HOME, ".claude");
  try { await fs.access(defDir); out.push({ name: "default", commandsDir: path.join(defDir, "commands") }); } catch {}
  // Multi-account
  const entries = await fs.readdir(HOME, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(".claude-")) continue;
    out.push({
      name: e.name.slice(".claude-".length),
      commandsDir: path.join(HOME, e.name, "commands"),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function listCommands(): Promise<string[]> {
  const entries = await fs.readdir(SRC_DIR);
  return entries.filter((f) => f.endsWith(".md"));
}

async function main() {
  const args = parseArgs();
  let accounts = await discoverAccountDirs();
  if (args.only) accounts = accounts.filter((a) => a.name === args.only);
  if (accounts.length === 0) { console.log("No Claude Code accounts found."); return; }

  const commands = await listCommands();
  if (commands.length === 0) { console.log(`No commands found in ${SRC_DIR}`); return; }

  for (const acc of accounts) {
    if (!args.dryRun) await fs.mkdir(acc.commandsDir, { recursive: true });
    for (const cmd of commands) {
      const src = path.join(SRC_DIR, cmd);
      const dst = path.join(acc.commandsDir, cmd);
      const newContent = await fs.readFile(src, "utf8");
      let existing: string | null = null;
      try { existing = await fs.readFile(dst, "utf8"); } catch {}
      if (existing === newContent) {
        console.log(`  ✓ ${acc.name.padEnd(12)} ${cmd} unchanged`);
        continue;
      }
      if (args.dryRun) {
        console.log(`  [DRY] ${acc.name.padEnd(12)} ${cmd} → ${dst}`);
      } else {
        await fs.writeFile(dst, newContent, "utf8");
        console.log(`  ${existing ? "↻" : "+"} ${acc.name.padEnd(12)} ${cmd} ${existing ? "updated" : "added"}`);
      }
    }
  }
  if (!args.dryRun) console.log(`\nRestart Claude Code sessions to pick up the new commands.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
