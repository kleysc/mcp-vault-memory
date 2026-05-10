// Read env at call time so callers (e.g. src/index.ts) can mutate process.env
// after this module is imported but before the first request.
function getOllamaUrl(): string { return process.env.OLLAMA_URL ?? "http://localhost:11434"; }
function getEmbedModel(): string { return process.env.EMBED_MODEL ?? "mxbai-embed-large"; }
function getTimeoutMs(): number { return Number(process.env.EMBED_TIMEOUT_MS ?? "15000"); }
function getCacheTtlMs(): number { return Number(process.env.EMBED_CACHE_TTL_MS ?? "300000"); } // 5 min
function getCacheMax(): number { return Number(process.env.EMBED_CACHE_MAX ?? "256"); }
function getBatchConcurrency(): number { return Number(process.env.EMBED_CONCURRENCY ?? "4"); }

// In-process LRU-ish cache for embed() — useful for repeated queries within a
// short window. Eviction is FIFO when size exceeds CACHE_MAX; a per-entry TTL
// guards against stale state if the model changes mid-process.
const cache = new Map<string, { vector: number[]; expiresAt: number; model: string }>();

function cacheGet(key: string, model: string): number[] | undefined {
  const e = cache.get(key);
  if (!e) return undefined;
  if (e.model !== model || Date.now() > e.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  // Refresh recency: re-insert at the tail of the iteration order.
  cache.delete(key);
  cache.set(key, e);
  return e.vector;
}

function cachePut(key: string, model: string, vector: number[]) {
  const ttl = getCacheTtlMs();
  const max = getCacheMax();
  if (ttl <= 0 || max <= 0) return;
  cache.set(key, { vector, expiresAt: Date.now() + ttl, model });
  while (cache.size > max) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

async function embedOnce(text: string): Promise<{ ok: true; vector: number[] } | { ok: false; status: number; body: string }> {
  const url = getOllamaUrl();
  const model = getEmbedModel();
  const timeoutMs = getTimeoutMs();
  let res: Response;
  try {
    res = await fetch(`${url}/api/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, prompt: text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const msg = (e as Error).name === "TimeoutError"
      ? `Ollama timed out after ${timeoutMs}ms at ${url}. Is the server running and is the model loaded?`
      : `Ollama unreachable at ${url}: ${(e as Error).message}`;
    throw new Error(msg);
  }
  if (!res.ok) return { ok: false, status: res.status, body: await res.text() };
  const json = (await res.json()) as { embedding: number[] };
  return { ok: true, vector: json.embedding };
}

export async function embed(text: string): Promise<number[]> {
  const model = getEmbedModel();
  const cached = cacheGet(text, model);
  if (cached) return cached;

  let body = text;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await embedOnce(body);
    if (r.ok) {
      cachePut(text, model, r.vector);
      return r.vector;
    }
    if (r.status === 500 && r.body.includes("context length")) {
      body = body.slice(0, Math.floor(body.length * 0.7));
      if (body.length < 100) throw new Error(`Ollama embed failed even after truncation: ${r.body}`);
      continue;
    }
    throw new Error(`Ollama embed failed: ${r.status} ${r.body}`);
  }
  throw new Error(`Ollama embed: too many truncation retries`);
}

/**
 * Embed many texts with bounded concurrency. Order of returned vectors mirrors
 * the input. Uses the cache, so already-known texts cost zero round-trips.
 */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  const out: number[][] = new Array(texts.length);
  const concurrency = Math.max(1, getBatchConcurrency());
  let cursor = 0;
  const workers: Promise<void>[] = [];
  for (let w = 0; w < concurrency; w++) {
    workers.push((async () => {
      while (true) {
        const i = cursor++;
        if (i >= texts.length) return;
        out[i] = await embed(texts[i]);
      }
    })());
  }
  await Promise.all(workers);
  return out;
}

/** Test/inspection helper. */
export function _embedCacheSize(): number { return cache.size; }
export function _embedCacheClear(): void { cache.clear(); }

export function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
