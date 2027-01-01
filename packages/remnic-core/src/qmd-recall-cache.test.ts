import assert from "node:assert/strict";
import test from "node:test";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import { parseConfig } from "./config.js";
import { invalidateForScope } from "./memory-cache.js";

import {
  buildQmdRecallCacheKey,
  clearQmdRecallCache,
  createRecallCacheScope,
  getHotQuery,
  setHotQuery,
  getCachedQmdRecall,
  setCachedQmdRecall,
} from "./qmd-recall-cache.js";

test("qmd recall cache returns fresh and then stale entries within TTL windows", (t) => {
  let now = 100;
  t.mock.method(Date, "now", () => now);
  clearQmdRecallCache();
  const key = buildQmdRecallCacheKey({
    query: "API Rate Limit issue",
    namespaces: ["work", "default"],
    recallMode: "full",
    maxResults: 8,
    memoryDir: "/tmp/engram-a",
    searchOptions: { intent: "debug", explain: true },
  });

  setCachedQmdRecall(key, { hits: ["a"] }, { maxEntries: 8 });

  const fresh = getCachedQmdRecall<{ hits: string[] }>(key, {
    freshTtlMs: 50,
    staleTtlMs: 250,
  });
  assert.equal(fresh?.source, "fresh");
  assert.deepEqual(fresh?.value.hits, ["a"]);

  now += 75;

  const stale = getCachedQmdRecall<{ hits: string[] }>(key, {
    freshTtlMs: 50,
    staleTtlMs: 250,
  });
  assert.equal(stale?.source, "stale");
  assert.deepEqual(stale?.value.hits, ["a"]);
});

test("reads promote LRU entries without extending their TTL", (t) => {
  clearQmdRecallCache();
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const get = (key: string) => getCachedQmdRecall(key, { freshTtlMs: 10, staleTtlMs: 0 })?.value;
  const put = (key: string) => setCachedQmdRecall(key, key, { maxEntries: 2 });
  put("a");
  put("b");
  now += 5;
  assert.equal(get("a"), "a");
  put("c");
  assert.equal(get("b"), undefined);
  assert.equal(get("a"), "a");
  now += 5;
  assert.equal(get("a"), undefined);
  assert.equal(get("c"), "c");
});

test("hot queries isolate directory, read set, principal, token, connector and exact query", () => {
  const config = parseConfig({ memoryDir: "/test/one" });
  const context = { query: "Scope", namespaces: ["team"], principal: "reader", connector: "local" };
  const get = () => getHotQuery("fts");
  const run = createRecallCacheScope(config, context);
  run(() => setHotQuery("fts", ["id"]));
  assert.equal(get(), undefined);
  for (const change of [{ namespaces: ["other"] }, { principal: "guest" }, { connector: "remote" }, { query: "scope" }]) {
    assert.equal(createRecallCacheScope(config, { ...context, ...change })(get), undefined);
  }
  for (const change of [{ memoryDir: "/test/two" }, { qmdRecallCacheTtlMs: 0 }, { qmdRecallCacheMaxEntries: 0 }]) {
    assert.equal(createRecallCacheScope({ ...config, ...change }, context)(get), undefined);
  }
  tokenCapabilityStore.run({ version: 1, namespaces: ["team"] }, () => {
    assert.equal(createRecallCacheScope(config, context)(get), undefined);
  });
  assert.deepEqual(createRecallCacheScope(config, context)(get), ["id"]);
});

test("mutations evict hot queries and fence late results from overlapping reads", async () => {
  const config = parseConfig({ memoryDir: "/test/shared" });
  const request = () => createRecallCacheScope(config, { query: "test", namespaces: ["team"] });
  for (const mutation of ["memory-mutate", "secure-key-change", "entity-write"] as const) {
    const inFlight = request()(async () => {
      setHotQuery("vector", [1]);
      await Promise.resolve();
      setHotQuery("vector", [2]);
    });
    assert.deepEqual(request()(() => getHotQuery("vector")), [1]);
    invalidateForScope(config.memoryDir, mutation);
    await inFlight;
    assert.equal(request()(() => getHotQuery("vector")), undefined);
  }
});

test("qmd recall cache key normalizes query and namespace ordering", () => {
  const left = buildQmdRecallCacheKey({
    query: "  API   RATE limit  ",
    namespaces: ["b", "a"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
  });
  const right = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
  });

  assert.equal(left, right);
});

test("qmd recall cache key scopes entries by memory root", () => {
  const left = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
  });
  const right = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-b",
  });

  assert.notEqual(left, right);
});

test("qmd recall cache key reflects all defined search options", () => {
  const left = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
    searchOptions: { intent: "debug", explain: true },
  });
  const right = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
    searchOptions: { intent: "debug", explain: false },
  });

  assert.notEqual(left, right);
});

test("qmd recall cache key reflects search and subprocess strategy (codex review #1422)", () => {
  const base = {
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal" as const,
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
  };
  const hybrid = buildQmdRecallCacheKey({ ...base, searchStrategy: "hybrid", subprocessStrategy: "query" });
  const lex = buildQmdRecallCacheKey({ ...base, searchStrategy: "lex", subprocessStrategy: "query" });
  const bm25Fallback = buildQmdRecallCacheKey({ ...base, searchStrategy: "hybrid", subprocessStrategy: "search" });

  assert.notEqual(hybrid, lex, "different search strategies must not share a recall cache entry");
  assert.notEqual(hybrid, bm25Fallback, "different subprocess strategies must not share a recall cache entry");
});

test("qmd recall cache returns cloned values so callers cannot mutate cached entries", () => {
  clearQmdRecallCache();
  const key = buildQmdRecallCacheKey({
    query: "api rate limit",
    namespaces: ["a", "b"],
    recallMode: "minimal",
    maxResults: 4,
    memoryDir: "/tmp/engram-a",
  });

  const original = {
    memoryResultsLists: [[{ id: "r1", score: 0.8 }]],
    globalResults: [],
    preAugmentTopScore: 0.8,
    maxSpecializedScore: 0,
  };
  setCachedQmdRecall(key, original, { maxEntries: 8 });

  const originalFirstHit = original.memoryResultsLists[0]?.[0];
  if (!originalFirstHit) throw new Error("expected original hit");
  originalFirstHit.score = 0.1;

  const fresh = getCachedQmdRecall<typeof original>(key, {
    freshTtlMs: 250,
    staleTtlMs: 500,
  });
  assert.equal(fresh?.value.memoryResultsLists[0]?.[0]?.score, 0.8);

  if (!fresh) throw new Error("expected cached entry");
  const cachedFirstHit = fresh.value.memoryResultsLists[0]?.[0];
  if (!cachedFirstHit) throw new Error("expected cached hit");
  cachedFirstHit.score = 0.3;

  const again = getCachedQmdRecall<typeof original>(key, {
    freshTtlMs: 250,
    staleTtlMs: 500,
  });
  assert.equal(again?.value.memoryResultsLists[0]?.[0]?.score, 0.8);
});
