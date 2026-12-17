import test from "node:test";
import assert from "node:assert/strict";

import {
  PREFERENCE_REFRESH_MS,
  readConsolidatedPreferences,
} from "./compounding-recall-sections.js";
import type { MemoryFile } from "../types.js";

function memory(content: string): MemoryFile {
  // SAFETY: consolidatePreferences reads only path, content and these frontmatter fields.
  return {
    path: `/synthetic/${content}.md`,
    content,
    frontmatter: {
      id: `memory-${content}`,
      category: "fact",
      confidence: 0.8,
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
    },
  } as MemoryFile;
}

interface FakeStore {
  dir: string;
  keyId: string;
  corpus: MemoryFile[];
  reads: number;
  gate: Promise<void> | null;
  statusVersion: number;
  hotCache: boolean;
  hotCacheKeyId(): string;
  isHotCacheEnabled(): boolean;
  getMemoryStatusVersion(): number;
  readAllMemories(): Promise<MemoryFile[]>;
}

function fakeStore(dir: string, corpus: MemoryFile[], keyId = ""): FakeStore {
  return {
    dir,
    keyId,
    corpus,
    reads: 0,
    gate: null,
    statusVersion: 0,
    hotCache: true,
    hotCacheKeyId() {
      return this.keyId;
    },
    isHotCacheEnabled() {
      return this.hotCache;
    },
    getMemoryStatusVersion() {
      return this.statusVersion;
    },
    async readAllMemories() {
      this.reads += 1;
      const corpusAtCall = this.corpus;
      if (this.gate) await this.gate;
      return corpusAtCall;
    },
  };
}

const statements = (prefs: Array<{ statement: string }>): string[] => prefs.map((p) => p.statement);

test("with the hot-memories cache turned off, every recall reads disk and nothing is cached", async () => {
  const store = fakeStore("/prefs-nocache", [memory("The user likes React for dashboards.")]);
  store.hotCache = false;
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  store.corpus = [];
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "each recall reads the corpus");

  store.hotCache = true;
  store.corpus = [memory("The user likes React for dashboards.")];
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  assert.equal(store.reads, 3, "nothing was retained while the cache was off");
});

test("preferences read the corpus once, then serve the result without another corpus read", async () => {
  const store = fakeStore("/prefs-once", [memory("The user likes React for dashboards.")]);
  const first = await readConsolidatedPreferences([store], {}, Date.now());
  const second = await readConsolidatedPreferences([store], {}, Date.now());
  assert.deepEqual(statements(second), statements(first));
  assert.equal(first.length, 1);
  assert.equal(store.reads, 1, "a fresh result must not re-read the corpus");
});

test("stale preferences return at once and one background rebuild picks up new corpus content", async () => {
  const store = fakeStore("/prefs-stale", [memory("The user likes React for dashboards.")]);
  const before = await readConsolidatedPreferences([store], {}, Date.now());
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  store.corpus = [memory("The user never uses Docker for deployments.")];
  const later = Date.now() + PREFERENCE_REFRESH_MS + 1;

  const stale = await readConsolidatedPreferences([store], {}, later);
  const staleAgain = await readConsolidatedPreferences([store], {}, later);
  assert.deepEqual(statements(stale), statements(before), "recall must not wait for the slow corpus read");
  assert.deepEqual(statements(staleAgain), statements(before));
  assert.equal(store.reads, 2, "concurrent stale reads start exactly one rebuild");

  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const refreshed = await readConsolidatedPreferences([store], {}, Date.now());
  assert.deepEqual(statements(refreshed), ["The user would not prefer Docker for deployments"]);
  assert.equal(store.reads, 2);
});

test("a failed background rebuild keeps the previous preferences and retries on the next stale read", async () => {
  const store = fakeStore("/prefs-fail", [memory("The user likes React for dashboards.")]);
  const before = await readConsolidatedPreferences([store], {}, Date.now());
  const later = Date.now() + PREFERENCE_REFRESH_MS + 1;
  store.readAllMemories = async function () {
    this.reads += 1;
    throw new Error("disk gone");
  };
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, later)), statements(before));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, later)), statements(before));
  assert.equal(store.reads, 3, "the second stale read retries the rebuild");
});

test("a deletion or status change rebuilds before answering, so a removed preference never comes back", async () => {
  const store = fakeStore("/prefs-status", [memory("The user likes React for dashboards.")]);
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  store.corpus = [];
  store.statusVersion += 1;
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2);
});

test("a deletion that lands during the rebuild read is reflected in the answer and the cache", async () => {
  const store = fakeStore("/prefs-midread", [memory("The user likes React for dashboards.")]);
  const read = store.readAllMemories.bind(store);
  store.readAllMemories = async () => {
    const corpusAtStart = await read();
    if (store.reads === 1) {
      store.corpus = [];
      store.statusVersion += 1;
    }
    return corpusAtStart;
  };
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "the rebuild reads again after the mid-read change");
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "the cached answer is keyed to the new version");
});

test("a different secure-store key identity never receives another key's preferences", async () => {
  const unlocked = fakeStore("/prefs-key", [memory("The user likes React for dashboards.")], "key-a");
  await readConsolidatedPreferences([unlocked], {}, Date.now());

  const locked = fakeStore("/prefs-key", [], "");
  const lockedPrefs = await readConsolidatedPreferences([locked], {}, Date.now());
  assert.deepEqual(lockedPrefs, []);
  assert.equal(locked.reads, 1, "the locked store reads its own corpus");
});

test("concurrent recalls on a cold cache share one corpus read", async () => {
  const store = fakeStore("/prefs-singleflight", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  const calls = Array.from({ length: 5 }, () => readConsolidatedPreferences([store], {}, Date.now()));
  await new Promise((resolve) => setImmediate(resolve)); // every caller is past the cache check
  assert.equal(store.reads, 1, "five waiting recalls must not each re-read the whole corpus");
  gate.resolve();
  const results = await Promise.all(calls);
  assert.equal(store.reads, 1);
  for (const result of results) assert.deepEqual(statements(result), statements(results[0]!));
  assert.equal(results[0]!.length, 1);
});

test("a failed shared corpus read rejects every waiter and the next recall starts a fresh read", async () => {
  const store = fakeStore("/prefs-singleflight-fail", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise.then(() => {
    throw new Error("disk read failed");
  });
  const waiters = [0, 1, 2].map(() =>
    readConsolidatedPreferences([store], {}, Date.now()).then(
      () => "resolved",
      (err: Error) => err.message,
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual(await Promise.all(waiters), ["disk read failed", "disk read failed", "disk read failed"]);
  assert.equal(store.reads, 1);
  store.gate = null;
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1, "the failure is not cached");
  assert.equal(store.reads, 2);
});

test("a recall that sees a newer memory-status version does not reuse an older in-flight read", async () => {
  const store = fakeStore("/prefs-singleflight-status", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  const older = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  store.statusVersion = 1; // a deletion landed: a build started under version 0 may not reflect it
  store.corpus = [];
  const newer = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(store.reads >= 2, "the newer-version recall starts its own read");
  gate.resolve();
  const [, fresh] = await Promise.all([older, newer]);
  assert.deepEqual(fresh, [], "the newer-version recall sees the deletion");
});

test("a slow older read that finishes after a newer one reuses the newer entry instead of re-reading", async () => {
  const store = fakeStore("/prefs-singleflight-late", [memory("The user likes React for dashboards.")]);
  const slow = Promise.withResolvers<void>();
  store.gate = slow.promise;
  const older = readConsolidatedPreferences([store], {}, Date.now()); // starts under status 0, blocked on `slow`
  await new Promise((resolve) => setImmediate(resolve));
  store.statusVersion = 1; // a deletion lands
  store.corpus = [];
  store.gate = null;
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), [], "the newer read sees the deletion");
  assert.equal(store.reads, 2);
  slow.resolve();
  assert.deepEqual(await older, [], "the older caller gets the answer the newer read already built");
  assert.equal(store.reads, 2, "the finishing older read must not run a third corpus read");
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "and the cache still holds the newer entry");
});
