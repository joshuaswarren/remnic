import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { setHotReuseAllowed } from "./hot-cache-retention.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import {
  clearMemoryCache,
  forgetAllForDir,
  getHotCacheEntry,
  type HotCacheStatsSnapshot,
  setCachedMemories,
} from "./memory-cache.js";
import { invalidateRuleMemoriesFastCache } from "./rule-memories-fast.js";
import { readRecallRules } from "./semantic-rule-verifier.js";
import { reuseUnchangedMemory } from "./storage/hot-cache-validation.js";
import { StorageManager } from "./storage.js";
import { keptMemories, readMemoryUnlessUnchanged } from "./unchanged-memory-reads.js";

const options = { concurrency: false } as const;
/** A whole second, so that setting it again gives exactly the same time. */
const MODIFIED = new Date(1_700_000_000_000);

/**
 * A store with a rule and its source, read as a whole once, as a server does when it starts. The clock stands
 * still `sinceChangeMs` after the last change of the rule, so by default the files count as settled.
 */
async function makeReadStore(t: TestContext, sinceChangeMs = 60_000) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-corpus-reads-"));
  clearMemoryCache();
  invalidateRuleMemoriesFastCache();
  StorageManager.setHotMemoriesCacheDefault(memoryDir, true, 600_000);
  t.after(async () => {
    setHotReuseAllowed(memoryDir, true);
    clearMemoryCache();
    invalidateRuleMemoriesFastCache();
    await rm(memoryDir, { recursive: true, force: true });
  });
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const { id: sourceId } = await storage.writeMemory("fact", "Wait for the review.", { source: "test", memoryKind: "episode" });
  const { id: ruleId } = await storage.writeMemory("rule", "IF review pending THEN wait AAAA", {
    source: "semantic-rule-promotion",
    memoryKind: "note",
    sourceMemoryId: sourceId,
  });
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const rulePath = (await storage.collectActiveMemoryPaths()).find((file) => path.basename(file) === `${ruleId}.md`);
  assert.ok(rulePath);
  await utimes(rulePath, MODIFIED, MODIFIED);
  t.mock.timers.enable({ apis: ["Date"], now: Math.ceil((await stat(rulePath)).ctimeMs) + sinceChangeMs });
  clearMemoryCache();
  invalidateRuleMemoriesFastCache();
  const corpus = await storage.readAllMemories();
  assert.equal(corpus.length, 2);
  const inCorpus = corpus.find((memory) => memory.path === rulePath);
  assert.ok(inCorpus);
  const reads = t.mock.method(StorageManager.prototype, "readMemoryByPath");
  return { memoryDir, storage, rulePath, sourceId, inCorpus, reads: () => reads.mock.callCount() };
}

test("after a read of the whole store, the rule view reads no file again", options, async (t) => {
  const { storage, sourceId, reads } = await makeReadStore(t);
  const { all, byId } = await readRecallRules(storage, false);
  assert.deepEqual(all.map((rule) => rule.content.trim()), ["IF review pending THEN wait AAAA"]);
  assert.equal(byId.get(sourceId)?.content.trim(), "Wait for the review.");
  assert.equal(reads(), 0);
});

test("after a read of the whole store, a window holds the same memories in the same order", options, async (t) => {
  const { storage, inCorpus } = await makeReadStore(t);
  const reused = await storage.readMemoriesWindow({ maxMemories: 2 });
  assert.ok(reused.memories.includes(inCorpus), "the window must take the record that was already read");
  clearMemoryCache();
  const fresh = await storage.readMemoriesWindow({ maxMemories: 2 });
  assert.ok(!fresh.memories.includes(inCorpus));
  assert.deepEqual(reused, fresh);
});

test("a window reads the files that changed and keeps their place", options, async (t) => {
  const { storage, rulePath } = await makeReadStore(t);
  const before = await storage.readMemoriesWindow({ maxMemories: 2 });
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  const after = await storage.readMemoriesWindow({ maxMemories: 2 });
  assert.deepEqual(after.filePaths, before.filePaths);
  assert.deepEqual(after.memories.map((memory) => memory.path), before.memories.map((memory) => memory.path));
  assert.match(after.memories.find((memory) => memory.path === rulePath)?.content ?? "", /BBBB/);
});

test("an edit after the whole read is seen even when size and modification time stay the same", options, async (t) => {
  const { storage, rulePath } = await makeReadStore(t);
  const read = await stat(rulePath);
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  await utimes(rulePath, MODIFIED, MODIFIED);
  const edited = await stat(rulePath);
  assert.deepEqual([edited.mtimeMs, edited.size], [read.mtimeMs, read.size]);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
  assert.match((await readMemoryUnlessUnchanged(storage, rulePath))?.content ?? "", /BBBB/);
});

test("a second whole read that takes over a record does not vouch for a newer version of the file", options, async (t) => {
  const { memoryDir, storage, rulePath, inCorpus } = await makeReadStore(t);
  const first = getHotCacheEntry(memoryDir, storage.hotCacheKeyId());
  assert.ok(first);
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  await utimes(rulePath, MODIFIED, MODIFIED);
  // A scan goes by size and modification time only, so it takes the old record over.
  const second: HotCacheStatsSnapshot = new Map();
  assert.equal(await reuseUnchangedMemory(rulePath, { ...first, reused: 0 }, second), inCorpus);
  setCachedMemories(memoryDir, [inCorpus], storage.getMemoryCorpusVersion(), storage.hotCacheKeyId(), 0, second);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
  assert.match((await readMemoryUnlessUnchanged(storage, rulePath))?.content ?? "", /BBBB/);
});

test("a file that had just changed when the store was read is read again", options, async (t) => {
  const { storage, rulePath, reads } = await makeReadStore(t, 1_000);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 1);
});

test("a record of the whole read is used for no longer than the hot-memories time limit", options, async (t) => {
  const { storage, rulePath, inCorpus } = await makeReadStore(t);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [inCorpus]);
  t.mock.timers.setTime(Date.now() + storage.hotCacheTtlMs());
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
});

test("a whole read is not used after a purge, under another key, or with reuse switched off", options, async (t) => {
  const { memoryDir, storage, rulePath, inCorpus } = await makeReadStore(t);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [inCorpus]);
  const otherKey = {
    dir: storage.dir,
    hotCacheTtlMs: () => 0,
    hotCacheKeyId: () => "key-b",
    isHotCacheEnabled: () => true,
    readMemoryByPath: (filePath: string) => storage.readMemoryByPath(filePath),
  };
  assert.deepEqual(await keptMemories(otherKey, [rulePath]), [null]);
  setHotReuseAllowed(memoryDir, false);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
  setHotReuseAllowed(memoryDir, true);
  forgetAllForDir(memoryDir);
  assert.deepEqual(await keptMemories(storage, [rulePath]), [null]);
});
