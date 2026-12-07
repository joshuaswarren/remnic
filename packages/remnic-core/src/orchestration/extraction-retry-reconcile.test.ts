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
