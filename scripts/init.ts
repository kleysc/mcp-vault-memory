/**
 * init.ts
 *
 * Interactive setup wizard. Asks for vault path, validates Ollama, ensures
 * the embedding/chat models are pulled, writes config to ~/.config/mcp-vault-memory/config.json.
 *
 * Usage:
 *   tsx scripts/init.ts
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig, configFilePath, type Config } from "../src/config.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLAUDE_MD_TEMPLATE = path.join(REPO_ROOT, "templates", "CLAUDE.md");

const DEFAULTS = {
  vaultPath: path.join(os.homedir(), "vault-memory"),
  ollamaUrl: "http://localhost:11434",
  embedModel: "mxbai-embed-large",
  chatModel: "qwen2.5:7b",
  embedTimeoutMs: 15000,
};

async function ask(rl: readline.Interface, prompt: string, def: string): Promise<string> {
  const ans = (await rl.question(`${prompt} [${def}]: `)).trim();
  return ans || def;
}

async function ensureVaultDirs(vault: string): Promise<void> {
  for (const sub of ["memory", "knowledge", "knowledge/extracted-sessions", ".mcp-cache"]) {
    await fs.mkdir(path.join(vault, sub), { recursive: true });
  }
}

async function checkOllama(url: string): Promise<{ ok: boolean; models: string[]; error?: string }> {
  try {
    const res = await fetch(`${url}/api/tags`);
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` };
    const json = (await res.json()) as { models?: Array<{ name: string }> };
    return { ok: true, models: (json.models ?? []).map((m) => m.name) };
  } catch (e) {
    return { ok: false, models: [], error: (e as Error).message };
  }
}

async function pullModelIfMissing(url: string, model: string, present: string[]): Promise<void> {
  const has = present.some((m) => m === model || m === `${model}:latest` || m.startsWith(`${model}:`));
  if (has) {
    console.log(`  ✓ ${model} already pulled`);
    return;
  }
  console.log(`  ⬇  pulling ${model} ...`);
  const res = await fetch(`${url}/api/pull`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false }),
  });
  if (!res.ok) throw new Error(`pull failed: ${res.status} ${await res.text()}`);
  console.log(`  ✓ ${model} pulled`);
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log(`mcp-vault-memory setup\n`);

  const existing = await loadConfig({ required: false }).catch(() => null);
  const seed = existing && existing.vaultPath ? existing : { ...DEFAULTS };

  const vaultPath = path.resolve(await ask(rl, "Vault path", seed.vaultPath));
  const ollamaUrl = await ask(rl, "Ollama URL", seed.ollamaUrl);
  const embedModel = await ask(rl, "Embedding model", seed.embedModel);
  const chatModel = await ask(rl, "Chat model (for distillation)", seed.chatModel);
  const embedTimeoutMs = Number(await ask(rl, "Embed timeout (ms)", String(seed.embedTimeoutMs ?? DEFAULTS.embedTimeoutMs)));

  rl.close();

  const cfg: Config = { vaultPath, ollamaUrl, embedModel, chatModel, embedTimeoutMs };

  console.log(`\nValidating ...`);
  const ollama = await checkOllama(ollamaUrl);
  if (!ollama.ok) {
    console.error(`✗ Ollama unreachable at ${ollamaUrl}: ${ollama.error}`);
    console.error(`  Start it with: ollama serve`);
    process.exit(1);
  }
  console.log(`  ✓ Ollama reachable (${ollama.models.length} models)`);

  await pullModelIfMissing(ollamaUrl, embedModel, ollama.models);
  await pullModelIfMissing(ollamaUrl, chatModel, ollama.models);

  await ensureVaultDirs(vaultPath);
  console.log(`  ✓ vault structure ready at ${vaultPath}`);

  await saveConfig(cfg);
  console.log(`  ✓ config saved to ${configFilePath()}`);

  // Install CLAUDE.md so Claude Code prefers the vault over its built-in memory.
  // We write it at $HOME by default — applies to any session arriving from
  // ~/ or any subfolder.
  const claudeMdRl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const claudeMdDefault = path.join(os.homedir(), "CLAUDE.md");
  const claudeMdAns = (await claudeMdRl.question(
    `Write CLAUDE.md (vault preference instructions) to [${claudeMdDefault}] (empty = skip): `,
  )).trim();
  claudeMdRl.close();
  if (claudeMdAns !== "skip" && claudeMdAns !== "no") {
    const target = path.resolve(claudeMdAns || claudeMdDefault);
    try {
      const tpl = await fs.readFile(CLAUDE_MD_TEMPLATE, "utf8");
      const existed = await fs.access(target).then(() => true).catch(() => false);
      if (existed) {
        console.log(`  ! ${target} already exists — leaving it alone. Merge manually if needed.`);
      } else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, tpl, "utf8");
        console.log(`  ✓ CLAUDE.md written to ${target}`);
      }
    } catch (e) {
      console.error(`  ! could not write CLAUDE.md: ${(e as Error).message}`);
    }
  }

  console.log(`\nNext steps:`);
  console.log(`  1. Register the MCP server in every Claude Code account:`);
  console.log(`     npm run register`);
  console.log(`  2. Install slash commands (/vault, /concise, /verbose):`);
  console.log(`     npm run install-commands`);
  console.log(`  3. (Recommended) Install the auto-checkpoint Stop hook:`);
  console.log(`     npm run install-hooks`);
  console.log(`  4. (Optional) Import past Claude Code session history:`);
  console.log(`     npm run import -- --dry-run    # estimate scope`);
  console.log(`     npm run import                 # run, ~30s per session, $0`);
  console.log(`  5. Restart Claude Code and try: "qué proyectos tengo guardados"`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
