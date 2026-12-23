/**
 * Recall search-path latency benchmark (local FTS5, QMD, hybrid top-up).
 *
 * Run from the repo root:
 *   node --conditions=remnic-source --import tsx scripts/bench/recall-search-latency.ts
 *
 * Prints every leg `packages/remnic-core/src/recall-search-latency-regression.test.ts`
 * gates on, and exits non-zero when a leg crosses the 1 s recall budget so a
 * regression is visible without running the suite. QMD's own latency is
 * external: the fixture stubs the transport, so these numbers are the part of
 * the budget Remnic owns.
 */

import {
  RECALL_SEARCH_LATENCY_BUDGET_MS,
  runRecallSearchLatencyFixture,
} from "../../packages/remnic-core/src/testing/recall-search-latency-fixture.js";

const report = await runRecallSearchLatencyFixture();

console.log(
  `corpus ${report.corpusSize} memories, stubbed qmd answers ${report.qmdResultCount} results`,
);
console.log(`budget ${RECALL_SEARCH_LATENCY_BUDGET_MS}ms per leg`);

let breached = 0;
for (const leg of report.legs) {
  const over = leg.medianMs >= RECALL_SEARCH_LATENCY_BUDGET_MS;
  if (over) breached += 1;
  console.log(
    `${(over ? "OVER" : "ok").padEnd(5)} ${leg.name.padEnd(28)} median ${leg.medianMs.toFixed(1).padStart(8)}ms  ` +
      `min ${leg.minMs.toFixed(1).padStart(8)}ms  max ${leg.maxMs.toFixed(1).padStart(8)}ms  ` +
      `sources ${JSON.stringify(report.sourcesUsed[leg.name] ?? [])}`,
  );
}
console.log(`hybrid top-up calls ${JSON.stringify(report.hybridTopUpCalls)}`);
console.log(`source misses per leg ${JSON.stringify(report.sourceMisses)}`);
console.log(`source retries per sample ${JSON.stringify(report.sourceRetries)}`);

if (breached > 0) {
  console.error(`${breached} leg(s) crossed the ${RECALL_SEARCH_LATENCY_BUDGET_MS}ms recall budget`);
  process.exit(1);
}
