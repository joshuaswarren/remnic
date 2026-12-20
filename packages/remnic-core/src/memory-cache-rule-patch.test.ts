import assert from "node:assert/strict";
import test from "node:test";
import {
  clearMemoryCache,
  getCachedRuleMemories,
  patchCachedRuleMemoriesOnWrite,
  setCachedRuleMemories,
} from "./memory-cache.js";
import type { MemoryFile } from "./types.js";

function memory(id: string, filePath: string, overrides: Partial<MemoryFile["frontmatter"]> = {}): MemoryFile {
  return {
    path: filePath,
    frontmatter: {
      id,
      category: "rule",
      created: "2026-12-01T00:00:00.000Z",
      updated: "2026-12-01T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
      ...overrides,
    },
    content: `content for ${id}`,
  };
}

test("patchCachedRuleMemoriesOnWrite adds a new rule and re-keys to the written version", () => {
  const dir = "/tmp/remnic-rule-patch-add";
  clearMemoryCache();
  setCachedRuleMemories(dir, [], 4);
  const added = memory("r1", `${dir}/rules/r1.md`);
  const patched = patchCachedRuleMemoriesOnWrite(dir, { added }, 4, 5, "");
  assert.equal(patched, true);
  const view = getCachedRuleMemories(dir, 5, "");
  assert.ok(view, "view is re-keyed to the version the write produced");
  assert.deepEqual(view.all.map((m) => m.frontmatter.id), ["r1"]);
  assert.equal(view.byId.get("r1"), added);
  assert.equal(getCachedRuleMemories(dir, 4, ""), null, "the previous version no longer matches");
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite drops a rule that became archived, and updates byId", () => {
  const dir = "/tmp/remnic-rule-patch-archive";
  clearMemoryCache();
  const before = memory("r1", `${dir}/rules/r1.md`);
  setCachedRuleMemories(dir, [before], 7);
  const archived = memory("r1", `${dir}/rules/r1.md`, { status: "archived" });
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added: archived }, 7, 8, ""), true);
  const view = getCachedRuleMemories(dir, 8, "");
  assert.ok(view);
  assert.equal(view.all.some((m) => m.frontmatter.id === "r1"), false, "archived rule leaves the rule list");
  assert.equal(view.byId.get("r1")?.frontmatter.status, "archived");
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite keeps non-rule memories out of the rule list but in byId", () => {
  const dir = "/tmp/remnic-rule-patch-fact";
  clearMemoryCache();
  setCachedRuleMemories(dir, [memory("r1", `${dir}/rules/r1.md`)], 2);
  const fact = memory("f1", `${dir}/facts/f1.md`, { category: "fact" });
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added: fact }, 2, 3, ""), true);
  const view = getCachedRuleMemories(dir, 3, "");
  assert.ok(view);
  assert.deepEqual(view.all.map((m) => m.frontmatter.id), ["r1"]);
  assert.equal(view.byId.get("f1"), fact, "a rule's source memory is addressable by id");
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite removes a deleted rule by path", () => {
  const dir = "/tmp/remnic-rule-patch-delete";
  clearMemoryCache();
  const rulePath = `${dir}/rules/r1.md`;
  setCachedRuleMemories(dir, [memory("r1", rulePath), memory("r2", `${dir}/rules/r2.md`)], 9);
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { removedPath: rulePath }, 9, 10, ""), true);
  const view = getCachedRuleMemories(dir, 10, "");
  assert.ok(view);
  assert.deepEqual(view.all.map((m) => m.frontmatter.id), ["r2"]);
  assert.equal(view.byId.has("r1"), false);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite replaces the previous id when a rewrite re-keys a record", () => {
  const dir = "/tmp/remnic-rule-patch-rekey";
  clearMemoryCache();
  const rulePath = `${dir}/rules/r1.md`;
  setCachedRuleMemories(dir, [memory("r1", rulePath)], 3);
  const renamed = memory("r1-new", rulePath);
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added: renamed }, 3, 4, ""), true);
  const view = getCachedRuleMemories(dir, 4, "");
  assert.ok(view);
  assert.equal(view.byId.has("r1"), false, "stale id cannot linger in byId");
  assert.equal(view.byId.get("r1-new"), renamed);
  assert.deepEqual(view.all.map((m) => m.frontmatter.id), ["r1-new"]);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite refuses a view that is not at the pre-write version or key", () => {
  const dir = "/tmp/remnic-rule-patch-guard";
  clearMemoryCache();
  setCachedRuleMemories(dir, [memory("r1", `${dir}/rules/r1.md`)], 5, true, "key-a");
  const added = memory("r2", `${dir}/rules/r2.md`);
  assert.equal(
    patchCachedRuleMemoriesOnWrite(dir, { added }, 4, 5, "key-a"),
    false,
    "a version the entry is not at is a miss (a peer bump landed)",
  );
  assert.equal(
    patchCachedRuleMemoriesOnWrite(dir, { added }, 5, 6, "key-b"),
    false,
    "another secure-store key identity cannot patch this entry",
  );
  assert.equal(
    patchCachedRuleMemoriesOnWrite("/tmp/remnic-rule-patch-absent", { added }, 5, 6, ""),
    false,
    "an absent entry is not created from a single-file patch",
  );
  const view = getCachedRuleMemories(dir, 5, "key-a");
  assert.deepEqual(view?.all.map((m) => m.frontmatter.id), ["r1"], "refused patches leave the view untouched");
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite replaces an updated rule in place without duplicating it", () => {
  const dir = "/tmp/remnic-rule-patch-update";
  clearMemoryCache();
  const original = memory("r1", `${dir}/rules/r1.md`);
  setCachedRuleMemories(dir, [original], 1);
  const updated = memory("r1", `${dir}/rules/r1.md`, { confidence: 0.5, updated: "2026-12-02T00:00:00.000Z" });
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added: updated }, 1, 2, ""), true);
  const view = getCachedRuleMemories(dir, 2, "");
  assert.equal(view?.all.length, 1);
  assert.equal(view?.all[0], updated);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite refuses a new rule whose source memory is not in byId", () => {
  const dir = "/tmp/remnic-rule-patch-source-missing";
  clearMemoryCache();
  setCachedRuleMemories(dir, [], 2);
  const added = memory("r1", `${dir}/rules/r1.md`, { sourceMemoryId: "src-1" });
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added }, 2, 3, ""), false);
  const view = getCachedRuleMemories(dir, 2, "");
  assert.deepEqual(view?.all.map((m) => m.frontmatter.id), [], "refused patch leaves the view untouched");
  assert.equal(view?.byId.has("r1"), false);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite patches a new rule whose source memory is in byId", () => {
  const dir = "/tmp/remnic-rule-patch-source-present";
  clearMemoryCache();
  const source = memory("src-1", `${dir}/facts/src-1.md`, { category: "fact" });
  setCachedRuleMemories(dir, [source], 2);
  const added = memory("r1", `${dir}/rules/r1.md`, { sourceMemoryId: "src-1" });
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added }, 2, 3, ""), true);
  const view = getCachedRuleMemories(dir, 3, "");
  assert.deepEqual(view?.all.map((m) => m.frontmatter.id), ["r1"]);
  assert.equal(view?.byId.get("src-1"), source);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite drops a removed non-rule memory from byId", () => {
  const dir = "/tmp/remnic-rule-patch-delete-source";
  clearMemoryCache();
  const sourcePath = `${dir}/facts/src-1.md`;
  setCachedRuleMemories(
    dir,
    [memory("src-1", sourcePath, { category: "fact" }), memory("r1", `${dir}/rules/r1.md`, { sourceMemoryId: "src-1" })],
    9,
  );
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { removedPath: sourcePath }, 9, 10, ""), true);
  const view = getCachedRuleMemories(dir, 10, "");
  assert.equal(view?.byId.has("src-1"), false, "a deleted non-rule memory leaves byId");
  assert.equal(view?.byId.has("r1"), true);
  assert.deepEqual(view?.all.map((m) => m.frontmatter.id), ["r1"]);
  clearMemoryCache();
});

test("patchCachedRuleMemoriesOnWrite drops a previous archived id at the same path on re-key", () => {
  const dir = "/tmp/remnic-rule-patch-rekey-archived";
  clearMemoryCache();
  const rulePath = `${dir}/rules/r1.md`;
  // An archived rule lives in byId but not in the live-rule list `all`.
  setCachedRuleMemories(dir, [memory("r1", rulePath, { status: "archived" })], 4);
  const renamed = memory("r1-new", rulePath);
  assert.equal(patchCachedRuleMemoriesOnWrite(dir, { added: renamed }, 4, 5, ""), true);
  const view = getCachedRuleMemories(dir, 5, "");
  assert.equal(view?.byId.has("r1"), false, "the previous id cannot linger beside the new one");
  assert.equal(view?.byId.get("r1-new"), renamed);
  assert.deepEqual(view?.all.map((m) => m.frontmatter.id), ["r1-new"]);
  clearMemoryCache();
});
