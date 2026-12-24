/**
 * Issue #1902 — unit tests for the hot-memories result cache layer.
 *
 * These pin the low-level cache contract that StorageManager.readAllMemories()
 * relies on: version-keyed round-trip, the version-0 and version-mismatch null
 * guards, in-place patch-on-write / patch-on-delete, and the two invalidation
 * shapes (wholesale drop vs derived/global-only keep).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  clearMemoryCache,
  getCachedMemories,
  invalidateAllForDir,
  invalidateDerivedAndGlobalForDir,
  setCachedMemories,
  updateCacheOnDelete,
  updateCacheOnWrite,
} from "./memory-cache.js";
import type { MemoryFile } from "./types.js";

function mem(p: string, content = "x"): MemoryFile {
  return {
    path: p,
    frontmatter: { id: p, category: "fact" },
    content,
  } as unknown as MemoryFile;
}

test("hot cache: round-trips at a matching version", () => {
  const dir = "/tmp/remnic-hot-unit-a";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md"), mem("b.md")], 3);
  const got = getCachedMemories(dir, 3);
  assert.ok(got, "expected a cache hit at the matching version");
  assert.deepEqual(got!.map((m) => m.path).sort(), ["a.md", "b.md"]);
  clearMemoryCache();
});

test("hot cache: version 0 always misses (fresh/test dirs)", () => {
  const dir = "/tmp/remnic-hot-unit-b";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md")], 0);
  assert.equal(getCachedMemories(dir, 0), null, "version 0 must never serve a cache hit");
  clearMemoryCache();
});

test("hot cache: version mismatch misses (never serves stale)", () => {
  const dir = "/tmp/remnic-hot-unit-c";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md")], 5);
  assert.ok(getCachedMemories(dir, 5), "same version hits");
  assert.equal(getCachedMemories(dir, 6), null, "a bumped version must miss");
  clearMemoryCache();
});

test("hot cache: updateCacheOnWrite / updateCacheOnDelete mutate the entry in place", () => {
  const dir = "/tmp/remnic-hot-unit-d";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md")], 2);
  updateCacheOnWrite(dir, mem("b.md", "new"));
  const afterWrite = getCachedMemories(dir, 2);
  assert.deepEqual(afterWrite!.map((m) => m.path).sort(), ["a.md", "b.md"], "write adds in place");
  updateCacheOnWrite(dir, mem("a.md", "updated"));
  assert.equal(
    getCachedMemories(dir, 2)!.find((m) => m.path === "a.md")!.content,
    "updated",
    "write to an existing path replaces in place",
  );
  updateCacheOnDelete(dir, "a.md");
  assert.deepEqual(getCachedMemories(dir, 2)!.map((m) => m.path), ["b.md"], "delete removes in place");
  clearMemoryCache();
});

test("hot cache: wholesale invalidateAllForDir drops the hot layer; invalidateDerivedAndGlobalForDir keeps it", () => {
  const dir = "/tmp/remnic-hot-unit-e";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md")], 4);
  invalidateDerivedAndGlobalForDir(dir);
  assert.ok(
    getCachedMemories(dir, 4),
    "invalidateDerivedAndGlobalForDir must NOT drop the hot layer (patch-on-write keeps it warm)",
  );
  invalidateAllForDir(dir);
  assert.equal(getCachedMemories(dir, 4), null, "invalidateAllForDir must drop the hot layer");
  clearMemoryCache();
});

test("hot cache: keyId scopes entries — a mismatched secure-store key misses (#1902 Codex P1)", () => {
  const dir = "/tmp/remnic-hot-unit-keyid";
  clearMemoryCache();
  // A keyed (unlocked encrypted) manager warms the cache with decrypted content.
  setCachedMemories(dir, [mem("secret.md", "decrypted")], 5, "secure-store:key:1");
  // A locked/unkeyed manager for the SAME dir must NOT read the decrypted entry.
  assert.equal(
    getCachedMemories(dir, 5, ""),
    null,
    "a manager without the matching key must miss the decrypted cache entry",
  );
  // A different key id also misses.
  assert.equal(getCachedMemories(dir, 5, "secure-store:key:2"), null, "a different key id misses");
  // The matching key id hits.
  const got = getCachedMemories(dir, 5, "secure-store:key:1");
  assert.ok(got, "the matching key id serves the cached corpus");
  assert.deepEqual(got!.map((m) => m.path), ["secret.md"]);
  clearMemoryCache();
});

test("hot cache: TTL expires an entry so external edits self-heal (#1902 Codex P1)", (t) => {
  const dir = "/tmp/remnic-hot-unit-ttl";
  clearMemoryCache();
  // Deterministic time control (no real timers): the entry's loadedAt is stamped
  // from the mocked clock at set time; advancing it past the TTL forces a miss.
  t.mock.timers.enable({ apis: ["Date"] });
  try {
    setCachedMemories(dir, [mem("a.md")], 9, "");
    // ttl=0 disables the TTL: always a hit at the matching version.
    assert.ok(getCachedMemories(dir, 9, "", 0), "ttl=0 disables expiry");
    // Fresh entry within a generous TTL still hits.
    assert.ok(getCachedMemories(dir, 9, "", 60_000), "fresh entry within TTL hits");
    // Advance past the TTL: the entry is now a miss, forcing a rescan that would
    // pick up any external filesystem edit that bypassed the version sentinel.
    t.mock.timers.tick(120_000);
    assert.equal(getCachedMemories(dir, 9, "", 60_000), null, "entry older than ttl is a miss");
  } finally {
    t.mock.timers.reset();
    clearMemoryCache();
  }
});

// COS-825: per-file stat snapshot so a version-mismatched entry can be
// validated by metadata instead of a full corpus re-read.
import { getHotCacheEntry, hotCacheReadStats, promoteHotCacheVersion } from "./memory-cache.js";

const STATS = new Map([["a.md", { mtimeMs: 100, size: 5 }]]);

test("hot cache: stat snapshot round-trips and promotes a patched entry", () => {
  const dir = "/tmp/remnic-hot-unit-stats";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md", "first")], 5, "", 0, STATS);
  const entry = getHotCacheEntry(dir, "");
  assert.ok(entry, "entry is visible for validation");
  assert.deepEqual(entry.stats.get("a.md"), { mtimeMs: 100, size: 5 });

  assert.equal(promoteHotCacheVersion(dir, 6, "", { memories: new Map(entry.memories) }), null, "only the checked entry");
  const promoted = promoteHotCacheVersion(dir, 6, "", entry);
  assert.ok(promoted, "a patched entry promotes to the current version");
  assert.deepEqual(promoted.map((m) => m.path), ["a.md"]);
  assert.ok(getCachedMemories(dir, 6), "after promotion the current version hits");
  assert.equal(getCachedMemories(dir, 5), null, "the old version no longer hits");
  clearMemoryCache();
});

test("hot cache: validation entry is keyId-scoped and absent without stats", () => {
  const dir = "/tmp/remnic-hot-unit-stats-key";
  clearMemoryCache();
  setCachedMemories(dir, [mem("a.md")], 5, "keyA", 0, STATS);
  assert.equal(getHotCacheEntry(dir, "keyB"), null, "a different key identity never validates");
  setCachedMemories(dir, [mem("a.md")], 5, "", 0);
  assert.equal(getHotCacheEntry(dir, ""), null, "an entry stored without stats cannot validate");
  clearMemoryCache();
});

test("hot cache: updateCacheOnWrite unvouches only the written path's stamp (never a false pass)", () => {
  const dir = "/tmp/remnic-hot-unit-stats-patch";
  clearMemoryCache();
  const stats = new Map([
    ["a.md", { mtimeMs: 100, size: 5 }],
    ["b.md", { mtimeMs: 200, size: 7 }],
  ]);
  setCachedMemories(dir, [mem("a.md"), mem("b.md")], 5, "", 0, stats);
  updateCacheOnWrite(dir, mem("a.md", "rewritten"), "");
  const entry = getHotCacheEntry(dir, "");
  assert.ok(entry, "untouched stamps survive so a later scan can reuse unchanged records");
  assert.equal(entry.stats.has("a.md"), false, "the written path can no longer be vouched by metadata");
  assert.deepEqual(entry.stats.get("b.md"), { mtimeMs: 200, size: 7 }, "untouched stamps survive");
  clearMemoryCache();
});

test("hot cache: read counters track validated hits vs full scans", () => {
  clearMemoryCache();
  assert.equal(hotCacheReadStats.validatedHits, 0);
  assert.equal(hotCacheReadStats.fullScans, 0);
});
