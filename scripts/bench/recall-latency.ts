/**
 * Recall-latency benchmark fixture (QMD index-health probe #3895 and the
 * standing-TOC freeze #3896).
 *
 * Run from the repo root:
 *   node --conditions=remnic-source --import tsx scripts/bench/recall-latency.ts
 *
 * Prints every leg `packages/remnic-core/src/qmd-recall-latency-regression.test.ts`
 * gates on, and exits non-zero when a leg crosses the 1 s recall budget so a
 * regression is visible without running the suite.
 */

import {
  RECALL_LATENCY_BUDGET_MS,
  runRecallLatencyFixture,
} from "../../packages/remnic-core/src/testing/recall-latency-fixture.js";

const report = await runRecallLatencyFixture();

console.log(
  `corpus ${report.corpusSize} memories, qmd index ${report.documents} documents, ` +
    `standing reads ${JSON.stringify(report.standingReads)}`,
);
console.log(`budget ${RECALL_LATENCY_BUDGET_MS}ms per leg (median of ${report.legs[0]?.samples ?? 0} samples)`);

let breached = 0;
for (const leg of report.legs) {
  const flag = leg.medianMs >= RECALL_LATENCY_BUDGET_MS ? "OVER" : "ok";
  if (flag === "OVER") breached += 1;
  console.log(
    `${flag.padEnd(5)} ${leg.name.padEnd(32)} median ${leg.medianMs.toFixed(1).padStart(8)}ms  ` +
      `min ${leg.minMs.toFixed(1).padStart(8)}ms  max ${leg.maxMs.toFixed(1).padStart(8)}ms`,
  );
}

if (breached > 0) {
  console.error(`${breached} leg(s) crossed the ${RECALL_LATENCY_BUDGET_MS}ms recall budget`);
  process.exit(1);
}
