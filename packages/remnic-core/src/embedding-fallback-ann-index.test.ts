/**
 * ANN-cache invalidation for EmbeddingFallback (issue #3867 review): the
 * HNSW graph is cached per loaded-index object, but indexFile/removeFromIndex
 * mutate index.entries in place and saveIndex() re-assigns the same object.
 * Without invalidation a search after a mutation serves a stale graph —
 * newly indexed memories stay invisible and removed entries linger until a
 * full reload. These tests warm the ANN path, mutate, and re-search.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { parseConfig } from "./config.js";
import { EmbeddingFallback } from "./embedding-fallback.js";
import { HnswIndex } from "./hnsw-index.js";
import { createRecallCacheScope } from "./qmd-recall-cache.js";
import {
  clearHostEmbeddingProvidersForTest,
  registerHostEmbeddingProvider,
  type HostEmbeddingProvider,
} from "./host-embedding-provider.js";

/** Same deterministic vector function the cross-process suite uses. */
function vectorFor(text: string): number[] {
  const vec = [0, 0, 0, 0];
  for (let i = 0; i < text.length; i++) vec[i % 4] += text.charCodeAt(i) % 13;
  return vec;
}

function hostProvider(model: string): HostEmbeddingProvider {
  return {
    id: model,
    model,
    embed: async (text: string) => vectorFor(text),
  };
}

const ALPHA = "alpha fact about queue consumers";
const BETA = "beta fact about cache eviction";
const GAMMA = "gamma fact about router metrics";

async function newMemoryDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), `embed-ann-${process.pid}-`));
}

function annConfig(memoryDir: string) {
  return parseConfig({
    memoryDir,
    embeddingFallbackEnabled: true,
    embeddingFallbackProvider: "openai",
    openaiApiKey: false,
    embeddingAnnIndexEnabled: true,
  });
}

test("scoped fallback reuses only the query vector and searches the current index", async (t) => {
  const memoryDir = await newMemoryDir();
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  let calls = 0;
  t.after(registerHostEmbeddingProvider(memoryDir, {
    id: "test",
    async embed(text) {
      calls++;
      return vectorFor(text);
    },
  }));
  const config = annConfig(memoryDir);
  const fallback = new EmbeddingFallback(config);
  const search = () => createRecallCacheScope(config, { query: ALPHA, namespaces: ["alpha"] })(
    () => fallback.search(ALPHA, 1),
  );
  await fallback.indexFile("mem-a", ALPHA, "namespaces/alpha/facts/a.md");
  assert.equal((await search())[0]?.id, "mem-a");
  assert.equal((await search())[0]?.id, "mem-a");
  assert.equal(calls, 2, "one document + one query");
  await fallback.removeFromIndex("mem-a");
  assert.deepEqual(await search(), []);
  assert.equal(calls, 3, "a direct index deletion also evicts the cached vector");
});

test("indexFile after an ANN search makes the new entry searchable", async (t) => {
  const memoryDir = await newMemoryDir();
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  t.after(() => clearHostEmbeddingProvidersForTest());
  t.after(registerHostEmbeddingProvider(memoryDir, hostProvider("host-model-a")));

  const fallback = new EmbeddingFallback(annConfig(memoryDir));
  await fallback.indexFile("mem-a", ALPHA, "namespaces/alpha/facts/a.md");
  await fallback.indexFile("mem-b", BETA, "namespaces/alpha/facts/b.md");

  // Warm the ANN graph: two entries, cached in the WeakMap for `loaded`.
  const warm = await fallback.search(ALPHA, 5);
  assert.equal(warm[0]?.id, "mem-a", "baseline: indexed entry is searchable");

  // Mutate entries in place after the graph was built.
  await fallback.indexFile("mem-c", GAMMA, "namespaces/alpha/facts/c.md");

  // limit=1 keeps the post-filter set at/above `needed`, so a stale graph
  // would silently return a pre-mutation hit instead of falling back.
  const hits = await fallback.search(GAMMA, 1);
  assert.equal(
    hits[0]?.id,
    "mem-c",
    "entry indexed after the ANN graph was built must be searchable",
  );
});

test("removeFromIndex after an ANN search drops the entry from results", async (t) => {
  const memoryDir = await newMemoryDir();
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  t.after(() => clearHostEmbeddingProvidersForTest());
  t.after(registerHostEmbeddingProvider(memoryDir, hostProvider("host-model-a")));

  const fallback = new EmbeddingFallback(annConfig(memoryDir));
  await fallback.indexFile("mem-a", ALPHA, "namespaces/alpha/facts/a.md");
  await fallback.indexFile("mem-b", BETA, "namespaces/alpha/facts/b.md");
  await fallback.indexFile("mem-c", GAMMA, "namespaces/alpha/facts/c.md");

  const warm = await fallback.search(GAMMA, 5);
  assert.equal(warm[0]?.id, "mem-c", "baseline: newest entry ranks first");

  await fallback.removeFromIndex("mem-c");

  const hits = await fallback.search(GAMMA, 2);
  assert.ok(
    !hits.some((hit) => hit.id === "mem-c"),
    "removed entry must not reappear via a stale ANN graph",
  );
});

for (const ann of [false, true]) {
  test(`embedding scores refresh after replacing a warmed vector (ANN=${ann})`, async (t) => {
    const memoryDir = await newMemoryDir();
    t.after(() => rm(memoryDir, { recursive: true, force: true }));
    t.after(() => clearHostEmbeddingProvidersForTest());
    t.after(registerHostEmbeddingProvider(memoryDir, {
      id: "norm-cache-model",
      model: "norm-cache-model",
      embed: async (text) => text === ALPHA ? [3, 4] : [3, 0],
    }));

    const fallback = new EmbeddingFallback({
      ...annConfig(memoryDir),
      embeddingAnnIndexEnabled: ann,
    });
    const filePath = "namespaces/alpha/facts/a.md";
    await fallback.indexFile("mem-a", ALPHA, filePath);
    assert.equal((await fallback.search(BETA, 1))[0]?.score, 3 / 5);
    assert.equal((await fallback.search(BETA, 1))[0]?.score, 3 / 5);

    await fallback.indexFile("mem-a", GAMMA, filePath);
    assert.equal((await fallback.search(BETA, 1))[0]?.score, 1);
  });
}

test("mixed-dimension index falls back to the exact scan", async (t) => {
  const memoryDir = await newMemoryDir();
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  t.after(() => clearHostEmbeddingProvidersForTest());
  // Provider returns 4-dim vectors for narrow texts and 8-dim for wide ones,
  // so the stored index mixes dimensions — the HNSW metric (full-length
  // normalized cosine) cannot match the exact scan's shared-prefix cosine.
  const mixedProvider: HostEmbeddingProvider = {
    id: "mixed-dim-model",
    model: "mixed-dim-model",
    embed: async (text: string) => {
      const dim = text.includes("wide") ? 8 : 4;
      const vec = new Array<number>(dim).fill(0);
      for (let i = 0; i < text.length; i++) vec[i % dim] += text.charCodeAt(i) % 13;
      return vec;
    },
  };
  t.after(registerHostEmbeddingProvider(memoryDir, mixedProvider));

  const fallback = new EmbeddingFallback(annConfig(memoryDir));
  await fallback.indexFile("mem-narrow", ALPHA, "namespaces/alpha/facts/a.md");
  await fallback.indexFile(
    "mem-wide",
    "wide fact about quorum certificates and wide consensus rounds",
    "namespaces/alpha/facts/b.md",
  );

  // The dims guard must bypass the ANN graph outright — a search that only
  // fails because it cannot collect `limit` candidates would mask its
  // removal, so assert build/search are never reached.
  const buildSpy = t.mock.method(HnswIndex, "build");
  const hits = await fallback.search("wide fact about quorum", 2);
  assert.equal(
    buildSpy.mock.callCount(),
    0,
    "mixed-dim index must never build the ANN graph",
  );
  assert.ok(hits.length > 0, "mixed-dim index must still serve results via exact scan");
  assert.equal(hits[0]?.id, "mem-wide", "exact scan ordering must be preserved");
});
