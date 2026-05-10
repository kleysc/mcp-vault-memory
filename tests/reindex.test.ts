import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { reindex, loadIndex } from "../src/knowledge.ts";
import { _embedCacheClear } from "../src/embeddings.ts";

type Stats = { calls: number; texts: string[] };

async function startFakeOllama(): Promise<{ port: number; stats: Stats; close: () => Promise<void> }> {
  const stats: Stats = { calls: 0, texts: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      stats.calls++;
      const text = JSON.parse(body).prompt as string;
      stats.texts.push(text);
      // Deterministic toy embedding so we can assert stability.
      const v = Array.from({ length: 4 }, (_, i) => (text.charCodeAt(i % text.length) || 0) / 256);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ embedding: v }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("reindex reuses chunks whose hash is unchanged", async () => {
  _embedCacheClear();
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "vault-reindex-"));
  const ollama = await startFakeOllama();
  process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.port}`;
  process.env.EMBED_MODEL = "test-model";
  process.env.EMBED_CACHE_TTL_MS = "0"; // disable cache so reuse goes through hash, not in-memory

  try {
    const knowledge = path.join(vault, "knowledge");
    await fs.mkdir(knowledge, { recursive: true });
    const file = path.join(knowledge, "note.md");
    const indexPath = path.join(vault, ".mcp-cache", "embeddings.json");

    // Three paragraphs each ~700 chars so chunkMarkdown emits one chunk per
    // paragraph (CHUNK_TARGET=800, so a 700-char buf cannot fit another).
    const p1 = "uno-".repeat(180);   // ~720 chars
    const p2Original = "dos-".repeat(180);
    const p2Modified = "DOS-".repeat(180);
    const p3 = "tres-".repeat(140);   // ~700 chars
    await fs.writeFile(file, `${p1}\n\n${p2Original}\n\n${p3}\n`, "utf8");

    const first = await reindex(vault, indexPath);
    assert.equal(first.filesEmbedded, 1);
    assert.equal(first.chunksReused, 0);
    assert.ok(first.chunksEmbedded >= 2, `expected >=2 chunks, got ${first.chunksEmbedded}`);
    const callsAfterFirst = ollama.stats.calls;

    // Touch only the second paragraph, leave first intact.
    await fs.writeFile(file, `${p1}\n\n${p2Modified}\n\n${p3}\n`, "utf8");
    // Force mtime to differ so reindex doesn't skip the file outright.
    const future = new Date(Date.now() + 5_000);
    await fs.utimes(file, future, future);

    const second = await reindex(vault, indexPath);
    assert.equal(second.filesEmbedded, 1, "the file should be touched");
    assert.ok(second.chunksReused > 0, "untouched paragraphs must be reused");
    assert.ok(second.chunksEmbedded >= 1, "the changed paragraph should be re-embedded");

    const newCalls = ollama.stats.calls - callsAfterFirst;
    assert.ok(newCalls < first.chunksEmbedded, `reindex should embed fewer chunks than the initial run; got ${newCalls} vs ${first.chunksEmbedded}`);

    const idx = await loadIndex(indexPath);
    assert.equal(idx.chunks.filter((c) => c.path.endsWith("note.md")).length, second.chunksTotal);
    for (const c of idx.chunks) assert.ok(c.hash && c.hash.length === 16);
  } finally {
    await ollama.close();
    await fs.rm(vault, { recursive: true, force: true });
    delete process.env.EMBED_CACHE_TTL_MS;
  }
});
