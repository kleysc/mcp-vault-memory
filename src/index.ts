import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { promises as fs, appendFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { reindex, query } from "./knowledge.js";
import { openDb, buildIndex, keywordSearch, listSessions, pathsMatchingFilter, type SessionFilter } from "./db.js";
import { loadConfig, memoryDir, embeddingsPath, dbPath, cacheDir } from "./config.js";
import { safeProjectName, assertWithin } from "./safe-path.js";

const cfg = await loadConfig();
const MEMORY_DIR = memoryDir(cfg);
const INDEX_PATH = embeddingsPath(cfg);
const DB_PATH = dbPath(cfg);
process.env.OLLAMA_URL = cfg.ollamaUrl;
process.env.EMBED_MODEL = cfg.embedModel;
process.env.EMBED_TIMEOUT_MS = String(cfg.embedTimeoutMs);
const VAULT = cfg.vaultPath;

// File-based logging — stderr is captured by Claude Code but invisible to the user.
const LOG_PATH = path.join(os.homedir(), ".config", "mcp-vault-memory", "server.log");
function log(...args: unknown[]) {
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${args.map(String).join(" ")}\n`);
  } catch { /* never let logging break the request */ }
}

function asString(v: unknown, name: string): string {
  if (typeof v !== "string" || !v) throw new Error(`${name} must be a non-empty string`);
  return v;
}
function asOptionalString(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  return v || undefined;
}
function asOptionalNumber(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  throw new Error(`${name} must be a number`);
}
function asOptionalDate(v: unknown, name: string): string | undefined {
  const s = asOptionalString(v, name);
  if (!s) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`${name} must be YYYY-MM-DD`);
  return s;
}

async function getDb() {
  await fs.mkdir(cacheDir(cfg), { recursive: true });
  return openDb(DB_PATH);
}

function fmtSession(r: { path: string; account: string | null; project: string | null; date: string | null; title: string; tags: string[] }): string {
  const head = `${r.date ?? "????"}  ${r.account ?? "?"}/${r.project ?? "?"}`;
  const title = r.title ? ` — ${r.title}` : "";
  const tags = r.tags.length ? `\n  tags: ${r.tags.slice(0, 8).join(", ")}` : "";
  return `${head}${title}\n  path: ${r.path}${tags}`;
}

const SLOTS = ["current-feature", "next-steps", "decisions", "architecture", "blockers"] as const;
type Slot = (typeof SLOTS)[number];

async function readSlot(project: string, slot: Slot): Promise<string> {
  const safe = safeProjectName(project);
  const file = path.join(MEMORY_DIR, safe, `${slot}.md`);
  await fs.mkdir(MEMORY_DIR, { recursive: true });
  await assertWithin(MEMORY_DIR, file);
  try {
    return await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

async function writeSlot(project: string, slot: Slot, body: string): Promise<void> {
  const safe = safeProjectName(project);
  const dir = path.join(MEMORY_DIR, safe);
  await fs.mkdir(dir, { recursive: true });
  await assertWithin(MEMORY_DIR, dir);
  const file = path.join(dir, `${slot}.md`);
  const stamp = new Date().toISOString();
  const content = `---\nupdated: ${stamp}\nproject: ${safe}\nslot: ${slot}\n---\n\n${body.trim()}\n`;
  await fs.writeFile(file, content, "utf8");
}

async function loadProjectContext(project: string): Promise<string> {
  const safe = safeProjectName(project);
  const parts: string[] = [`# Context: ${safe}`, ""];
  for (const slot of SLOTS) {
    const body = await readSlot(safe, slot);
    if (!body.trim()) continue;
    parts.push(`## ${slot}`, "", body.trim(), "");
  }
  if (parts.length === 2) return `No saved context for project "${safe}".`;
  return parts.join("\n");
}

async function listProjects(): Promise<string[]> {
  try {
    const entries = await fs.readdir(MEMORY_DIR, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

const server = new Server(
  { name: "mcp-vault-memory", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "load_project_context",
      description: "Load project memory (current feature, next steps, decisions, architecture, blockers). Call when user names a project or asks 'dónde estábamos / where did we leave off / retomamos'.",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string", description: "Project name (folder under vault/memory/)." } },
        required: ["project"],
      },
    },
    {
      name: "save_session_state",
      description: "Persist project memory at end of session. Call on 'guardá / save / me voy / cerremos' or before context-clearing. Each field overwrites its slot.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          current_feature: { type: "string" },
          next_steps: { type: "string" },
          decisions: { type: "string" },
          architecture: { type: "string" },
          blockers: { type: "string" },
        },
        required: ["project"],
      },
    },
    {
      name: "list_projects",
      description: "List projects with saved memory.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "query_knowledge",
      description: "Semantic search over user's distilled past sessions and notes. Use first for open questions about decisions, design, code history, 'alguna vez / how did I / qué decisiones'. Filters: project, account, since (YYYY-MM-DD), until, tag.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          domain: { type: "string", description: "Optional: subfolder under knowledge/ (e.g. 'bitcoin')." },
          project: { type: "string", description: "Optional: filter by project (substring match)." },
          account: { type: "string", description: "Optional: default | personal | libreria | setlife." },
          since: { type: "string", description: "Optional: YYYY-MM-DD lower bound." },
          until: { type: "string", description: "Optional: YYYY-MM-DD upper bound." },
          tag: { type: "string", description: "Optional: exact tag match (lowercase)." },
          top_k: { type: "number", description: "Default 3." },
        },
        required: ["query"],
      },
    },
    {
      name: "keyword_search",
      description: "BM25 full-text search. Use for exact identifiers: PR/issue numbers, function names, env vars, file paths, error messages. Same filters as query_knowledge.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          project: { type: "string" },
          account: { type: "string" },
          since: { type: "string" },
          until: { type: "string" },
          tag: { type: "string" },
          top_k: { type: "number", description: "Default 10." },
        },
        required: ["query"],
      },
    },
    {
      name: "list_sessions",
      description: "List session metadata (no body), sorted by date desc. Use for temporal queries: 'el último / la última vez / latest / qué hice ayer'. Combine with project/account/tag filters. Follow up with query_knowledge for detail.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          account: { type: "string" },
          since: { type: "string" },
          until: { type: "string" },
          tag: { type: "string" },
          limit: { type: "number", description: "Default 20, max 200." },
        },
      },
    },
    {
      name: "reindex_knowledge",
      description: "Rebuild embeddings + SQLite + FTS indexes. Incremental by mtime. Run after adding new notes.",
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string", description: "Optional subfolder under knowledge/." },
        },
      },
    },
  ],
}));

function buildFilter(r: Record<string, unknown>): SessionFilter {
  return {
    project: asOptionalString(r.project, "project"),
    account: asOptionalString(r.account, "account"),
    since: asOptionalDate(r.since, "since"),
    until: asOptionalDate(r.until, "until"),
    tag: asOptionalString(r.tag, "tag"),
  };
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  const a = (args ?? {}) as Record<string, unknown>;
  const t0 = Date.now();
  try {
    if (name === "load_project_context") {
      const project = asString(a.project, "project");
      const text = await loadProjectContext(project);
      log("load_project_context", project, `${Date.now() - t0}ms`);
      return { content: [{ type: "text", text }] };
    }

    if (name === "save_session_state") {
      const project = asString(a.project, "project");
      const map: Record<string, Slot> = {
        current_feature: "current-feature",
        next_steps: "next-steps",
        decisions: "decisions",
        architecture: "architecture",
        blockers: "blockers",
      };
      const written: string[] = [];
      for (const [key, slot] of Object.entries(map)) {
        const v = a[key];
        if (typeof v === "string" && v.trim()) {
          await writeSlot(project, slot, v);
          written.push(slot);
        }
      }
      log("save_session_state", project, `wrote=[${written.join(",")}]`, `${Date.now() - t0}ms`);
      return {
        content: [{
          type: "text",
          text: written.length
            ? `Saved [${written.join(", ")}] for project "${project}".`
            : `No fields provided. Nothing written.`,
        }],
      };
    }

    if (name === "list_projects") {
      const projects = await listProjects();
      log("list_projects", projects.length, `${Date.now() - t0}ms`);
      return {
        content: [{
          type: "text",
          text: projects.length ? projects.map((p) => `- ${p}`).join("\n") : "No projects saved yet.",
        }],
      };
    }

    if (name === "query_knowledge") {
      const q = asString(a.query, "query");
      const filter = buildFilter(a);
      const hasFilter = Object.values(filter).some(Boolean);
      let allowedPaths: Set<string> | undefined;
      if (hasFilter) {
        const db = await getDb();
        try { allowedPaths = pathsMatchingFilter(db, filter); } finally { db.close(); }
        if (allowedPaths.size === 0) {
          log("query_knowledge", JSON.stringify(filter), "no notes match filter");
          return { content: [{ type: "text", text: "No notes match the given filters." }] };
        }
      }
      const hits = await query(INDEX_PATH, q, {
        domain: asOptionalString(a.domain, "domain"),
        topK: asOptionalNumber(a.top_k, "top_k"),
        allowedPaths,
      });
      log("query_knowledge", JSON.stringify({ q, filter, hits: hits.length }), `${Date.now() - t0}ms`);
      if (hits.length === 0) return { content: [{ type: "text", text: "No matches." }] };
      const text = hits
        .map((h) => `## ${h.path} (chunk ${h.chunkId}, score ${h.score.toFixed(3)})\n\n${h.text}`)
        .join("\n\n---\n\n");
      return { content: [{ type: "text", text }] };
    }

    if (name === "keyword_search") {
      const q = asString(a.query, "query");
      const filter = buildFilter(a);
      const limit = asOptionalNumber(a.top_k, "top_k") ?? 10;
      const db = await getDb();
      try {
        const hits = keywordSearch(db, q, filter, limit);
        log("keyword_search", JSON.stringify({ q, filter, hits: hits.length }), `${Date.now() - t0}ms`);
        if (hits.length === 0) return { content: [{ type: "text", text: "No matches." }] };
        const text = hits
          .map((h) => `## ${h.path} (score ${h.score.toFixed(2)})\n${h.date ?? "?"}  ${h.account ?? "?"}/${h.project ?? "?"}${h.title ? ` — ${h.title}` : ""}\n\n${h.snippet}`)
          .join("\n\n---\n\n");
        return { content: [{ type: "text", text }] };
      } finally { db.close(); }
    }

    if (name === "list_sessions") {
      const filter = buildFilter(a);
      const limit = asOptionalNumber(a.limit, "limit") ?? 20;
      const db = await getDb();
      try {
        const rows = listSessions(db, filter, limit);
        log("list_sessions", JSON.stringify({ filter, rows: rows.length }), `${Date.now() - t0}ms`);
        if (rows.length === 0) return { content: [{ type: "text", text: "No sessions match." }] };
        return { content: [{ type: "text", text: rows.map(fmtSession).join("\n\n") }] };
      } finally { db.close(); }
    }

    if (name === "reindex_knowledge") {
      const domain = asOptionalString(a.domain, "domain");
      const stats = await reindex(VAULT, INDEX_PATH, domain);
      const db = await getDb();
      let dbStats;
      try { dbStats = await buildIndex(db, VAULT); } finally { db.close(); }
      log("reindex_knowledge", JSON.stringify({ domain, stats, dbStats }), `${Date.now() - t0}ms`);
      return {
        content: [{
          type: "text",
          text: `Reindex done${domain ? ` (embeddings domain=${domain})` : ""}.\n` +
                `Embeddings:\n` +
                `  files scanned:  ${stats.filesScanned}\n` +
                `  files touched:  ${stats.filesEmbedded}\n` +
                `  files skipped:  ${stats.filesSkipped}\n` +
                `  files removed:  ${stats.filesRemoved}\n` +
                `  chunks total:   ${stats.chunksTotal}\n` +
                `  chunks reused:  ${stats.chunksReused}\n` +
                `  chunks new:     ${stats.chunksEmbedded}\n` +
                `Metadata + FTS:\n` +
                `  scanned:   ${dbStats.scanned}\n` +
                `  upserted:  ${dbStats.upserted}\n` +
                `  unchanged: ${dbStats.unchanged}\n` +
                `  removed:   ${dbStats.removed}`,
        }],
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (e) {
    log("ERROR", name, (e as Error).message);
    throw e;
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
