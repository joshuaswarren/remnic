import assert from "node:assert/strict";
import { test } from "node:test";

import {
  foldQueueWaitTiming,
  getRecallTimingStatus,
  getRecallTimings,
  isRecallTimingsOperator,
  recordRecallTiming,
  resolveRecallTimingsOperatorPrincipal,
} from "./recall-timings.js";
import { RETRIEVAL_TIERS, isRetrievalTier } from "./retrieval-tiers.js";

function config(principal?: string): never {
  // SAFETY: the tested functions read only agentAccessHttp.principal from config.
  return { agentAccessHttp: { principal } } as never;
}

test("the tier ladder is the six tiers in precedence order", () => {
  assert.deepEqual(RETRIEVAL_TIERS, [
    "exact-cache",
    "fuzzy-cache",
    "direct-answer",
    "hybrid",
    "rerank-graph",
    "agentic",
  ]);
});

test("isRetrievalTier accepts exactly the ladder strings and nothing else", () => {
  for (const tier of RETRIEVAL_TIERS) assert.equal(isRetrievalTier(tier), true);
  for (const bad of ["cache", "", "hybrid ", "Exact-cache", 42, null, undefined]) {
    assert.equal(isRetrievalTier(bad), false);
  }
});

test("queue wait folds finite non-negative waits; the rest keep the map empty", () => {
  assert.deepEqual(foldQueueWaitTiming(12), { queueWaitMs: "12ms" });
  assert.deepEqual(foldQueueWaitTiming(0), { queueWaitMs: "0ms" }); // code keeps a measured zero (the docstring claims 0 omits — divergence worth an upstream look)
  assert.deepEqual(foldQueueWaitTiming(undefined), {});
  assert.deepEqual(foldQueueWaitTiming(Number.NaN), {});
  assert.deepEqual(foldQueueWaitTiming(-1), {});
});

test("the sanitizer parses duration strings and drops unknown phases", () => {
  const cfg = config();
  recordRecallTiming(cfg, {
    timestamp: "t1",
    namespace: "ns",
    recallPlan: "hybrid",
    queryPolicy: "default",
    requestId: "req-7",
    total: "12ms",
    qmd: "3ms",
    mysteryMs: "9ms",
  });
  const got = getRecallTimings(cfg)[0];
  assert.deepEqual(got.timingsMs, { total: 12, qmd: 3 }); // mysteryMs is not on the allowlist
});

test("a phase that did not run is omitted; a measured zero stays", () => {
  const cfg = config();
  recordRecallTiming(cfg, { timestamp: "t", namespace: "n", qmd: "0ms" });
  const got = getRecallTimings(cfg)[0];
  assert.equal(got.timingsMs.qmd, 0); // ran, measured zero
  assert.equal("sharedCtx" in got.timingsMs, false); // did not run: omitted
});

test("dimension strings and the attempt contract drop non-strings, outcomes gate to the literals", () => {
  const cfg = config();
  recordRecallTiming(cfg, { timestamp: 7, namespace: "n", requestId: 42, outcome: "explode", httpTotalMs: -5 });
  const got = getRecallTimings(cfg)[0];
  assert.equal(got.timestamp, "");
  assert.equal(got.requestId, ""); // String(42) is "42" which !== 42, so it drops
  assert.equal(got.outcome, "ok"); // anything but error/aborted is ok
  assert.equal(got.httpTotalMs, 0); // negative floors to zero
  recordRecallTiming(cfg, { timestamp: "t", namespace: "n", requestId: "r-1", outcome: "aborted", httpTotalMs: "9ms" });
  assert.equal(getRecallTimings(cfg)[0].outcome, "aborted");
  assert.equal(getRecallTimings(cfg)[0].httpTotalMs, 9);
});

test("phase-2 fields ride the same boundary: real statuses kept, junk omitted", () => {
  const cfg = config();
  recordRecallTiming(cfg, {
    timestamp: "t",
    namespace: "n",
    phase2HarmonicMs: "4ms",
    phase2HarmonicStatus: "ok",
    phase2IntentSnapshotStatus: "skipped",
    phase2GraphSnapshotStatus: "whatever",
  });
  const got = getRecallTimings(cfg)[0];
  assert.equal(got.phase2HarmonicMs, 4);
  assert.equal(got.phase2HarmonicStatus, "ok");
  assert.equal("phase2IntentSnapshotStatus" in got, true); // "skipped" is an enum literal
  assert.equal("phase2GraphSnapshotStatus" in got, false); // "whatever" is not
});

test("history is newest-first, capped at fifty, and per-config", () => {
  const cfg = config();
  const other = config();
  for (let n = 0; n < 51; n++) recordRecallTiming(cfg, { timestamp: `t${n}`, namespace: "n" });
  recordRecallTiming(other, { timestamp: "other", namespace: "n" });
  const got = getRecallTimings(cfg);
  assert.equal(got.length, 50);
  assert.equal(got[0].timestamp, "t50"); // newest first
  assert.equal(got[49].timestamp, "t1"); // t0 was shifted out
  assert.equal(getRecallTimings(other)[0].timestamp, "other"); // histories do not mix
});

test("returned records are copies: mutating them cannot corrupt the history", () => {
  const cfg = config();
  recordRecallTiming(cfg, { timestamp: "t", namespace: "n", total: "5ms" });
  const first = getRecallTimings(cfg);
  // SAFETY: the write is the thing under test — a returned record must be a
  // mutable copy, so the cast reaches past the readonly index signature.
  (first[0].timingsMs as Record<string, number>).total = 999;
  assert.equal(getRecallTimings(cfg)[0].timingsMs.total, 5);
});

test("the operator principal prefers the config, then transport, then none", () => {
  assert.equal(resolveRecallTimingsOperatorPrincipal(config("cfg-p"), "transport-p"), "cfg-p");
  assert.equal(resolveRecallTimingsOperatorPrincipal(config("  "), "transport-p"), "transport-p");
  assert.equal(resolveRecallTimingsOperatorPrincipal(config(), "transport-p"), "transport-p");
  assert.equal(resolveRecallTimingsOperatorPrincipal(config(), "   "), undefined);
});

test("the timings operator needs both halves matching exactly", () => {
  assert.equal(isRecallTimingsOperator(config("op-1"), "op-1"), true);
  assert.equal(isRecallTimingsOperator(config("op-1"), "op-2"), false);
  assert.equal(isRecallTimingsOperator(config("op-1"), undefined), false);
  assert.equal(isRecallTimingsOperator(config(), "op-1"), false);
});

test("the status payload counts the kept records", () => {
  const cfg = config();
  recordRecallTiming(cfg, { timestamp: "t1", namespace: "n" });
  recordRecallTiming(cfg, { timestamp: "t2", namespace: "n" });
  const status = getRecallTimingStatus(cfg);
  assert.equal(status.count, 2);
  assert.equal(status.capacity, 50);
  assert.match(status.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
});
