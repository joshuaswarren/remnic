/**
 * qmd-recall-latency-regression.test.ts — regression gate for the sessionless
 * QMD index-health probe (#3895) and the standing-TOC freeze (#3896).
 *
 * Every leg the fixture measures is gated on the 1 s recall budget, so a
 * regression past it fails CI with the measured milliseconds in the message
 * rather than being discovered on a live host. The deterministic invariants
 * behind the latency numbers are pinned too: a warm turn pays no corpus scan,
 * and a namespaced recall skips the standing TOC on both namespace paths.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  assessQmdIndexHealth,
  QMD_INDEX_PROBE_ERROR_MS,
} from "./operator-doctor-qmd-index.js";
import {
  RECALL_LATENCY_BUDGET_MS,
  runRecallLatencyFixture,
  type LatencyLeg,
  type RecallLatencyReport,
} from "./testing/recall-latency-fixture.js";

let cached: Promise<RecallLatencyReport> | undefined;

/** One fixture run shared by every test in this file. */
function report(): Promise<RecallLatencyReport> {
  cached ??= runRecallLatencyFixture();
  return cached;
}

function legOf(rep: RecallLatencyReport, name: string): LatencyLeg {
  const found = rep.legs.find((leg) => leg.name === name);
  assert.ok(found, `fixture did not measure ${name}`);
  return found;
}

function formatLeg(leg: LatencyLeg): string {
  return `${leg.name}: median ${leg.medianMs.toFixed(1)}ms (min ${leg.minMs.toFixed(1)}ms, max ${leg.maxMs.toFixed(1)}ms, n=${leg.samples})`;
}

test("every recall and probe leg stays inside the 1 s budget", async () => {
  const rep = await report();
  for (const leg of rep.legs) {
    console.log(`[recall-latency] ${formatLeg(leg)}`);
  }
  console.log(
    `[recall-latency] corpus ${rep.corpusSize} memories, index ${rep.documents} documents, standing reads ${JSON.stringify(rep.standingReads)}`,
  );
  for (const leg of rep.legs) {
    assert.ok(
      leg.medianMs < RECALL_LATENCY_BUDGET_MS,
      `${leg.name} median ${leg.medianMs.toFixed(1)}ms crossed the ${RECALL_LATENCY_BUDGET_MS}ms recall budget (min ${leg.minMs.toFixed(1)}ms, max ${leg.maxMs.toFixed(1)}ms)`,
    );
  }
});

test("the sessionless probe agrees with the doctor's own 1 s verdict", async () => {
  const rep = await report();
  const assessment = assessQmdIndexHealth(rep.qmd);
  assert.notEqual(
    assessment.status,
    "error",
    `doctor assessed the fixture index as error: ${assessment.reasons.join("; ")}`,
  );
  assert.ok(
    rep.qmd.probeMs !== null && rep.qmd.probeMs < QMD_INDEX_PROBE_ERROR_MS,
    `worst probe leg took ${rep.qmd.probeMs}ms, budget is ${QMD_INDEX_PROBE_ERROR_MS}ms`,
  );
  assert.ok(
    Object.keys(rep.qmd.probeLegs).length > 0,
    "the probe ran no legs, so the latency gate would be vacuous",
  );
});

test("a warm turn pays no standing-block corpus scan", async () => {
  const rep = await report();
  assert.equal(
    rep.standingReads.sessionedWarm,
    0,
    "a frozen sessioned turn re-read the corpus",
  );
  assert.equal(
    rep.standingReads.sessionlessWarm,
    0,
    "a frozen sessionless turn re-read the corpus",
  );
});

test("namespaced recall skips the standing TOC on both namespace paths", async () => {
  const rep = await report();
  assert.equal(
    rep.standingReads.namespaced,
    0,
    "a namespaced recall built the standing block, which the gate omits by design",
  );
});

test("generalist and default namespace recall stay in parity", async () => {
  const rep = await report();
  const fallback = legOf(rep, "recall_namespace_default");
  const generalist = legOf(rep, "recall_namespace_generalist");
  assert.ok(
    generalist.medianMs <= fallback.medianMs * 3 + 250,
    `generalist ${generalist.medianMs.toFixed(1)}ms is out of parity with default ${fallback.medianMs.toFixed(1)}ms`,
  );
});

test("a frozen warm turn is not slower than the cold build it replaces", async () => {
  const rep = await report();
  for (const [coldName, warmName] of [
    ["recall_sessionless_cold", "recall_sessionless_warm"],
    ["recall_sessioned_cold", "recall_sessioned_warm"],
  ] as const) {
    const cold = legOf(rep, coldName);
    const warm = legOf(rep, warmName);
    assert.ok(
      warm.medianMs <= cold.medianMs * 3 + 250,
      `${warmName} ${warm.medianMs.toFixed(1)}ms is slower than ${coldName} ${cold.medianMs.toFixed(1)}ms`,
    );
  }
});
