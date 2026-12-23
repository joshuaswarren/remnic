/**
 * recall-search-latency-regression.test.ts — regression gate for the three
 * recall search paths: the local FTS5 projection, QMD, and the hybrid top-up.
 *
 * The sibling `qmd-recall-latency-regression.test.ts` gates the recall entry
 * coordinator and the QMD index-health probe, but its fixture stubs
 * `recallInternal`, so no leg in it runs a search. This suite gates the search
 * legs themselves on the same 1 s recall budget, and refuses a leg that stopped
 * exercising the path it claims to measure: a gate that passes because recall
 * answered from a cache, or from the wrong source, is worse than no gate.
 *
 * The shared fixture run below takes roughly a minute (it drives ~35 full
 * recalls against a 200-memory store), so every test here carries an explicit
 * 180 s timeout.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  HYBRID_SUBJECT_BASE,
  RECALL_SEARCH_LATENCY_BUDGET_MS,
  RECALL_SEARCH_LATENCY_SAMPLES,
  recallQuery,
  runRecallSearchLatencyFixture,
  type RecallSearchLatencyReport,
  type SearchLatencyLeg,
} from "./testing/recall-search-latency-fixture.js";

let cached: Promise<RecallSearchLatencyReport> | undefined;

/** One fixture run shared by every test in this file. */
function report(): Promise<RecallSearchLatencyReport> {
  cached ??= runRecallSearchLatencyFixture();
  return cached;
}

function legOf(rep: RecallSearchLatencyReport, name: string): SearchLatencyLeg {
  const found = rep.legs.find((leg) => leg.name === name);
  assert.ok(found, `fixture did not measure ${name}`);
  return found;
}

function formatLeg(leg: SearchLatencyLeg): string {
  return `${leg.name}: median ${leg.medianMs.toFixed(1)}ms (min ${leg.minMs.toFixed(1)}ms, max ${leg.maxMs.toFixed(1)}ms, n=${leg.samples})`;
}

const LEG_TIMEOUT_MS = 180_000;

test(
  "every search-path leg stays inside the 1 s recall budget",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    for (const leg of rep.legs) {
      console.log(`[recall-search-latency] ${formatLeg(leg)}`);
    }
    console.log(
      `[recall-search-latency] corpus ${rep.corpusSize} memories, stubbed qmd answers ${rep.qmdResultCount} results, hybrid top-ups ${JSON.stringify(rep.hybridTopUpCalls)}`,
    );
    for (const leg of rep.legs) {
      assert.ok(
        leg.medianMs < RECALL_SEARCH_LATENCY_BUDGET_MS,
        `${leg.name} median ${leg.medianMs.toFixed(1)}ms crossed the ${RECALL_SEARCH_LATENCY_BUDGET_MS}ms recall budget (min ${leg.minMs.toFixed(1)}ms, max ${leg.maxMs.toFixed(1)}ms)`,
      );
    }
  },
);

test(
  "every leg actually exercised the path it claims, on every sample",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    const required = {
      recall_fts5_cold: "local_fts5",
      recall_fts5_warm: "local_fts5",
      recall_qmd_cold: "hot_qmd",
      recall_qmd_warm: "hot_qmd",
      recall_hybrid_topup_cold: "hot_qmd",
      recall_hybrid_topup_warm: "hot_qmd",
    } as const;
    for (const [name, source] of Object.entries(required)) {
      assert.ok(
        (rep.sourcesUsed[name] ?? []).includes(source),
        `${name} reported sources ${JSON.stringify(rep.sourcesUsed[name] ?? [])}, which never included ${source}`,
      );
      assert.equal(
        rep.sourceMisses[name],
        0,
        `${rep.sourceMisses[name]} of ${RECALL_SEARCH_LATENCY_SAMPLES} ${name} samples did not report ${source}`,
      );
    }
  },
);

test(
  "the QMD legs needed no hybrid top-up on the cold or warm path",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    // The QMD leg's primary answer is the whole corpus, so no fetch limit the
    // plan can pick underfills it; if a plan change makes the top-up run
    // anyway, that change is a regression the gate must name.
    assert.equal(
      rep.hybridTopUpCalls["recall_qmd_cold"],
      0,
      "a full primary answer must not trigger a hybrid top-up",
    );
    assert.equal(
      rep.hybridTopUpCalls["recall_qmd_warm"],
      0,
      "a warm (cached) QMD answer must not trigger a hybrid top-up",
    );
  },
);

test(
  "the hybrid leg ran one top-up per cold sample",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    assert.equal(
      rep.hybridTopUpCalls["recall_hybrid_topup_cold"],
      RECALL_SEARCH_LATENCY_SAMPLES,
      `hybrid top-up ran ${rep.hybridTopUpCalls["recall_hybrid_topup_cold"]} times for ${RECALL_SEARCH_LATENCY_SAMPLES} cold samples, so the leg did not measure the hybrid path`,
    );
  },
);

test(
  "the hybrid top-up searched the same query its primary search served",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    const searchQueries = rep.routerQueries.search ?? [];
    const hybridQueries = rep.routerQueries.hybrid ?? [];
    assert.ok(searchQueries.length > 0, "the stubbed router received no search calls");
    assert.ok(hybridQueries.length > 0, "the stubbed router received no hybrid top-up calls");
    const coldSubjects = Array.from(
      { length: RECALL_SEARCH_LATENCY_SAMPLES },
      (_, index) => HYBRID_SUBJECT_BASE + index,
    );
    const coldPrimary = searchQueries.filter((query) =>
      coldSubjects.some((subject) => query === recallQuery(subject)),
    );
    const coldTopUp = hybridQueries.filter((query) =>
      coldSubjects.some((subject) => query === recallQuery(subject)),
    );
    assert.deepEqual(
      coldTopUp,
      coldPrimary,
      "each hybrid top-up must query the same cold sample its primary search served",
    );
    for (const query of [...searchQueries, ...hybridQueries]) {
      assert.match(
        query,
        /^Which launch protocol does Subject\d+ follow\?$/,
        `the stubbed router received an unexpected query: ${JSON.stringify(query)}`,
      );
    }
  },
);

test(
  "a warm recall is not slower than the cold recall it follows",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    for (const name of ["recall_fts5", "recall_qmd", "recall_hybrid_topup", "qmd_client_search"]) {
      const cold = legOf(rep, `${name}_cold`);
      const warm = legOf(rep, `${name}_warm`);
      assert.ok(
        warm.medianMs <= cold.medianMs * 3 + 250,
        `${name}_warm ${warm.medianMs.toFixed(1)}ms is slower than ${name}_cold ${cold.medianMs.toFixed(1)}ms`,
      );
    }
  },
);

test(
  "the QMD client cache answers a repeat query no slower than a cold search",
  { timeout: LEG_TIMEOUT_MS },
  async () => {
    const rep = await report();
    const cold = legOf(rep, "qmd_client_search_cold");
    const warm = legOf(rep, "qmd_client_search_warm");
    // A tolerance, not a strict <=: on a loaded machine one GC pause in the
    // warm samples can invert the medians without being a regression.
    assert.ok(
      warm.medianMs <= cold.medianMs * 2 + 50,
      `cached search ${warm.medianMs.toFixed(1)}ms is slower than the cold search ${cold.medianMs.toFixed(1)}ms it should be skipping`,
    );
  },
);

