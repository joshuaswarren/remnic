import assert from "node:assert/strict";
import { readFile, utimes } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import { ContentHashIndex } from "./storage/content-hash-index.js";
import { cleanupDir, makeLifecycleConfig, mkTempMemoryDir } from "./testing/orchestrator-lite.js";

const options = { concurrency: false } as const;
const FACT = "The build runs on four cores.";
const DECISION = "We ship on Tuesdays.";

class TestStorage extends StorageManager {
  invalidateFactHashes(): void {
    this.markFactHashIndexNotAuthoritative();
  }
}

/** A store with a fact and a decision, whose index `first` has rebuilt, and a second storage object that has not used it yet. */
interface RebuiltStore {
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
  const rebuilds = t.mock.method(ContentHashIndex.prototype, "rebuildUnderLock");
  const first = new TestStorage(memoryDir);
  assert.equal(await first.isFactContentHashAuthoritative(), true);
  assert.equal(rebuilds.mock.callCount(), 1);
  return {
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

const changes: Array<[name: string, change: (store: RebuiltStore) => Promise<void> | void]> = [
  ["a memory was written", async ({ seed }) => void (await seed.writeMemory("decision", "A new decision.", { source: "test" }))],
  ["a memory was archived", async ({ seed, factId }) => {
    const fact = await seed.getMemoryById(factId);
    assert.ok(fact);
    await seed.archiveMemory(fact);
  }],
  ["the index file changed", ({ indexPath }) => utimes(indexPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000))],
  ["the first one has a change it has not saved", async ({ first }) => {
    (await first.getAuthoritativeFactHashIndex()).addFact("Not on disk yet.");
  }],
  ["the first one no longer trusts its index", ({ first }) => first.invalidateFactHashes()],
  ["the second one reads with another key", ({ second }) => {
    second.hotCacheKeyId = () => "secure-store:key:1";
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
  });
}
