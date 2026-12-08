import assert from "node:assert/strict";
import test from "node:test";

import {
  corpusDominantLanguage,
  detectLanguageHint,
  dominantCorpusLanguage,
  planCrossScript,
} from "./cross-lingual-recall.js";
import type { MemoryFile, MemoryFrontmatter } from "./types.js";

test("detectLanguageHint distinguishes Latin and Japanese", () => {
  assert.equal(detectLanguageHint("what did we decide about the deployment?"), "latn");
  assert.equal(detectLanguageHint("これはテストです"), "jpan");
  assert.equal(detectLanguageHint("デプロイは金曜に延期と決定"), "jpan");
});

test("legacy memories without a language hint do not vote", () => {
  assert.equal(corpusDominantLanguage([undefined, undefined, "jpan", "jpan", "latn"]), "jpan");
  assert.equal(corpusDominantLanguage([undefined, undefined]), undefined);
});

test("cross-script plan leans on vector and signals when embeddings are missing", () => {
  const withVector = planCrossScript({
    queryLanguage: "latn",
    corpusLanguage: "jpan",
    vectorTierAvailable: true,
  });
  assert.equal(withVector.crossScript, true);
  assert.equal(withVector.degradation, undefined);

  const withoutVector = planCrossScript({
    queryLanguage: "latn",
    corpusLanguage: "jpan",
    vectorTierAvailable: false,
  });
  assert.equal(withoutVector.crossScript, true);
  assert.equal(withoutVector.degradation?.code, "vector_tier_unavailable");
});

test("same-script query does not degrade", () => {
  const plan = planCrossScript({
    queryLanguage: "latn",
    corpusLanguage: "latn",
    vectorTierAvailable: false,
  });
  assert.equal(plan.crossScript, false);
  assert.equal(plan.degradation, undefined);
});

// ──────────────────────────────────────────────────────────────────────────
// dominantCorpusLanguage must never block recall on a full corpus read
// (issue context: jarvis-ml's 132,542-file store made the per-recall
// readAllMemories take 22-60 s). A stale cache entry answers immediately
// while ONE single-flight background refresh re-samples the corpus.
// ──────────────────────────────────────────────────────────────────────────

function makeMemoryWithLanguage(language: string | undefined): MemoryFile {
  const frontmatter: MemoryFrontmatter = {
    id: "test-mem",
    category: "fact",
    created: "2026-12-01T00:00:00.000Z",
    updated: "2026-12-01T00:00:00.000Z",
    source: "test",
    confidence: 0.9,
    confidenceTier: "explicit",
    tags: [],
  };
  if (language) frontmatter.language = language;
  return {
    path: "/synthetic/mem.md",
    frontmatter,
    content: "synthetic memory",
  };
}

/** One-shot gate: the promise resolves only when `resolve` is called. */
interface Gate<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

const flushMicrotasks = async () => {
  // Pure microtask ticks: the background refresh settles within a fixed
  // number of awaits, so draining the microtask queue is deterministic
  // (no wall-clock timers).
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function stubStorage(options: {
  dir: string;
  version: string;
  corpus: () => MemoryFile[];
}) {
  const storage = {
    dir: options.dir,
    version: options.version,
    readStarts: 0,
    // SAFETY: the gate is only ever this module's own Gate<MemoryFile[]>.
    readGate: null as null | Gate<MemoryFile[]>,
    readAllMemories(): Promise<MemoryFile[]> {
      this.readStarts += 1;
      if (this.readGate) return this.readGate.promise;
      return Promise.resolve(options.corpus());
    },
    getCorpusScanVersion(): string {
      return this.version;
    },
  };
  return storage;
}

const LATN_CORPUS = () => [
  makeMemoryWithLanguage("latn"),
  makeMemoryWithLanguage("latn"),
  makeMemoryWithLanguage(undefined),
];

test("stale version answers from cache while one background refresh runs", async () => {
  const storage = stubStorage({ dir: "/cl-test-stale", version: "v1", corpus: LATN_CORPUS });
  // Seed the cache at v1 (the seeding refresh runs in the background).
  await dominantCorpusLanguage(storage);
  await flushMicrotasks();
  assert.equal(await dominantCorpusLanguage(storage), "latn");

  storage.version = "v2";
  const gate: Gate<MemoryFile[]> = Promise.withResolvers();
  storage.readGate = gate;
  const readsBeforeStaleCalls = storage.readStarts;

  const staleCall = dominantCorpusLanguage(storage);
  const secondCall = dominantCorpusLanguage(storage);
  const gateReleased = gate.promise.then(() => "gate");
  const winner = await Promise.race([
    Promise.all([staleCall, secondCall]).then(() => "calls"),
    gateReleased,
  ]);
  assert.equal(winner, "calls", "stale calls must not wait on the corpus read");
  assert.equal(await staleCall, "latn", "stale cached language is served");
  assert.equal(await secondCall, "latn");
  assert.equal(
    storage.readStarts - readsBeforeStaleCalls,
    1,
    "two stale calls start exactly one refresh",
  );

  gate.resolve(LATN_CORPUS());
  await flushMicrotasks();
});

test("a failed background refresh clears the single-flight slot", async () => {
  const storage = stubStorage({ dir: "/cl-test-reject", version: "v1", corpus: LATN_CORPUS });
  await dominantCorpusLanguage(storage);
  await flushMicrotasks();
  assert.equal(await dominantCorpusLanguage(storage), "latn");

  storage.version = "v2";
  let reads = 0;
  storage.readAllMemories = () => {
    reads += 1;
    return Promise.reject(new Error("corpus read failed"));
  };

  // Stale answer is served even though the refresh will fail.
  assert.equal(await dominantCorpusLanguage(storage), "latn");
  await flushMicrotasks();

  // The rejected refresh must not wedge the slot: a later call refreshes again.
  assert.equal(await dominantCorpusLanguage(storage), "latn");
  await flushMicrotasks();
  assert.equal(reads, 2, "second stale call starts a fresh refresh after the failure");
});

test("first call with no cache entry returns undefined, next call sees the language", async () => {
  const storage = stubStorage({ dir: "/cl-test-cold", version: "v1", corpus: LATN_CORPUS });
  const gate: Gate<MemoryFile[]> = Promise.withResolvers();
  storage.readGate = gate;

  assert.equal(
    await dominantCorpusLanguage(storage),
    undefined,
    "cold cache skips the cross-script plan instead of blocking",
  );
  assert.equal(storage.readStarts, 1, "the background refresh started");

  gate.resolve(LATN_CORPUS());
  await flushMicrotasks();

  assert.equal(await dominantCorpusLanguage(storage), "latn");
  assert.equal(storage.readStarts, 1, "cache hit does not re-read the corpus");
});
