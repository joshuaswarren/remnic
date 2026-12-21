/**
 * standing-block-freeze.test.ts — Workbook #238.
 *
 * The standing memory block is the UPPER part of the recall payload; the
 * per-turn dynamic recall appends strictly after it. These tests pin the
 * per-session/24h freeze that keeps the upper bytes identical across
 * turns so the warm KV prefix survives:
 *
 *  - prefix byte stability: two recall() turns in one session return a
 *    byte-identical standing prefix even after the corpus changes and the
 *    wall clock advances;
 *  - the freeze is per session (and per requesting connector): a second
 *    session freezes independently and sees the newer corpus;
 *  - a cache hit skips the per-turn readAllMemories corpus scan;
 *  - the 24h TTL expires the freeze and the next turn rebuilds;
 *  - empty renders never freeze, so the empty→content transition still
 *    surfaces the TOC on the next turn.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import type { RecallEntryDeps } from "./orchestration/recall-entry.js";
import { RecallEntryCoordinator } from "./orchestration/recall-entry.js";
import type { RecallResultFormatter } from "./orchestration/recall-result-formatter.js";
import type { ProfilingCollector } from "./profiling.js";
import {
  STANDING_BLOCK_FREEZE_MAX_ENTRIES,
  STANDING_BLOCK_FREEZE_TTL_MS,
  StandingBlockFreezeCache,
} from "./standing-memory-recall.js";
import type { StorageManager } from "./storage.js";
import type { MemoryFile, PluginConfig } from "./types.js";

const TAIL = "@@TAIL";

function memory(id: string, description: string, pinned = false): MemoryFile {
  return {
    path: `/mem/${id}.md`,
    content: `# ${id}\n\n${description}\n`,
    // SAFETY: every declared field is a real MemoryFrontmatter member except
    // `pinned`, which memoriesToStandingEntries reads through its own loose
    // StandingMemorySource frontmatter shape — the cast only admits that key.
    frontmatter: {
      id,
      category: "fact",
      origin: "user",
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-01T00:00:00.000Z",
      source: "test",
      confidence: 1,
      confidenceTier: "explicit",
      tags: [],
      // `pinned` is read by memoriesToStandingEntries through its loose
      // StandingMemorySource frontmatter shape, not MemoryFrontmatter.
      pinned,
    } as MemoryFile["frontmatter"],
  };
}

interface Harness {
  coordinator: RecallEntryCoordinator;
  reads: () => number;
  setCorpus: (memories: MemoryFile[]) => void;
  tails: string[];
}

function makeCoordinator(config: PluginConfig, initial: MemoryFile[]): Harness {
  let corpus = initial;
  let reads = 0;
  const tails: string[] = [];
  const deps = {
    appendRecallSection: () => true,
    config,
    enqueueDirectAnswerObservation: () => undefined,
    evalShadowWriteChain: Promise.resolve(),
    extractMemoryIdsFromResults: () => [],
    // SAFETY: recall() never touches the formatter; publishRecallResults is
    // the only consumer and this harness never calls it.
    recallResultFormatter: {} as RecallResultFormatter,
    initPromise: null,
    lastRecallFailureAtMs: 0,
    lastRecallFailureLogAtMs: 0,
    logRecallFailure: () => undefined,
    // SAFETY: the profiler is only read on the recall-failure path
    // (endTrace); this harness's recallInternal never rejects.
    profiler: Object.assign({} as ProfilingCollector, { endTrace: () => undefined }),
    recallInternal: async () => {
      const n = tails.length + 1;
      tails.push(String(n));
      return `${TAIL}${n}@@`;
    },
    // SAFETY: the standing-block path only calls isSecureStoreUnlocked and
    // readAllMemories on storage; every other StorageManager member is
    // unreachable from recall() in this harness.
    storage: Object.assign({} as StorageManager, {
      isSecureStoreUnlocked: () => true,
      readAllMemories: async () => {
        reads += 1;
        return corpus;
      },
    }),
    suppressedRecallFailures: 0,
    trackRecallBackgroundWrite: () => undefined,
  } satisfies RecallEntryDeps;
  return {
    coordinator: new RecallEntryCoordinator(deps),
    reads: () => reads,
    setCorpus: (next) => {
      corpus = next;
    },
    tails,
  };
}

/** Bytes before the volatile tail marker — the standing prefix. */
function standingPrefixOf(result: string): string {
  const at = result.indexOf(TAIL);
  assert.notEqual(at, -1, `expected volatile tail marker in: ${result}`);
  return result.slice(0, at);
}

test("freeze cache: hit within TTL, miss after, per-key isolation", () => {
  let now = 1_000_000;
  const cache = new StandingBlockFreezeCache(1_000, () => now);
  cache.set("sess-a", "block-a");
  assert.equal(cache.get("sess-a"), "block-a");
  assert.equal(cache.get("sess-b"), null);
  now += 999;
  assert.equal(cache.get("sess-a"), "block-a", "still inside the TTL");
  now += 1;
  assert.equal(cache.get("sess-a"), null, "expired at the TTL boundary");
  assert.equal(cache.get("sess-a"), null, "expiry is dropped, not sticky");
});

test("freeze cache: empty text never freezes and clears a slot", () => {
  const cache = new StandingBlockFreezeCache();
  cache.set("sess-a", "block-a");
  cache.set("sess-a", "");
  assert.equal(cache.get("sess-a"), null);
  cache.set("sess-b", "");
  assert.equal(cache.get("sess-b"), null);
});

test("freeze cache: keyFor separates sessions and connectors", () => {
  assert.notEqual(
    StandingBlockFreezeCache.keyFor("sess", undefined),
    StandingBlockFreezeCache.keyFor("sess", "github")
  );
  assert.notEqual(
    StandingBlockFreezeCache.keyFor("sess-a", undefined),
    StandingBlockFreezeCache.keyFor("sess-b", undefined)
  );
  assert.equal(
    StandingBlockFreezeCache.keyFor(undefined, undefined),
    StandingBlockFreezeCache.keyFor(undefined, "  "),
    "sessionless calls share one implicit slot"
  );
});

test("freeze cache: bounded to STANDING_BLOCK_FREEZE_MAX_ENTRIES", () => {
  const cache = new StandingBlockFreezeCache();
  for (let i = 0; i < STANDING_BLOCK_FREEZE_MAX_ENTRIES + 10; i += 1) {
    cache.set(`sess-${i}`, `block-${i}`);
  }
  assert.equal(cache.get("sess-0"), null, "oldest entries evict first");
  assert.equal(
    cache.get(`sess-${STANDING_BLOCK_FREEZE_MAX_ENTRIES + 9}`),
    `block-${STANDING_BLOCK_FREEZE_MAX_ENTRIES + 9}`
  );
});

test("freeze cache: default TTL is 24h", () => {
  assert.equal(STANDING_BLOCK_FREEZE_TTL_MS, 24 * 60 * 60 * 1000);
});

test("recall prefix bytes are stable across turns within a session", async () => {
  const config = parseConfig({ recallStandingBlock: true });
  const h = makeCoordinator(config, [
    memory("pinned-1", "The deploy runbook lives in the ops vault.", true),
    memory("fresh-1", "Current sprint goal is the memory freeze work."),
  ]);

  const turn1 = await h.coordinator.recall("what is the sprint goal?", "sess-a");
  const turn2 = await h.coordinator.recall("and the deploy runbook?", "sess-a");

  assert.ok(turn1.includes("## Standing Memory (Remnic)"), "standing block present");
  assert.equal(standingPrefixOf(turn1), standingPrefixOf(turn2), "upper prefix bytes identical across turns");
  assert.notEqual(turn1, turn2, "volatile tail still differs per turn");
  assert.equal(h.reads(), 1, "frozen turn skips the per-turn corpus scan");
});

test("frozen prefix survives mid-session corpus writes and clock drift", async () => {
  const config = parseConfig({ recallStandingBlock: true });
  const h = makeCoordinator(config, [memory("pinned-1", "The deploy runbook lives in the ops vault.", true)]);

  const turn1 = await h.coordinator.recall("first", "sess-a");
  const prefix1 = standingPrefixOf(turn1);

  // A memory write lands mid-session; without the freeze this changes the
  // fresh-band classification and the rendered lines on the very next turn.
  h.setCorpus([
    memory("pinned-1", "The deploy runbook lives in the ops vault.", true),
    memory("new-1", "A brand new memory written mid-session."),
  ]);
  const turn2 = await h.coordinator.recall("second", "sess-a");

  assert.equal(standingPrefixOf(turn2), prefix1, "mid-session corpus write cannot bust the frozen prefix");
  assert.equal(h.reads(), 1);
});

test("freeze is per session: a second session builds its own block", async () => {
  const config = parseConfig({ recallStandingBlock: true });
  const h = makeCoordinator(config, [memory("pinned-1", "The deploy runbook lives in the ops vault.", true)]);

  const a1 = await h.coordinator.recall("first", "sess-a");
  h.setCorpus([
    memory("pinned-1", "The deploy runbook lives in the ops vault.", true),
    memory("new-1", "A memory only session B should orient with."),
  ]);
  const b1 = await h.coordinator.recall("first for B", "sess-b");

  assert.equal(h.reads(), 2, "session B pays its own one-time build");
  assert.notEqual(standingPrefixOf(a1), standingPrefixOf(b1), "session B sees the newer corpus while A stays frozen");
  assert.ok(standingPrefixOf(b1).includes("session B should orient"));
});

test("sessionless recalls share one implicit freeze slot", async () => {
  const config = parseConfig({ recallStandingBlock: true });
  const h = makeCoordinator(config, [memory("pinned-1", "The deploy runbook lives in the ops vault.", true)]);

  await h.coordinator.recall("one", undefined);
  await h.coordinator.recall("two", undefined);
  assert.equal(h.reads(), 1, "sessionless calls share the freeze slot");
});

test("empty corpus never freezes: the TOC appears once memories exist", async () => {
  const config = parseConfig({ recallStandingBlock: true });
  const h = makeCoordinator(config, []);

  const empty1 = await h.coordinator.recall("first", "sess-a");
  assert.ok(!empty1.includes("## Standing Memory"), "no block on an empty corpus");

  h.setCorpus([memory("pinned-1", "The deploy runbook lives in the ops vault.", true)]);
  const filled = await h.coordinator.recall("second", "sess-a");
  assert.ok(filled.includes("## Standing Memory (Remnic)"), "TOC surfaces on the next turn");
  assert.equal(h.reads(), 2, "empty renders re-scan until content exists");
});
