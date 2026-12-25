import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { ContentHashIndex, StorageManager } from "./storage.js";
import { removeFactHashesNoActiveFactHolds } from "./storage/fact-hash-corpus-scan.js";
import type { MemoryFile } from "./types.js";

// The scans that hash every memory of the corpus pause between memories (#3903).
// Each test makes every slice end at once, runs other work in the first pause,
// and checks that the result is the one the scan gave when it ran without a
// pause and that work could only run after it.

const FACTS = [
  "the invoice export runs every monday morning",
  "the staging cluster lives in the frankfurt region",
  "release notes are written by the on call engineer",
  "the billing service retries a failed charge three times",
  "customer onboarding uses the revised checklist",
  "the vendor contract renews at the end of march",
];

async function seededStorage(t: TestContext): Promise<{ dir: string; storage: StorageManager; memories: Map<string, MemoryFile> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-hash-scan-pauses-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  for (const fact of FACTS) await storage.writeMemory("fact", fact, { source: "test" });
  const memories = new Map((await storage.readAllMemories()).map((memory) => [memory.content, memory]));
  assert.equal(memories.size, FACTS.length);
  return { dir, storage, memories };
}

function memoryOf(memories: Map<string, MemoryFile>, content: string): MemoryFile {
  const memory = memories.get(content);
  assert.ok(memory, `seeded memory "${content}"`);
  return memory;
}

/**
 * Runs `work` once, in the first event-loop turn after the next read of the cold tier returns.
 * Returns the mock, which counts the reads of the cold tier.
 */
function runAfterNextCorpusRead(t: TestContext, storage: StorageManager, work: () => void) {
  const readCold = storage.readAllColdMemories.bind(storage);
  let pending = true;
  return t.mock.method(storage, "readAllColdMemories", async () => {
    const cold = await readCold();
    if (pending) {
      pending = false;
      setImmediate(work);
    }
    return cold;
  });
}

/** Every look at the clock is 10 ms later, so each slice is over as soon as it is checked. */
function endEverySliceAtOnce(t: TestContext): void {
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 10));
}

test("a fact-hash rebuild pauses between memories, and a change made in a pause wins over the list it works from", async (t) => {
  const { dir, storage, memories } = await seededStorage(t);
  const index = await storage.getSharedFactHashIndex();
  const [archived, readded, ...untouched] = FACTS;
  const written = "a fact that was written while the rebuild was paused";

  // Another process published to the durable index, so the next use rebuilds from the corpus.
  const indexPath = path.join(dir, "state", "fact-hashes.txt");
  const later = new Date(Date.now() + 60_000);
  await utimes(indexPath, later, later);

  let hashedWhenOtherWorkRan = -1;
  runAfterNextCorpusRead(t, storage, () => {
    hashedWhenOtherWorkRan = index.size;
    // An archive: the list the rebuild works from still has this fact as active.
    index.removeByHash(ContentHashIndex.computeHash(archived));
    storage.removeFactOnlyHashForMemory(memoryOf(memories, archived));
    // A new fact.
    index.addFact(written);
    // Removed and registered again: the registration is the latest change.
    index.removeByHash(ContentHashIndex.computeHash(readded));
    index.removeFactByHash(ContentHashIndex.computeHash(readded));
    index.addFactByHash(ContentHashIndex.computeHash(readded));
  });
  endEverySliceAtOnce(t);

  assert.equal(await storage.getSharedFactHashIndex(), index);

  assert.ok(
    hashedWhenOtherWorkRan >= 0 && hashedWhenOtherWorkRan < FACTS.length,
    `other work ran when ${hashedWhenOtherWorkRan} of ${FACTS.length} memories were hashed`,
  );
  assert.equal(index.has(archived), false, "the archived fact stays out of the shared index");
  assert.equal(index.hasFact(archived), false, "the archived fact stays out of the fact-only partition");
  assert.equal(index.has(written), true);
  assert.equal(index.hasFact(written), true);
  assert.equal(index.has(readded), true);
  assert.equal(index.hasFact(readded), true);
  for (const fact of untouched) {
    assert.equal(index.has(fact), true, fact);
    assert.equal(index.hasFact(fact), true, fact);
  }
  assert.equal(index.size, FACTS.length);

  const published = new Set((await readFile(indexPath, "utf8")).split("\n"));
  assert.equal(published.has(ContentHashIndex.computeHash(archived)), false, "the archived hash is not published");
  assert.equal(published.has(ContentHashIndex.computeHash(written)), true, "the new hash is published");
  assert.equal(index.hasPendingChanges, false, "the rebuild published the changes made in the pause");
  assert.equal(await storage.isFactContentHashAuthoritative(), true);
});

test("removing fact hashes pauses between memories, and a hash registered in a pause is kept", async (t) => {
  const { storage, memories } = await seededStorage(t);
  const index = await storage.getSharedFactHashIndex();
  const [rewritten, reusedByNote, plain, ...untouched] = FACTS;
  assert.equal(await storage.isFactContentHashAuthoritative(), true);

  let registeredWhenOtherWorkRan: boolean | undefined;
  runAfterNextCorpusRead(t, storage, () => {
    registeredWhenOtherWorkRan = index.hasFact(rewritten);
    // The same fact is written again.
    index.addFact(rewritten);
    // A memory of another category registers the same text.
    index.add(reusedByNote);
  });
  endEverySliceAtOnce(t);

  await storage.removeFactContentHashesForMemories([
    memoryOf(memories, rewritten),
    memoryOf(memories, reusedByNote),
    memoryOf(memories, plain),
  ]);

  assert.equal(registeredWhenOtherWorkRan, true, "other work ran before the removal");
  assert.equal(index.has(rewritten), true, "the fact written again keeps its shared hash");
  assert.equal(index.hasFact(rewritten), true, "the fact written again keeps its fact-only hash");
  assert.equal(index.has(reusedByNote), true, "the other category keeps the shared hash");
  assert.equal(index.hasFact(reusedByNote), false, "the removed fact leaves the fact-only partition");
  assert.equal(index.has(plain), false, "a hash nobody registered again is removed");
  assert.equal(index.hasFact(plain), false);
  for (const fact of untouched) {
    assert.equal(index.has(fact), true, fact);
    assert.equal(index.hasFact(fact), true, fact);
  }
  await index.flushReconcileRetry();
});

class InvalidatingStorage extends StorageManager {
  /** What offline sync does after it replicated a memory file. */
  invalidateFactHashIndex(): void {
    this.markFactHashIndexNotAuthoritative();
  }
}

test("a rebuild that an invalidation overtook runs again before the index is trusted", async (t) => {
  const { dir } = await seededStorage(t);
  const storage = new InvalidatingStorage(dir);
  const coldReads = runAfterNextCorpusRead(t, storage, () => storage.invalidateFactHashIndex());
  endEverySliceAtOnce(t);

  const index = await storage.getSharedFactHashIndex();

  assert.equal(coldReads.mock.callCount(), 2, "the store was read again after the invalidation");
  assert.equal(await storage.isFactContentHashAuthoritative(), true);
  for (const fact of FACTS) assert.equal(index.hasFact(fact), true, fact);
});

test("a removal that a rebuild overtook removes nothing from its older list and scans again", async (t) => {
  const { dir, memories } = await seededStorage(t);
  const [rewritten, other] = FACTS;
  const removed = memoryOf(memories, rewritten);
  // Another process wrote a fact with the same text. Only the newer list has it.
  const newHolder: MemoryFile = { ...removed, frontmatter: { ...removed.frontmatter, id: "fact-written-by-another-process" } };
  const olderList = [memoryOf(memories, other)];
  const newerList = [memoryOf(memories, other), newHolder];
  const hashOf = (memory: MemoryFile): string[] => [ContentHashIndex.computeHash(memory.content)];
  const index = new ContentHashIndex(path.join(dir, "state-of-a-standalone-index"));
  for (const fact of [rewritten, other]) index.addFact(fact);

  let reads = 0;
  let waitsForRebuild = 0;
  endEverySliceAtOnce(t);
  const settled = await removeFactHashesNoActiveFactHolds({
    factHashIndex: index,
    readCorpus: async () => {
      reads += 1;
      if (reads > 1) return newerList;
      // A rebuild starts in the first pause of the scan and works from the newer list.
      setImmediate(() => {
        index.clear();
        const watch = index.watchDeltas();
        for (const memory of newerList) index.addFromCorpusScan(hashOf(memory)[0], true, watch);
        index.unwatchDeltas(watch);
      });
      return olderList;
    },
    rebuildEnded: async () => {
      waitsForRebuild += 1;
      return true;
    },
    removedIds: new Set([removed.frontmatter.id]),
    removedHashes: new Set(hashOf(removed)),
    registeredHashes: hashOf,
  });

  assert.equal(settled, true);
  assert.equal(reads, 2, "the store was read again after the rebuild");
  assert.equal(waitsForRebuild, 1);
  assert.equal(index.has(rewritten), true, "the hash of the new holder stays in the shared index");
  assert.equal(index.hasFact(rewritten), true, "the hash of the new holder stays in the fact-only partition");
  assert.equal(index.hasFact(other), true);
});

test("a removal that a rebuild overtakes on every scan removes from its last list and says so", async (t) => {
  const { dir, memories } = await seededStorage(t);
  const [rewritten, other] = FACTS;
  const removed = memoryOf(memories, rewritten);
  const hashOf = (memory: MemoryFile): string[] => [ContentHashIndex.computeHash(memory.content)];
  const index = new ContentHashIndex(path.join(dir, "state-of-a-standalone-index"));

  let reads = 0;
  endEverySliceAtOnce(t);
  const settled = await removeFactHashesNoActiveFactHolds({
    factHashIndex: index,
    readCorpus: async () => {
      reads += 1;
      // Every scan is overtaken by a rebuild whose list still has the removed fact.
      setImmediate(() => {
        index.clear();
        const watch = index.watchDeltas();
        for (const fact of [rewritten, other]) index.addFromCorpusScan(ContentHashIndex.computeHash(fact), true, watch);
        index.unwatchDeltas(watch);
      });
      return [memoryOf(memories, other)];
    },
    rebuildEnded: async () => true,
    removedIds: new Set([removed.frontmatter.id]),
    removedHashes: new Set(hashOf(removed)),
    registeredHashes: hashOf,
  });

  assert.equal(settled, false, "the caller is told to make the index rebuild");
  assert.equal(reads, 3);
  assert.equal(index.hasFact(rewritten), false);
  assert.equal(index.hasFact(other), true);
});

test("the corpus check for one fact hash pauses between memories", async (t) => {
  const { dir } = await seededStorage(t);

  // Another process holds the rebuild lock, so this reader answers from the corpus.
  const lockPath = path.join(dir, "state", "fact-hashes.txt.lock");
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);
  t.after(() => rm(lockPath, { force: true }));
  const reader = new StorageManager(dir);
  reader.factHashIndexLockOptions = { maxWaitMs: 40, pollMs: 10, retryMaxAttempts: 2, retryBaseMs: 10 };
  assert.equal(await reader.isFactContentHashAuthoritative(), false);

  let otherWorkRan = false;
  runAfterNextCorpusRead(t, reader, () => {
    otherWorkRan = true;
  });
  endEverySliceAtOnce(t);

  assert.equal(await reader.hasFactContentHash("this was never written"), false);
  assert.equal(otherWorkRan, true, "other work ran before the scan of the corpus ended");
  assert.equal(await reader.hasFactContentHash(FACTS[3]), true);
  assert.equal(await reader.hasFactContentHash(FACTS[FACTS.length - 1]), true);
});
