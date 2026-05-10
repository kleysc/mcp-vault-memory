import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { embed, embedBatch, cosine } from "./embeddings.js";

export type Chunk = {
  path: string;        // relative to vault root
  chunkId: number;     // index within file
  text: string;
  vector: number[];
  mtime: number;
  /** sha256 of `text`, truncated to 16 hex chars. Lets reindex skip embedding for chunks whose text is unchanged. */
  hash: string;
};

function chunkHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export type Index = {
  model: string;
  chunks: Chunk[];
};

const CHUNK_TARGET = 800;   // chars
const CHUNK_OVERLAP = 100;
const CHUNK_MAX = 1200;     // hard cap; mxbai-embed-large limit is ~512 tokens, stay well below

function hardSplit(s: string, max: number): string[] {
  if (s.length <= max) return [s];
  const out: string[] = [];
  // Try line-level first.
  const lines = s.split("\n");
  let buf = "";
  for (const line of lines) {
    if (line.length > max) {
      if (buf) { out.push(buf); buf = ""; }
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
      continue;
    }
    if (buf.length + line.length + 1 > max) {
      out.push(buf);
      buf = line;
    } else {
      buf = buf ? buf + "\n" + line : line;
    }
  }
  if (buf) out.push(buf);
  return out;
}

export function chunkMarkdown(text: string): string[] {
  const stripped = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  const paragraphs = stripped.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

  const chunks: string[] = [];
  let buf = "";

  const flush = () => {
    if (!buf.trim()) return;
    for (const piece of hardSplit(buf, CHUNK_MAX)) chunks.push(piece);
    buf = "";
  };

  for (const para of paragraphs) {
    const pieces = para.length > CHUNK_MAX ? hardSplit(para, CHUNK_MAX) : [para];
    for (const p of pieces) {
      if (buf.length === 0) {
        buf = p;
      } else if (buf.length + p.length + 2 <= CHUNK_TARGET) {
        buf += "\n\n" + p;
      } else {
        flush();
        const tail = chunks.length ? chunks[chunks.length - 1].slice(-CHUNK_OVERLAP) : "";
        buf = tail ? tail + "\n\n" + p : p;
      }
    }
  }
  flush();
  if (chunks.length === 0) {
    const fallback = stripped.trim().slice(0, CHUNK_MAX);
    return fallback ? [fallback] : [];
  }
  return chunks;
}

async function* walkMd(root: string, base = root): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      yield* walkMd(full, base);
    } else if (e.isFile() && e.name.endsWith(".md")) {
      yield path.relative(base, full);
    }
  }
}

export async function loadIndex(indexPath: string): Promise<Index> {
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    return JSON.parse(raw) as Index;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { model: process.env.EMBED_MODEL ?? "mxbai-embed-large", chunks: [] };
    }
    throw e;
  }
}

/**
 * Atomic write: serialize to a sibling .tmp file, fsync-ish via close, then
 * rename over the destination. POSIX rename is atomic, so a crash mid-write
 * leaves either the previous valid index or the new one — never a truncated JSON.
 */
export async function saveIndex(indexPath: string, index: Index): Promise<void> {
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(index), "utf8");
    await fs.rename(tmp, indexPath);
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}

/**
 * Cooperative single-flight lock for the index. A stale lock older than
 * STALE_LOCK_MS is ignored and overwritten.
 */
const STALE_LOCK_MS = 30 * 60 * 1000;

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await fs.open(lockPath, "wx");
      await fh.write(`${process.pid}\n${new Date().toISOString()}\n`);
      await fh.close();
      return async () => { await fs.unlink(lockPath).catch(() => {}); };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Lock exists. Check if stale.
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {}
      throw new Error(`reindex already in progress (lock at ${lockPath}). Wait or remove the file if stale.`);
    }
  }
  throw new Error(`could not acquire lock at ${lockPath}`);
}

export type ReindexStats = {
  filesScanned: number;
  filesEmbedded: number;
  filesSkipped: number;
  filesRemoved: number;
  chunksTotal: number;
  chunksReused: number;
  chunksEmbedded: number;
};

export async function reindex(
  vault: string,
  indexPath: string,
  domain?: string
): Promise<ReindexStats> {
  const release = await acquireLock(`${indexPath}.lock`);
  try {
    return await reindexInner(vault, indexPath, domain);
  } finally {
    await release();
  }
}

async function reindexInner(
  vault: string,
  indexPath: string,
  domain?: string
): Promise<ReindexStats> {
  const knowledgeRoot = path.join(vault, "knowledge");
  const scanRoot = domain ? path.join(knowledgeRoot, domain) : knowledgeRoot;

  const index = await loadIndex(indexPath);
  const byPath = new Map<string, Chunk[]>();
  for (const c of index.chunks) {
    if (!byPath.has(c.path)) byPath.set(c.path, []);
    byPath.get(c.path)!.push(c);
  }

  const seen = new Set<string>();
  const stats: ReindexStats = {
    filesScanned: 0, filesEmbedded: 0, filesSkipped: 0, filesRemoved: 0,
    chunksTotal: 0, chunksReused: 0, chunksEmbedded: 0,
  };

  for await (const rel of walkMd(scanRoot, vault)) {
    stats.filesScanned++;
    seen.add(rel);
    const abs = path.join(vault, rel);
    const stat = await fs.stat(abs);
    const existing = byPath.get(rel);
    // Tolerant mtime compare — filesystems vary in sub-ms precision.
    if (existing && existing[0] && Math.abs(existing[0].mtime - stat.mtimeMs) < 0.01) {
      stats.filesSkipped++;
      continue;
    }
    const text = await fs.readFile(abs, "utf8");
    const pieces = chunkMarkdown(text);
    if (pieces.length === 0) {
      if (existing) byPath.delete(rel);
      console.error(`[reindex] skipping empty/no-content file: ${rel}`);
      continue;
    }

    // Index existing chunks by hash to reuse vectors for unchanged text.
    // A chunk hash collision across files is fine because we look up only
    // within the same `rel`. A chunk that moves files counts as new.
    const oldByHash = new Map<string, Chunk>();
    if (existing) for (const c of existing) if (c.hash) oldByHash.set(c.hash, c);

    // Compute hashes; figure out which need embedding and which can be reused.
    const hashes = pieces.map(chunkHash);
    const toEmbedIdx: number[] = [];
    const reused: (Chunk | null)[] = pieces.map(() => null);
    for (let i = 0; i < pieces.length; i++) {
      const old = oldByHash.get(hashes[i]);
      if (old) reused[i] = old;
      else toEmbedIdx.push(i);
    }

    const newVectors = toEmbedIdx.length
      ? await embedBatch(toEmbedIdx.map((i) => pieces[i]))
      : [];

    const newChunks: Chunk[] = pieces.map((text, i) => {
      const hash = hashes[i];
      const old = reused[i];
      if (old) {
        return { path: rel, chunkId: i, text, vector: old.vector, mtime: stat.mtimeMs, hash };
      }
      const v = newVectors[toEmbedIdx.indexOf(i)];
      return { path: rel, chunkId: i, text, vector: v, mtime: stat.mtimeMs, hash };
    });

    stats.chunksReused += newChunks.length - toEmbedIdx.length;
    stats.chunksEmbedded += toEmbedIdx.length;
    if (existing) byPath.delete(rel);
    byPath.set(rel, newChunks);
    stats.filesEmbedded++;
  }

  if (!domain) {
    for (const p of [...byPath.keys()]) {
      if (!seen.has(p)) {
        byPath.delete(p);
        stats.filesRemoved++;
      }
    }
  }

  const flat: Chunk[] = [];
  for (const arr of byPath.values()) flat.push(...arr);
  stats.chunksTotal = flat.length;

  await saveIndex(indexPath, { model: index.model, chunks: flat });
  return stats;
}

export type QueryHit = {
  path: string;
  chunkId: number;
  score: number;
  text: string;
};

export async function query(
  indexPath: string,
  q: string,
  opts: { topK?: number; domain?: string; allowedPaths?: Set<string> } = {}
): Promise<QueryHit[]> {
  const topK = opts.topK ?? 3;
  const index = await loadIndex(indexPath);
  if (index.chunks.length === 0) return [];
  const qv = await embed(q);
  let pool = index.chunks;
  if (opts.domain) pool = pool.filter((c) => c.path.startsWith(`knowledge/${opts.domain}/`));
  if (opts.allowedPaths) pool = pool.filter((c) => opts.allowedPaths!.has(c.path));
  const scored = pool.map((c) => ({
    path: c.path,
    chunkId: c.chunkId,
    score: cosine(qv, c.vector),
    text: c.text,
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}
