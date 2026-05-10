/**
 * import-sessions.ts
 *
 * One-shot: reads ~/.claude/projects/(**)/*.jsonl, distills each session with
 * a local Ollama chat model, writes a markdown file per session under
 * vault/knowledge/extracted-sessions/{project}/. Idempotent via .mcp-cache/imported.json.
 *
 * Usage:
 *   tsx scripts/import-sessions.ts --dry-run        # show what would run
 *   tsx scripts/import-sessions.ts                  # run (needs Ollama running)
 *   tsx scripts/import-sessions.ts --project=foo    # only sessions matching project name
 *   tsx scripts/import-sessions.ts --limit=5        # cap to N sessions
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadConfig, knowledgeDir, importedTrackerPath } from "../src/config.js";

const HOME = os.homedir();
const cfg = await loadConfig();
const VAULT = cfg.vaultPath;
const OUT_ROOT = path.join(knowledgeDir(cfg), "extracted-sessions");
const TRACKER = importedTrackerPath(cfg);

const OLLAMA_URL = cfg.ollamaUrl;
const CHAT_MODEL = cfg.chatModel;
const NUM_CTX = 32768;
const MAX_INPUT_CHARS = 80_000;   // ~20k tokens; leaves headroom in 32k ctx
const CONCURRENCY = 1;            // one at a time keeps GPU/CPU sane on a laptop

type Args = { dryRun: boolean; project?: string; limit?: number };

function parseArgs(): Args {
  const a: Args = { dryRun: false };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--dry-run") a.dryRun = true;
    else if (arg.startsWith("--project=")) a.project = arg.slice("--project=".length);
    else if (arg.startsWith("--limit=")) a.limit = Number(arg.slice("--limit=".length));
  }
  return a;
}

type RawSession = {
  sessionId: string;
  account: string;
  projectSlug: string;
  projectName: string;
  filepath: string;
  firstTimestamp: string;
  lastTimestamp: string;
  text: string;
  estTokens: number;
};

async function discoverAccounts(): Promise<Array<{ name: string; projectsDir: string }>> {
  const accounts: Array<{ name: string; projectsDir: string }> = [];
  const def = path.join(HOME, ".claude", "projects");
  try { await fs.access(def); accounts.push({ name: "default", projectsDir: def }); } catch {}
  const entries = await fs.readdir(HOME, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!e.name.startsWith(".claude-")) continue;
    const projectsDir = path.join(HOME, e.name, "projects");
    try {
      await fs.access(projectsDir);
      accounts.push({ name: e.name.slice(".claude-".length), projectsDir });
    } catch {}
  }
  return accounts.sort((a, b) => a.name.localeCompare(b.name));
}

function projectNameFromSlug(slug: string): string {
  const parts = slug.replace(/^-/, "").split("-");
  if (parts.length === 0) return slug;
  return parts.slice(-2).join("/") || slug;
}

async function* walkJsonlForAccount(
  account: string, projectsDir: string
): AsyncGenerator<{ filepath: string; projectSlug: string; account: string }> {
  let projects;
  try {
    projects = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(projectsDir, p.name);
    const files = await fs.readdir(dir);
    for (const f of files) {
      if (f.endsWith(".jsonl")) {
        yield { filepath: path.join(dir, f), projectSlug: p.name, account };
      }
    }
  }
}

async function readSession(filepath: string, projectSlug: string, account: string): Promise<RawSession | null> {
  const raw = await fs.readFile(filepath, "utf8");
  const lines = raw.split("\n").filter(Boolean);
  let sessionId = path.basename(filepath, ".jsonl");
  let firstTs = "";
  let lastTs = "";
  const blocks: string[] = [];

  for (const line of lines) {
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    const ts = r.timestamp ?? "";
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
    if (r.sessionId) sessionId = r.sessionId;

    if (r.type === "user") {
      const content = r.message?.content;
      if (typeof content === "string" && content.trim()) {
        blocks.push(`### user\n${content}`);
      } else if (Array.isArray(content)) {
        const text = content
          .filter((c: any) => c?.type === "text" && typeof c.text === "string")
          .map((c: any) => c.text)
          .join("\n");
        if (text.trim()) blocks.push(`### user\n${text}`);
      }
    } else if (r.type === "assistant") {
      const content = r.message?.content;
      if (Array.isArray(content)) {
        const texts: string[] = [];
        for (const c of content) {
          if (c?.type === "text" && typeof c.text === "string") texts.push(c.text);
          else if (c?.type === "tool_use" && c.name) texts.push(`[tool: ${c.name}]`);
        }
        if (texts.length) blocks.push(`### assistant\n${texts.join("\n")}`);
      }
    }
  }

  if (blocks.length === 0) return null;

  const text = blocks.join("\n\n");
  return {
    sessionId,
    account,
    projectSlug,
    projectName: projectNameFromSlug(projectSlug),
    filepath,
    firstTimestamp: firstTs,
    lastTimestamp: lastTs,
    text,
    estTokens: Math.ceil(text.length / 4),
  };
}

async function loadTracker(): Promise<Set<string>> {
  try {
    const raw = await fs.readFile(TRACKER, "utf8");
    return new Set(JSON.parse(raw) as string[]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw e;
  }
}

async function saveTracker(set: Set<string>): Promise<void> {
  await fs.mkdir(path.dirname(TRACKER), { recursive: true });
  await fs.writeFile(TRACKER, JSON.stringify([...set].sort(), null, 2), "utf8");
}

const SYSTEM_PROMPT = `Sos un destilador de sesiones de coding asistido. Recibís una transcripción cruda
(user/assistant) y devolvés un markdown estructurado con SÓLO lo que vale la pena recordar.

Estructura obligatoria:

# {título conciso, sustantivo, en el idioma de la sesión}

## Contexto
2-4 líneas: qué proyecto, qué problema, por qué.

## Decisiones técnicas
Lista de decisiones tomadas, con su razón. Una línea cada una.

## Snippets relevantes
Código que vale la pena conservar. Bloques con el lenguaje. Si no hay, omitir la sección.

## Bloqueos / pendientes
Lo que quedó sin resolver o requiere seguimiento. Si no hay, omitir.

## Tags
Lista de keywords para búsqueda futura, separadas por coma.

REGLAS:
- Descartá: small talk, retries de comandos, falsos arranques, tool calls que no aportan info.
- No copies texto literal salvo que sea código o un comando exacto que valga conservar.
- Si la sesión no tiene contenido técnico real (ej. solo "hola, probando"), devolvé exactamente: SKIP
- Sé denso. Mejor 200 palabras útiles que 800 redundantes.
- Mantené el idioma original (si la sesión fue en español, devolvé en español).
- Devolvé SOLO el markdown, sin texto introductorio tipo "Aquí está..." ni cierres.`;

function outPath(s: RawSession): string {
  const date = (s.firstTimestamp || s.lastTimestamp || "").slice(0, 10) || "undated";
  const shortId = s.sessionId.slice(0, 8);
  return path.join(OUT_ROOT, s.account, s.projectName, `${date}-${shortId}.md`);
}

async function ollamaChat(system: string, user: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: CHAT_MODEL,
      stream: false,
      options: { num_ctx: NUM_CTX, temperature: 0.2 },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama chat failed: ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { message?: { content?: string } };
  return (json.message?.content ?? "").trim();
}

function cleanOutput(raw: string): string {
  let text = raw.trim();

  // Strip leading non-markdown chatter before the first heading.
  const firstH = text.search(/^#\s/m);
  if (firstH > 0) text = text.slice(firstH);

  // Find the Tags section and truncate at the first "end-marker" after it.
  const tagsIdx = text.search(/^##\s+Tags\b/im);
  if (tagsIdx !== -1) {
    const afterTags = text.slice(tagsIdx);
    const cut = afterTags.search(/\n\s*(---|####?\s|##\s(?!\s*Tags\b)|#\s)/i);
    if (cut !== -1) {
      text = text.slice(0, tagsIdx + cut).trimEnd();
    }
  }

  // Drop trailing conversational closers — loop until stable so stacked
  // closers ("Si tienes... ¡Espero ayudar!") all get removed.
  const closer = /\n+(Si tienes? .*|If you (?:have|need).*|Espero (?:que )?(?:esto|haya).*|¡?Espero ayudar.*|Avis(?:ame|adme).*|Let me know.*|Hope (?:this|that).*)\s*$/i;
  let prev: string;
  do {
    prev = text;
    text = text.replace(closer, "").trimEnd();
  } while (text !== prev);

  return text;
}

async function distill(s: RawSession): Promise<{ ok: boolean; reason?: string }> {
  let body = s.text;
  let truncated = false;
  if (body.length > MAX_INPUT_CHARS) {
    body = body.slice(0, MAX_INPUT_CHARS);
    truncated = true;
  }

  const raw = await ollamaChat(SYSTEM_PROMPT, body);
  const text = cleanOutput(raw);

  if (text === "SKIP" || text.length < 50) {
    return { ok: false, reason: "skipped (no useful content)" };
  }

  const frontmatter =
    `---\n` +
    `session_id: ${s.sessionId}\n` +
    `account: ${s.account}\n` +
    `project: ${s.projectName}\n` +
    `date: ${(s.firstTimestamp || "").slice(0, 10)}\n` +
    `source: ${path.relative(os.homedir(), s.filepath)}\n` +
    (truncated ? `truncated: true\n` : "") +
    `distilled_with: ${CHAT_MODEL}\n` +
    `---\n\n`;

  const dest = outPath(s);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, frontmatter + text + "\n", "utf8");
  return { ok: true };
}

async function checkOllama(): Promise<void> {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`);
    if (!res.ok) throw new Error(String(res.status));
    const json = (await res.json()) as { models?: Array<{ name: string }> };
    const has = json.models?.some((m) => m.name === CHAT_MODEL || m.name === `${CHAT_MODEL}:latest`);
    if (!has) {
      throw new Error(`Model ${CHAT_MODEL} not found in Ollama. Run: ollama pull ${CHAT_MODEL}`);
    }
  } catch (e) {
    throw new Error(`Cannot reach Ollama at ${OLLAMA_URL}: ${(e as Error).message}`);
  }
}

async function main() {
  const args = parseArgs();
  const tracker = await loadTracker();

  const accounts = await discoverAccounts();
  console.log(`Accounts: ${accounts.map((a) => a.name).join(", ") || "(none)"}`);

  const all: RawSession[] = [];
  for (const acc of accounts) {
    for await (const { filepath, projectSlug, account } of walkJsonlForAccount(acc.name, acc.projectsDir)) {
      const s = await readSession(filepath, projectSlug, account);
      if (!s) continue;
      if (args.project && !s.projectName.includes(args.project)) continue;
      if (tracker.has(s.sessionId)) continue;
      all.push(s);
    }
  }

  all.sort((a, b) => (a.firstTimestamp < b.firstTimestamp ? -1 : 1));
  const sessions = args.limit ? all.slice(0, args.limit) : all;

  const totalInTok = sessions.reduce((acc, s) => acc + Math.min(s.estTokens, MAX_INPUT_CHARS / 4), 0);

  console.log(`\nSessions to process: ${sessions.length} (skipped ${tracker.size} already imported)`);
  console.log(`Est. input tokens:   ~${totalInTok.toLocaleString()}`);
  console.log(`Model:               ${CHAT_MODEL} (local, $0)`);

  if (args.dryRun) {
    console.log(`\nFirst ${Math.min(10, sessions.length)} sessions in queue:`);
    sessions.slice(0, 10).forEach((s) => {
      console.log(`  ${s.estTokens.toString().padStart(7)} tok  ${s.account}/${s.projectName}/${s.sessionId.slice(0, 8)}  ${s.firstTimestamp.slice(0, 10)}`);
    });
    console.log(`\n(dry-run — Ollama not called, no files written)`);
    return;
  }

  await checkOllama();

  let done = 0, written = 0, skipped = 0;
  const queue = [...sessions];
  const t0 = Date.now();

  async function worker() {
    while (queue.length) {
      const s = queue.shift();
      if (!s) return;
      const sStart = Date.now();
      try {
        const r = await distill(s);
        if (r.ok) written++; else skipped++;
        tracker.add(s.sessionId);
        done++;
        await saveTracker(tracker);
        const sec = ((Date.now() - sStart) / 1000).toFixed(1);
        process.stdout.write(`  [${done}/${sessions.length}] ${r.ok ? "OK" : "SKIP"}  ${s.account}/${s.projectName}/${s.sessionId.slice(0, 8)}  ${sec}s\n`);
      } catch (e) {
        console.error(`  [${done + 1}/${sessions.length}] ERROR ${s.sessionId.slice(0, 8)}: ${(e as Error).message}`);
        done++;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${totalSec}s.`);
  console.log(`  written: ${written}`);
  console.log(`  skipped: ${skipped}`);
  console.log(`\nNext: in Claude Code, call reindex_knowledge to embed the new notes.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
