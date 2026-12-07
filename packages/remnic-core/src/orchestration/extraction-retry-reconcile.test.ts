/**
 * Tests for the cross-coordinator retry-state reconciliation: the merge that
 * keeps a persisted dead letter terminal, and the attempt count that continues
 * from the stronger of the mirror's and the persisted count.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { MetaState } from "../types.js";
import {
  nextExtractionRetryState,
  persistRetryStateToMeta,
  type ExtractionRetryBounds,
  type ExtractionRetryStateEntry,
} from "./extraction-run-helpers.js";

type RetryMirror = Map<string, Map<string, ExtractionRetryStateEntry>>;

const PARSE_REJECTED = "local_llm_parse_rejected" as const;
const TRANSIENT = "provider_retryable" as const;

const BOUNDS: ExtractionRetryBounds = {
  extractionParseEmptyMaxAttempts: 3,
  extractionProviderPermanentMaxAttempts: 3,
  extractionRetryScheduleMs: [1000],
  extractionRetryMaxBackoffMs: 9_000_000,
  extractionRetryJitterRatio: 0,
};

const PERSISTED_DEAD_LETTER = {
  fingerprint: "F",
  attempts: 3,
  nextEligibleAt: new Date(0).toISOString(),
  firstFailedAt: new Date(1).toISOString(),
  lastFailureClass: PARSE_REJECTED,
} as const;

const PERSISTED_COUNT_4 = { ...PERSISTED_DEAD_LETTER, attempts: 4 } as const;
const PERSISTED_COUNT_2 = { ...PERSISTED_DEAD_LETTER, attempts: 2 } as const;

test("a persisted dead letter keeps its terminal class when the mirror count ties", () => {
  // The mirror holds F at three transient attempts; the persisted state holds F
  // at three parse rejections, which is dead-lettered at a budget of three.
  const mirror: RetryMirror = new Map([
    [
      "default",
      new Map<string, ExtractionRetryStateEntry>([
        ["F", { attempts: 3, nextEligibleAtMs: 0, firstFailedAtMs: 1, lastFailureClass: TRANSIENT }],
      ]),
    ],
  ]);
  const meta: MetaState = {
    extractionCount: 0,
    lastExtractionAt: null,
    lastConsolidationAt: null,
    totalMemories: 0,
    totalEntities: 0,
    extractionRetryState: [PERSISTED_DEAD_LETTER],
  };

  persistRetryStateToMeta(mirror, "default", meta, 3);

  const merged = meta.extractionRetryState ?? [];
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.lastFailureClass, PARSE_REJECTED, "the dead letter's class survives the tie");
  assert.ok((merged[0]?.attempts ?? 0) >= 3, "the dead letter's count survives the tie");
  assert.equal(
    mirror.get("default")?.get("F")?.lastFailureClass,
    PARSE_REJECTED,
    "the mirror carries the terminal class too, so the in-memory dead-letter check sees it",
  );
});

test("a persisted dead letter keeps its terminal class when the mirror count is higher", () => {
  const mirror: RetryMirror = new Map([
    [
      "default",
      new Map<string, ExtractionRetryStateEntry>([
        ["F", { attempts: 5, nextEligibleAtMs: 0, firstFailedAtMs: 1, lastFailureClass: TRANSIENT }],
      ]),
    ],
  ]);
  const meta: MetaState = {
    extractionCount: 0,
    lastExtractionAt: null,
    lastConsolidationAt: null,
    totalMemories: 0,
    totalEntities: 0,
    extractionRetryState: [PERSISTED_DEAD_LETTER],
  };

  persistRetryStateToMeta(mirror, "default", meta, 3);

  const merged = meta.extractionRetryState ?? [];
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.lastFailureClass, PARSE_REJECTED, "the dead letter's class is not downgraded");
  assert.equal(
    mirror.get("default")?.get("F")?.lastFailureClass,
    PARSE_REJECTED,
    "the mirror carries the terminal class too",
  );
});

test("a persisted dead letter wins even when the mirror count is much higher", () => {
  // The mirror's count is higher, but its class is transient: a dead letter is
  // terminal, so the persisted terminal class must win.
  const mirror: RetryMirror = new Map([
    [
      "default",
      new Map<string, ExtractionRetryStateEntry>([
        ["F", { attempts: 9, nextEligibleAtMs: 0, firstFailedAtMs: 1, lastFailureClass: TRANSIENT }],
      ]),
    ],
  ]);
  const meta: MetaState = {
    extractionCount: 0,
    lastExtractionAt: null,
    lastConsolidationAt: null,
    totalMemories: 0,
    totalEntities: 0,
    extractionRetryState: [PERSISTED_DEAD_LETTER],
  };

  persistRetryStateToMeta(mirror, "default", meta, 3);

  assert.equal(meta.extractionRetryState?.[0]?.lastFailureClass, PARSE_REJECTED);
});

test("the recorded count continues from the persisted count when the mirror is stale", () => {
  // The mirror holds F at one attempt; another coordinator persisted four. The
  // next failure here is the fifth, not the second.
  const next = nextExtractionRetryState(
    { attempts: 1, nextEligibleAtMs: 0, firstFailedAtMs: 1, lastFailureClass: PARSE_REJECTED },
    PARSE_REJECTED,
    1_000,
    PERSISTED_COUNT_4,
    BOUNDS,
  );

  assert.equal(next.attempts, 5, "the count continues from the stronger persisted count");
});

test("the recorded count starts from the persisted count when the mirror never saw the fingerprint", () => {
  // The coordinator hydrated before this fingerprint existed, so its mirror has
  // no entry: the persisted count is the only record of the attempts made
  // elsewhere, and the failure recorded here counts on top of it.
  const next = nextExtractionRetryState(undefined, PARSE_REJECTED, 1_000, PERSISTED_COUNT_2, BOUNDS);

  assert.equal(next.attempts, 3, "the persisted count seeds the recorded count");
});

test("the recorded count never drops below the mirror's own count", () => {
  const next = nextExtractionRetryState(
    { attempts: 5, nextEligibleAtMs: 0, firstFailedAtMs: 1, lastFailureClass: PARSE_REJECTED },
    PARSE_REJECTED,
    1_000,
    PERSISTED_COUNT_2,
    BOUNDS,
  );

  assert.equal(next.attempts, 6, "the stronger count is kept");
});

test("the recorded count is one when nothing else recorded the fingerprint", () => {
  const next = nextExtractionRetryState(undefined, PARSE_REJECTED, 1_000, undefined, BOUNDS);

  assert.equal(next.attempts, 1, "the first failure counts as one attempt");
});

test("a failure recorded now survives the cap when the mirror is full", () => {
  // The mirror holds the maximum number of entries and the persisted state has
  // an OLDER entry for the fingerprint this call records. Capping orders by
  // firstFailedAt, so an entry stamped with that older time would be the first
  // eviction candidate and the failure just recorded would vanish from both
  // stores.
  const full: ExtractionRetryStateEntry[] = [];
  for (let i = 0; i < 500; i += 1) {
    full.push({
      attempts: 1,
      nextEligibleAtMs: 0,
      firstFailedAtMs: 2_000 + i,
      lastFailureClass: TRANSIENT,
    });
  }
  const mirror: RetryMirror = new Map([["default", new Map<string, ExtractionRetryStateEntry>(
    full.map((entry, i) => [`F${i}`, entry]),
  )]]);
  const persisted = {
    fingerprint: "F",
    attempts: 4,
    nextEligibleAt: new Date(1_000).toISOString(),
    firstFailedAt: new Date(1_000).toISOString(),
    lastFailureClass: TRANSIENT,
  };
  const meta: MetaState = {
    extractionCount: 0,
    lastExtractionAt: null,
    lastConsolidationAt: null,
    totalMemories: 0,
    totalEntities: 0,
    extractionRetryState: [persisted],
  };

  // The coordinator's mirror never saw this fingerprint: it records the failure
  // now, continuing the persisted count. The failure is transient, so the
  // dead-letter pin does not cover it - only the pin on the fingerprint
  // recorded in this call keeps it alive through the cap.
  const recorded = nextExtractionRetryState(mirror.get("default")?.get("F"), TRANSIENT, 9_000, persisted, BOUNDS);
  mirror.get("default")?.set("F", recorded);

  persistRetryStateToMeta(mirror, "default", meta, 3, "F");

  const kept = meta.extractionRetryState?.find((e) => e.fingerprint === "F");
  assert.ok(kept, "the failure recorded in this call survives the cap");
  assert.equal(kept?.attempts, 5, "the recorded count still continues from the persisted count");
  assert.ok(
    mirror.get("default")?.has("F"),
    "the failure recorded in this call survives the mirror pruning",
  );
});

test("dead letters keep their slots ahead of the failure recorded in the call", () => {
  // The namespace is already full of dead letters. The entry recorded in this
  // call must not push a dead letter out: losing a dead letter restarts the
  // bounded retry it exists to stop.
  const deadEntries = new Map<string, ExtractionRetryStateEntry>();
  for (let i = 0; i < 500; i += 1) {
    deadEntries.set(`D${i}`, {
      attempts: 3,
      nextEligibleAtMs: 0,
      firstFailedAtMs: 1_000 + i,
      lastFailureClass: PARSE_REJECTED,
    });
  }
  const mirror: RetryMirror = new Map([["default", deadEntries]]);
  const meta: MetaState = {
    extractionCount: 0,
    lastExtractionAt: null,
    lastConsolidationAt: null,
    totalMemories: 0,
    totalEntities: 0,
    extractionRetryState: [],
  };

  const recorded = nextExtractionRetryState(undefined, TRANSIENT, 9_000, undefined, BOUNDS);
  mirror.get("default")?.set("F", recorded);

  persistRetryStateToMeta(mirror, "default", meta, 3, "F");

  const deadKept = meta.extractionRetryState?.filter((e) => e.lastFailureClass === PARSE_REJECTED) ?? [];
  assert.equal(deadKept.length, 500, "every dead letter keeps its slot");
});
