import Database from "better-sqlite3";
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseMarkdown } from "./parse.js";

export type DB = ReturnType<typeof openDb>;

export function openDb(dbPath: string) {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      path        TEXT PRIMARY KEY,
      account     TEXT,
      project     TEXT,
      date        TEXT,
      session_id  TEXT,
      tags_json   TEXT,
      title       TEXT,
      body        TEXT NOT NULL,
      mtime       REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notes_account ON notes(account);
    CREATE INDEX IF NOT EXISTS idx_notes_project ON notes(project);
    CREATE INDEX IF NOT EXISTS idx_notes_date ON notes(date);

    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
      path UNINDEXED, body, title, tags_text,
      tokenize='unicode61'
    );
  `);
  return db;
}

function titleFromBody(body: string): string {
  const m = body.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : "";
}

async function* walkMd(root: string, base = root): AsyncGenerator<string> {
  let entries;
  try { entries = await fs.readdir(root, { withFileTypes: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) yield* walkMd(full, base);
    else if (e.isFile() && e.name.endsWith(".md")) yield path.relative(base, full);
  }
}

export type BuildStats = {
  scanned: number;
  upserted: number;
  unchanged: number;
  removed: number;
};

export async function buildIndex(db: DB, vault: string): Promise<BuildStats> {
  const knowledgeRoot = path.join(vault, "knowledge");
  const stats: BuildStats = { scanned: 0, upserted: 0, unchanged: 0, removed: 0 };
  const seen = new Set<string>();

  const upsert = db.prepare(`
    INSERT INTO notes (path, account, project, date, session_id, tags_json, title, body, mtime)
    VALUES (@path, @account, @project, @date, @session_id, @tags_json, @title, @body, @mtime)
    ON CONFLICT(path) DO UPDATE SET
      account=@account, project=@project, date=@date, session_id=@session_id,
      tags_json=@tags_json, title=@title, body=@body, mtime=@mtime
  `);
  const ftsDel = db.prepare(`DELETE FROM notes_fts WHERE path = ?`);
  const ftsIns = db.prepare(`INSERT INTO notes_fts (path, body, title, tags_text) VALUES (?, ?, ?, ?)`);
  const getMtime = db.prepare(`SELECT mtime FROM notes WHERE path = ?`);
  const allPaths = db.prepare(`SELECT path FROM notes`);
  const del = db.prepare(`DELETE FROM notes WHERE path = ?`);

  for await (const rel of walkMd(knowledgeRoot, vault)) {
    stats.scanned++;
    seen.add(rel);
    const abs = path.join(vault, rel);
    const stat = await fs.stat(abs);
    const existing = getMtime.get(rel) as { mtime: number } | undefined;
    // Tolerant mtime compare. Mirrors knowledge.ts so both indexes stay in sync.
    if (existing && Math.abs(existing.mtime - stat.mtimeMs) < 0.01) {
      stats.unchanged++;
      continue;
    }
    const raw = await fs.readFile(abs, "utf8");
    const parsed = parseMarkdown(raw);
    const fm = parsed.frontmatter;
    const title = titleFromBody(parsed.body);
    const tagsJson = JSON.stringify(parsed.tags);
    upsert.run({
      path: rel,
      account: fm.account ?? null,
      project: fm.project ?? null,
      date: fm.date ?? null,
      session_id: fm.session_id ?? null,
      tags_json: tagsJson,
      title,
      body: parsed.body,
      mtime: stat.mtimeMs,
    });
    ftsDel.run(rel);
    ftsIns.run(rel, parsed.body, title, parsed.tags.join(" "));
    stats.upserted++;
  }

  for (const row of allPaths.all() as Array<{ path: string }>) {
    if (!seen.has(row.path)) {
      del.run(row.path);
      ftsDel.run(row.path);
      stats.removed++;
    }
  }
  return stats;
}

export type SessionFilter = {
  project?: string;
  account?: string;
  since?: string;   // YYYY-MM-DD
  until?: string;
  tag?: string;
};

function buildWhere(f: SessionFilter): { sql: string; params: Record<string, string> } {
  const clauses: string[] = [];
  const params: Record<string, string> = {};
  if (f.project) { clauses.push(`project LIKE @project`); params.project = `%${f.project}%`; }
  if (f.account) { clauses.push(`account = @account`); params.account = f.account; }
  if (f.since)   { clauses.push(`date >= @since`); params.since = f.since; }
  if (f.until)   { clauses.push(`date <= @until`); params.until = f.until; }
  if (f.tag)     { clauses.push(`tags_json LIKE @tag`); params.tag = `%"${f.tag.toLowerCase()}"%`; }
  return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export type SessionRow = {
  path: string;
  account: string | null;
  project: string | null;
  date: string | null;
  session_id: string | null;
  title: string;
  tags: string[];
};

export function listSessions(db: DB, f: SessionFilter, limit = 20): SessionRow[] {
  const w = buildWhere(f);
  const rows = db.prepare(`
    SELECT path, account, project, date, session_id, title, tags_json
    FROM notes
    ${w.sql}
    ORDER BY date DESC NULLS LAST, path DESC
    LIMIT ${Math.max(1, Math.min(200, limit))}
  `).all(w.params) as Array<{ path: string; account: string | null; project: string | null; date: string | null; session_id: string | null; title: string; tags_json: string | null }>;
  return rows.map((r) => ({
    path: r.path, account: r.account, project: r.project, date: r.date,
    session_id: r.session_id, title: r.title,
    tags: r.tags_json ? (JSON.parse(r.tags_json) as string[]) : [],
  }));
}

export type KeywordHit = SessionRow & { score: number; snippet: string };

export function keywordSearch(db: DB, q: string, f: SessionFilter, limit = 10): KeywordHit[] {
  const w = buildWhere(f);
  const ftsQuery = sanitizeFts(q);
  if (!ftsQuery) return [];
  // Two-step: FTS5 returns paths + score + snippet; then re-join via notes for metadata.
  const ftsRows = db.prepare(`
    SELECT path, bm25(notes_fts) AS score,
           snippet(notes_fts, 1, '«', '»', '…', 12) AS snippet
    FROM notes_fts
    WHERE notes_fts MATCH @q
    ORDER BY score
    LIMIT ${Math.max(1, Math.min(200, limit * 4))}
  `).all({ q: ftsQuery }) as Array<{ path: string; score: number; snippet: string }>;
  if (ftsRows.length === 0) return [];

  // Apply structured filters on the matched paths.
  const hasFilter = Object.values(f).some(Boolean);
  const filtered = hasFilter
    ? (() => {
        const allowed = pathsMatchingFilter(db, f);
        return ftsRows.filter((r) => allowed.has(r.path));
      })()
    : ftsRows;

  if (filtered.length === 0) return [];

  const placeholders = filtered.map(() => "?").join(",");
  const meta = db.prepare(`
    SELECT path, account, project, date, session_id, title, tags_json
    FROM notes WHERE path IN (${placeholders})
  `).all(...filtered.map((r) => r.path)) as Array<{ path: string; account: string | null; project: string | null; date: string | null; session_id: string | null; title: string; tags_json: string | null }>;
  const byPath = new Map(meta.map((m) => [m.path, m]));

  return filtered.slice(0, limit).map((r) => {
    const m = byPath.get(r.path)!;
    return {
      path: r.path, account: m.account, project: m.project, date: m.date,
      session_id: m.session_id, title: m.title,
      tags: m.tags_json ? (JSON.parse(m.tags_json) as string[]) : [],
      score: -r.score,
      snippet: r.snippet,
    };
  });
}

function sanitizeFts(q: string): string {
  // FTS5 with tokenize='unicode61' splits on non-alphanumerics, so '#8482' is
  // indexed as just '8482'. Strip leading '#' from each token so that user
  // queries like "#8482" or "PR #8482" still match. Hyphens and underscores
  // inside tokens are kept (unicode61 treats them as separators too, but the
  // quoted phrase form below preserves multi-token identifiers).
  const tokens = (q.match(/[A-Za-z0-9_\-./]+/g) ?? [])
    .map((t) => t.replace(/^[#]+/, ""))
    .filter((t) => t.length > 0);
  return tokens.map((t) => `"${t}"`).join(" ");
}

/**
 * Resolve a filter to the set of matching note paths. Returns an empty set
 * when no filter is provided — callers asking "no filter" should use
 * `undefined` to opt out of the path restriction entirely, rather than
 * paying for a full table scan that ends up unused.
 */
export function pathsMatchingFilter(db: DB, f: SessionFilter): Set<string> {
  if (!Object.values(f).some(Boolean)) return new Set();
  const w = buildWhere(f);
  const rows = db.prepare(`SELECT path FROM notes ${w.sql}`).all(w.params) as Array<{ path: string }>;
  return new Set(rows.map((r) => r.path));
}
