import assert from "node:assert/strict";
import { appendFile, readFile, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { clearMemoryCache, invalidateAllForDir } from "./memory-cache.js";
import { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import { ContentHashIndex } from "./storage/content-hash-index.js";
import { cleanupDir, makeLifecycleConfig, mkTempMemoryDir } from "./testing/orchestrator-lite.js";

const options = { concurrency: false } as const;
const FACT = "The build runs on four cores.";
const DECISION = "We ship on Tuesdays.";
const COLD_FACT = "The old build ran on two cores.";

class TestStorage extends StorageManager {
  invalidateFactHashes(): void {
    this.markFactHashIndexNotAuthoritative();
  }

  /** Load the index file without the rebuild that the first use needs, as `lookupContentHash` does first. */
  async loadFactHashes(): Promise<void> {
    await this["getFactHashIndex"]();
  }
}

/** Run `change` when the index of `storage` has been compared with the file, before the caller goes on. */
function duringNextFileCheck(storage: TestStorage, change: () => void): void {
  const index = storage["factHashIndex"];
  assert.ok(index);
  const check = index.isDiskFingerprintCurrent.bind(index);
  index.isDiskFingerprintCurrent = async () => {
    index.isDiskFingerprintCurrent = check;
    const current = await check();
    change();
    return current;
  };
}

/** A store with a fact, a decision and a cold fact, whose index `first` has rebuilt, and a second storage object that has not used it yet. */
interface RebuiltStore {
  t: TestContext;
  seed: StorageManager;
  factId: string;
  first: TestStorage;
  second: TestStorage;
  indexPath: string;
  /** Rebuilds since the one of `first`. */
  moreRebuilds: () => number;
}

async function makeRebuiltStore(t: TestContext): Promise<RebuiltStore> {
  const memoryDir = await mkTempMemoryDir("fact-hash-handover");
  t.after(() => cleanupDir(memoryDir));
  const seed = new StorageManager(memoryDir);
  await seed.ensureDirectories();
  const { id: factId } = await seed.writeMemory("fact", FACT, { source: "test" });
  await seed.writeMemory("decision", DECISION, { source: "test" });
  const { id: coldId } = await seed.writeMemory("fact", COLD_FACT, { source: "test" });
  const demoted = await seed.getMemoryById(coldId);
  assert.ok(demoted);
  await seed.migrateMemoryToTier(demoted, "cold");
  const rebuilds = t.mock.method(ContentHashIndex.prototype, "rebuildUnderLock");
  const first = new TestStorage(memoryDir);
  assert.equal(await first.isFactContentHashAuthoritative(), true);
  assert.equal(rebuilds.mock.callCount(), 1);
  return {
    t,
    seed,
    factId,
    first,
    second: new TestStorage(memoryDir),
    indexPath: path.join(memoryDir, "state", "fact-hashes.txt"),
    moreRebuilds: () => rebuilds.mock.callCount() - 1,
  };
}

test("a server start rebuilds the index from the corpus once", options, async (t) => {
  const memoryDir = await mkTempMemoryDir("fact-hash-handover-start");
  const seed = new StorageManager(memoryDir);
  await seed.ensureDirectories();
  await seed.writeMemory("fact", FACT, { source: "test" });
  const rebuilds = t.mock.method(ContentHashIndex.prototype, "rebuildUnderLock");
  const orchestrator = new Orchestrator(makeLifecycleConfig(memoryDir, { factDeduplicationEnabled: true }));
  try {
    await orchestrator.initialize();
    await orchestrator.deferredReady;
    const recallStorage = await orchestrator.getStorage(orchestrator.config.defaultNamespace);
    assert.equal(await recallStorage.isFactContentHashAuthoritative(), true);
    assert.equal(await recallStorage.hasFactContentHash(FACT), true);
    assert.equal(rebuilds.mock.callCount(), 1);
  } finally {
    await orchestrator.destroy();
    await cleanupDir(memoryDir);
  }
});

test("the second storage object answers from the taken index as from a rebuild of its own", options, async (t) => {
  const { second, moreRebuilds } = await makeRebuiltStore(t);
  assert.equal(await second.isFactContentHashAuthoritative(), true);
  assert.equal(await second.hasFactContentHash(FACT), true);
  assert.equal(await second.hasFactContentHash(COLD_FACT), true);
  assert.equal(await second.hasFactContentHash(DECISION), false, "a decision is no fact");
  assert.deepEqual(await second.lookupContentHash(DECISION), { present: true, authoritative: true });
  assert.deepEqual(await second.lookupContentHash("Never written."), { present: false, authoritative: true });
  assert.equal(moreRebuilds(), 0);
});

test("the two storage objects do not share the index they hold", options, async (t) => {
  const { first, second, indexPath } = await makeRebuiltStore(t);
  await second.isFactContentHashAuthoritative();
  const own = await second.getAuthoritativeFactHashIndex();
  const other = await first.getAuthoritativeFactHashIndex();
  assert.notEqual(own, other);
  own.addFact("Only the second one knows this.");
  assert.equal(other.hasFact("Only the second one knows this."), false);
  await own.saveMergingWithDisk();
  const saved = await readFile(indexPath, "utf8");
  for (const content of [FACT, DECISION, "Only the second one knows this."]) {
    assert.ok(saved.includes(ContentHashIndex.computeHash(content)), content);
  }
});

/** An empty process in front of a store with a decision and a fact, for tests that shape the first rebuild themselves. */
async function makeColdStore(t: TestContext) {
  const memoryDir = await mkTempMemoryDir("fact-hash-handover-reads");
  t.after(() => cleanupDir(memoryDir));
  const seed = new StorageManager(memoryDir);
  await seed.ensureDirectories();
  await seed.writeMemory("decision", DECISION, { source: "test" });
  const { id } = await seed.writeMemory("fact", FACT, { source: "test" });
  const fact = await seed.getMemoryById(id);
  assert.ok(fact);
  clearMemoryCache();
  return {
    seed,
    factPath: fact.path,
    first: new StorageManager(memoryDir),
    second: new StorageManager(memoryDir),
    /** What this process sees of a write by another one, besides the file. */
    moveVersion: () => appendFile(path.join(memoryDir, "state", ".memory-corpus-version.log"), "x"),
  };
}

test("an index built from a read that another process overtook is not handed over", options, async (t) => {
  const { seed, factPath, first, second, moveVersion } = await makeColdStore(t);
  const factText = await readFile(factPath, "utf8");
  await rm(factPath);
  await moveVersion();

  const listed = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  const listPaths = seed.collectActiveMemoryPaths.bind(seed);
  seed.collectActiveMemoryPaths = async (listOptions) => {
    const paths = await listPaths(listOptions);
    listed.resolve();
    await goOn.promise;
    return paths;
  };
  const olderRead = seed.readAllMemories();
  await listed.promise;
  await writeFile(factPath, factText);
  await moveVersion();
  // The rebuild starts after the write, but joins the read that began before it.
  const joined = Promise.withResolvers<void>();
  const readAll = first.readAllMemories.bind(first);
  first.readAllMemories = (readOptions) => {
    const read = readAll(readOptions);
    joined.resolve();
    return read;
  };
  const rebuilt = first.isFactContentHashAuthoritative();
  await joined.promise;
  goOn.resolve();
  assert.equal((await olderRead).length, 1);
  await rebuilt;

  assert.equal(await second.isFactContentHashAuthoritative(), true);
  assert.equal(await second.hasFactContentHash(FACT), true);
});

test("an index is not handed over as built from a hot read that came later", options, async (t) => {
  const { seed, factPath, first, second } = await makeColdStore(t);
  StorageManager.setHotMemoriesCacheDefault(seed.dir, true, 5_000);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const readCold = first.readAllColdMemories.bind(first);
  let replaced = false;
  first.readAllColdMemories = async (readOptions) => {
    if (!replaced) {
      replaced = true;
      // Deleted by hand, so no version moves. The hot read expires, and somebody else reads the store again.
      await rm(factPath);
      t.mock.timers.setTime(Date.now() + 6_000);
      assert.equal((await seed.readAllMemories()).length, 1);
    }
    return readCold(readOptions);
  };
  assert.equal(await first.isFactContentHashAuthoritative(), true);
  assert.equal(replaced, true);

  assert.equal(await second.isFactContentHashAuthoritative(), true);
  assert.equal(await second.hasFactContentHash(FACT), false);
});

const changes: Array<[name: string, change: (store: RebuiltStore) => Promise<void> | void]> = [
  ["a memory was written", async ({ seed }) => void (await seed.writeMemory("decision", "A new decision.", { source: "test" }))],
  ["a memory was archived", async ({ seed, factId }) => {
    const fact = await seed.getMemoryById(factId);
    assert.ok(fact);
    await seed.archiveMemory(fact);
  }],
  ["another process removed a memory", async ({ seed, factId }) => {
    const fact = await seed.getMemoryById(factId);
    assert.ok(fact);
    await rm(fact.path);
    // All that this process can see of it: the file is gone, and the version log of the store grew.
    await appendFile(path.join(seed.dir, "state", ".memory-corpus-version.log"), "x");
  }],
  ["the index file changed", ({ indexPath }) => utimes(indexPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000))],
  ["the first one has a change it has not saved", async ({ first }) => {
    (await first.getAuthoritativeFactHashIndex()).addFact("Not on disk yet.");
  }],
  ["the first one saved a hash that no memory in the store has", async ({ first }) => {
    const index = await first.getAuthoritativeFactHashIndex();
    index.addFact("Registered, but in no memory.");
    await index.saveMergingWithDisk();
    assert.equal(index.hasPendingChanges, false);
  }],
  ["the first one dropped a hash from its fact-only part, which is never saved", async ({ first }) => {
    (await first.getAuthoritativeFactHashIndex()).removeFactByHash(ContentHashIndex.computeHash(FACT));
  }],
  ["the memory caches of the store were emptied", ({ seed }) => invalidateAllForDir(seed.dir)],
  ["the first one no longer trusts its index", ({ first }) => first.invalidateFactHashes()],
  ["the second one reads with another key", ({ second }) => {
    second.hotCacheKeyId = () => "secure-store:key:1";
  }],
  ["the key of the second one changes while the index file is checked", ({ first, second }) => {
    duringNextFileCheck(first, () => {
      second.hotCacheKeyId = () => "secure-store:key:1";
    });
  }],
  ["the offer is withdrawn while the index file is checked", ({ first }) => {
    duringNextFileCheck(first, () => first.invalidateFactHashes());
  }],
  ["the second one has already loaded the index file", async ({ second }) => {
    await second.loadFactHashes();
  }],
  ["the second one starts to load the index file while it is checked", ({ first, second }) => {
    duringNextFileCheck(first, () => void second.loadFactHashes());
  }],
  ["a memory file was deleted by hand and the hot read has expired", async ({ seed, factId, t }) => {
    const fact = await seed.getMemoryById(factId);
    assert.ok(fact);
    await rm(fact.path);
    // Shorter than the time limit of the cold read, which would end the offer too.
    StorageManager.setHotMemoriesCacheDefault(seed.dir, true, 5_000);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6_000 });
  }],
  ["a cold memory was deleted by hand and somebody has read the cold tier again", async ({ seed, t }) => {
    const [coldFact] = await seed.readAllColdMemories();
    assert.ok(coldFact);
    await rm(coldFact.path);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + StorageManager.COLD_SCAN_CACHE_TTL_MS });
    assert.equal((await seed.readAllColdMemories()).length, 0);
  }],
  ["the cold read has expired", ({ t }) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + StorageManager.COLD_SCAN_CACHE_TTL_MS });
  }],
  ["the second one strips another citation format", ({ second }) => {
    second.citationTemplate = "[[{sessionId}]]";
  }],
];

for (const [name, change] of changes) {
  test(`the second storage object rebuilds when ${name}`, options, async (t) => {
    const store = await makeRebuiltStore(t);
    await change(store);
    const before = store.moreRebuilds();
    assert.equal(await store.second.isFactContentHashAuthoritative(), true);
    assert.equal(store.moreRebuilds() - before, 1);
    const factIsActive = (await store.second.readAllMemories()).some(({ frontmatter }) => frontmatter.id === store.factId);
    assert.equal(await store.second.hasFactContentHash(FACT), factIsActive);
    const coldFacts = await store.second.readAllColdMemories();
    assert.equal(await store.second.hasFactContentHash(COLD_FACT), coldFacts.length === 1);
    for (const content of ["Not on disk yet.", "Registered, but in no memory."]) {
      assert.equal((await store.second.lookupContentHash(content)).present, false, content);
    }
  });
}
