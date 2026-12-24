import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { setHotReuseAllowed } from "./hot-cache-retention.js";
import { clearMemoryCache, forgetAllForDir, invalidateForScope, reusableReadsFor } from "./memory-cache.js";
import { invalidateRuleMemoriesFastCache } from "./rule-memories-fast.js";
import { searchVerifiedSemanticRules } from "./semantic-rule-verifier.js";
import { StorageManager } from "./storage.js";
import { readMemoryUnlessUnchanged } from "./unchanged-memory-reads.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";

const options = { concurrency: false } as const;

/** A store with one rule. The clock runs a minute ahead, so its files count as settled. */
async function makeStore(t: TestContext) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-unchanged-"));
  clearMemoryCache();
  invalidateRuleMemoriesFastCache();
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
  const rulePath = (await storage.collectActiveMemoryPaths()).find((candidate) => path.basename(candidate) === `${ruleId}.md`);
  assert.ok(rulePath);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const reads = t.mock.method(StorageManager.prototype, "readMemoryByPath");
  return { memoryDir, storage, rulePath, reads: () => reads.mock.callCount() };
}

test("a file is read once while it does not change", options, async (t) => {
  const { storage, rulePath, reads } = await makeStore(t);
  const first = await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(await readMemoryUnlessUnchanged(storage, rulePath), first);
  assert.equal(reads(), 1);
});

test("an edit is seen even when size and modification time stay the same", options, async (t) => {
  const { storage, rulePath } = await makeStore(t);
  // A whole second, so that setting it again gives exactly the same time.
  const modified = new Date(1_700_000_000_000);
  await utimes(rulePath, modified, modified);
  const { mtimeMs, size } = await stat(rulePath);
  await readMemoryUnlessUnchanged(storage, rulePath);
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  await utimes(rulePath, modified, modified);
  const edited = await stat(rulePath);
  assert.deepEqual([edited.mtimeMs, edited.size], [mtimeMs, size]);
  assert.match((await readMemoryUnlessUnchanged(storage, rulePath))?.content ?? "", /BBBB/);
});

test("a file that has just changed is not kept", options, async (t) => {
  const { storage, rulePath, reads } = await makeStore(t);
  const { ctimeMs, mtimeMs } = await stat(rulePath);
  t.mock.timers.setTime(Math.ceil(Math.max(ctimeMs, mtimeMs)) + 1_000);
  await readMemoryUnlessUnchanged(storage, rulePath);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 2);
});

test("a file the corpus scan has read is not read again", options, async (t) => {
  const { storage, rulePath, reads } = await makeStore(t);
  const scanned = (await storage.readAllMemories()).find((memory) => memory.path === rulePath);
  assert.ok(scanned);
  assert.equal(await readMemoryUnlessUnchanged(storage, rulePath), scanned);
  assert.equal(reads(), 0);
  const window = await storage.readMemoriesWindow({ maxMemories: 10, reuseUnchanged: true });
  assert.ok(window.memories.includes(scanned));
  assert.ok(!(await storage.readMemoriesWindow({ maxMemories: 10 })).memories.includes(scanned), "other window reads go to disk");
});

test("an edit after the corpus scan is seen even when size and modification time stay the same", options, async (t) => {
  const { storage, rulePath } = await makeStore(t);
  const modified = new Date(1_700_000_000_000);
  await utimes(rulePath, modified, modified);
  await storage.readAllMemories();
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  await utimes(rulePath, modified, modified);
  assert.match((await readMemoryUnlessUnchanged(storage, rulePath))?.content ?? "", /BBBB/);
  const window = await storage.readMemoriesWindow({ maxMemories: 10, reuseUnchanged: true });
  assert.match(window.memories.find((memory) => memory.path === rulePath)?.content ?? "", /BBBB/);
});

test("a file that had just changed when the corpus scan read it is read again", options, async (t) => {
  const { storage, rulePath, reads } = await makeStore(t);
  const { ctimeMs, mtimeMs } = await stat(rulePath);
  t.mock.timers.setTime(Math.ceil(Math.max(ctimeMs, mtimeMs)) + 1_000);
  await storage.readAllMemories();
  t.mock.timers.setTime(Date.now() + 10_000);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 1);
});

test("a file is read again once the corpus scan's read is older than the time limit", options, async (t) => {
  const { memoryDir, storage, rulePath, reads } = await makeStore(t);
  StorageManager.setHotMemoriesCacheDefault(memoryDir, true, 5_000);
  await storage.readAllMemories();
  t.mock.timers.setTime(Date.now() + 5_000);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 1);
});

test("a deleted file is null", options, async (t) => {
  const { storage, rulePath } = await makeStore(t);
  await readMemoryUnlessUnchanged(storage, rulePath);
  await rm(rulePath);
  assert.equal(await readMemoryUnlessUnchanged(storage, rulePath), null);
});

test("nothing is kept when the hot cache or reuse is switched off", options, async (t) => {
  const { memoryDir, storage, rulePath, reads } = await makeStore(t);
  const uncached = new StorageManager(memoryDir, undefined, false);
  await readMemoryUnlessUnchanged(uncached, rulePath);
  await readMemoryUnlessUnchanged(uncached, rulePath);
  assert.equal(reads(), 2);
  setHotReuseAllowed(memoryDir, false);
  await readMemoryUnlessUnchanged(storage, rulePath);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 4);
});

test("a memory read while the store is released is not kept", options, async (t) => {
  const { memoryDir, storage, rulePath, reads } = await makeStore(t);
  const releasing = {
    dir: storage.dir,
    hotCacheTtlMs: () => 0,
    hotCacheKeyId: () => storage.hotCacheKeyId(),
    isHotCacheEnabled: () => true,
    readMemoryByPath: async (filePath: string) => {
      const memory = await storage.readMemoryByPath(filePath);
      forgetAllForDir(memoryDir);
      return memory;
    },
  };
  await readMemoryUnlessUnchanged(releasing, rulePath);
  await readMemoryUnlessUnchanged(storage, rulePath);
  assert.equal(reads(), 2);
});

test("a memory that a write overtook while it was read is not kept", options, async (t) => {
  const { storage, rulePath } = await makeStore(t);
  let overtake = true;
  const overtaken = {
    dir: storage.dir,
    hotCacheTtlMs: () => 0,
    hotCacheKeyId: () => storage.hotCacheKeyId(),
    isHotCacheEnabled: () => true,
    readMemoryByPath: async (filePath: string) => {
      const memory = await storage.readMemoryByPath(filePath);
      if (overtake) await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
      overtake = false;
      return memory;
    },
  };
  assert.match((await readMemoryUnlessUnchanged(overtaken, rulePath))?.content ?? "", /AAAA/);
  assert.equal(reusableReadsFor(storage.dir, storage.hotCacheKeyId()).size, 0);
  assert.match((await readMemoryUnlessUnchanged(overtaken, rulePath))?.content ?? "", /BBBB/);
});

test("a memory read with one encryption key is not served under another", options, async (t) => {
  const { storage, rulePath, reads } = await makeStore(t);
  let keyId = "key-a";
  const keyed = {
    dir: storage.dir,
    hotCacheTtlMs: () => 0,
    hotCacheKeyId: () => keyId,
    isHotCacheEnabled: () => true,
    readMemoryByPath: (filePath: string) => storage.readMemoryByPath(filePath),
  };
  await readMemoryUnlessUnchanged(keyed, rulePath);
  keyId = "key-b";
  await readMemoryUnlessUnchanged(keyed, rulePath);
  assert.equal(reads(), 2);
});

test("after a write by another process, recall reads only the rule that changed", options, async (t) => {
  const { memoryDir, storage, rulePath, reads } = await makeStore(t);
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const recall = async () => {
    // What a version bump by another process does to this one: both views miss.
    invalidateForScope(memoryDir, "memory-create");
    invalidateRuleMemoriesFastCache(memoryDir);
    const before = reads();
    const [result] = await searchVerifiedSemanticRules({ memoryDir, query: "review pending", maxResults: 3 });
    return { content: result?.rule.content, status: result?.verificationStatus, reads: reads() - before };
  };
  assert.deepEqual(await recall(), { content: "IF review pending THEN wait AAAA", status: "verified", reads: 2 });
  assert.deepEqual(await recall(), { content: "IF review pending THEN wait AAAA", status: "verified", reads: 0 });
  await writeFile(rulePath, (await readFile(rulePath, "utf8")).replace("AAAA", "BBBB"));
  assert.deepEqual(await recall(), { content: "IF review pending THEN wait BBBB", status: "verified", reads: 1 });
});
