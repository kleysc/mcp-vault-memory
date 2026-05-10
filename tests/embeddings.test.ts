import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { embed, embedBatch, _embedCacheClear, _embedCacheSize } from "../src/embeddings.ts";

type Counters = { calls: number; lastBody?: string };

async function withFakeOllama<T>(handler: (req: http.IncomingMessage, body: string, c: Counters) => unknown, fn: (port: number, c: Counters) => Promise<T>): Promise<T> {
  const c: Counters = { calls: 0 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      c.calls++;
      c.lastBody = body;
      const out = handler(req, body, c);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try { return await fn(port, c); }
  finally { await new Promise<void>((r) => server.close(() => r())); }
}

test("embed caches identical texts within TTL", async () => {
  _embedCacheClear();
  await withFakeOllama((_req, body) => {
    const text = JSON.parse(body).prompt as string;
    return { embedding: Array.from(text).map((ch) => ch.charCodeAt(0)) };
  }, async (port, c) => {
    process.env.OLLAMA_URL = `http://127.0.0.1:${port}`;
    process.env.EMBED_MODEL = "test-model";
    const a = await embed("hello");
    const b = await embed("hello");
    assert.deepEqual(a, b);
    assert.equal(c.calls, 1, "second call should be cache hit");
    assert.ok(_embedCacheSize() >= 1);
  });
});

test("embedBatch preserves order and uses cache", async () => {
  _embedCacheClear();
  await withFakeOllama((_req, body) => {
    const text = JSON.parse(body).prompt as string;
    return { embedding: [text.length, text.charCodeAt(0)] };
  }, async (port, c) => {
    process.env.OLLAMA_URL = `http://127.0.0.1:${port}`;
    process.env.EMBED_MODEL = "test-model";
    await embed("warm");                        // primes the cache
    const before = c.calls;
    const out = await embedBatch(["alpha", "beta", "warm", "gamma"]);
    assert.equal(out.length, 4);
    assert.deepEqual(out[0], [5, "a".charCodeAt(0)]);
    assert.deepEqual(out[2], [4, "w".charCodeAt(0)]); // came from cache, same shape
    assert.equal(c.calls - before, 3, "warm entry should not hit the network");
  });
});

test("model change invalidates cache", async () => {
  _embedCacheClear();
  await withFakeOllama((_req, body) => {
    const m = JSON.parse(body).model as string;
    return { embedding: m === "alpha" ? [1, 2] : [9, 9] };
  }, async (port, c) => {
    process.env.OLLAMA_URL = `http://127.0.0.1:${port}`;
    process.env.EMBED_MODEL = "alpha";
    const v1 = await embed("x");
    process.env.EMBED_MODEL = "beta";
    const v2 = await embed("x");
    assert.notDeepEqual(v1, v2);
    assert.equal(c.calls, 2);
  });
});
