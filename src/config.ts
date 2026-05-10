import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

export type Config = {
  vaultPath: string;
  ollamaUrl: string;
  embedModel: string;
  chatModel: string;
  /** Per-request timeout for the Ollama embeddings endpoint (ms). */
  embedTimeoutMs: number;
};

const DEFAULTS = {
  ollamaUrl: "http://localhost:11434",
  embedModel: "mxbai-embed-large",
  chatModel: "qwen2.5:7b",
  embedTimeoutMs: 15000,
};

export function configFilePath(): string {
  return path.join(os.homedir(), ".config", "mcp-vault-memory", "config.json");
}

export async function loadConfig(opts: { required?: boolean } = {}): Promise<Config> {
  let fileCfg: Partial<Config> = {};
  const cfgPath = configFilePath();
  try {
    const raw = await fs.readFile(cfgPath, "utf8");
    fileCfg = JSON.parse(raw) as Partial<Config>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  const vaultPath = process.env.VAULT_PATH ?? fileCfg.vaultPath ?? "";
  if (!vaultPath && opts.required !== false) {
    throw new Error(
      `VAULT_PATH not configured. Run \`mcp-vault-memory init\` or set VAULT_PATH env var. ` +
      `Config file searched: ${cfgPath}`
    );
  }

  return {
    vaultPath,
    ollamaUrl: process.env.OLLAMA_URL ?? fileCfg.ollamaUrl ?? DEFAULTS.ollamaUrl,
    embedModel: process.env.EMBED_MODEL ?? fileCfg.embedModel ?? DEFAULTS.embedModel,
    chatModel: process.env.CHAT_MODEL ?? fileCfg.chatModel ?? DEFAULTS.chatModel,
    embedTimeoutMs: Number(process.env.EMBED_TIMEOUT_MS ?? fileCfg.embedTimeoutMs ?? DEFAULTS.embedTimeoutMs),
  };
}

export async function saveConfig(cfg: Config): Promise<void> {
  const p = configFilePath();
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

export function memoryDir(cfg: Config): string { return path.join(cfg.vaultPath, "memory"); }
export function knowledgeDir(cfg: Config): string { return path.join(cfg.vaultPath, "knowledge"); }
export function cacheDir(cfg: Config): string { return path.join(cfg.vaultPath, ".mcp-cache"); }
export function embeddingsPath(cfg: Config): string { return path.join(cacheDir(cfg), "embeddings.json"); }
export function dbPath(cfg: Config): string { return path.join(cacheDir(cfg), "index.db"); }
export function importedTrackerPath(cfg: Config): string { return path.join(cacheDir(cfg), "imported.json"); }
