/**
 * recall-concurrency-stress.test.ts — gate for the recall concurrency stress
 * fixture: cold recall while the store is being written, extracted into and
 * rebuilt, by this process and by a second one.
 *
 * What is gated here holds on any host: recalls never throw, every actor really
 * ran while recalls were in flight, an idle store answers every cold recall
 * from the measured path and inside the 200 ms budget at the median, and no
 * recall reaches a model.
 *
 * What is not gated: the tail under load, and whether a recall under load still
 * finds its memory. Both depend on the host and on the projection's journal
 * mode, and a writer in a second process still makes some recalls miss (#3978
 * under a rollback journal, #3997 under WAL). The benchmark script,
 * `scripts/bench/recall-concurrency-stress.ts`, reports both per leg, with the
 * reason for each slow recall, and exits non-zero on either.
 *
 * One fixture run is shared by the tests below. It forks a second process and
 * the projection rebuild runner, so each test carries a long timeout.
 */

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setImmediate as nextLoopTurn } from "node:timers/promises";

import {
  RECALL_STRESS_BUDGET_MS,
  type RecallStressReport,
  runRecallStressFixture,
  STRESS_MODES,
  STRESS_SCENARIOS,
  type StressLegReport,
  type StressScenario,
} from "./testing/recall-stress-fixture.js";
import {
  type CapturedCpuProfile,
  LoopStallMonitor,
  percentile,
  ThreadSchedReader,
  topFramesInWindows,
} from "./testing/recall-stress-probes.js";

const RUN_TIMEOUT_MS = 600_000;
const SAMPLES_PER_LEG = 8;

let cached: Promise<RecallStressReport> | undefined;

/** One fixture run shared by every test in this file. */
function report(): Promise<RecallStressReport> {
  cached ??= runRecallStressFixture({ samplesPerLeg: SAMPLES_PER_LEG });
  return cached;
}

function formatLeg(leg: StressLegReport): string {
  return (
    `${leg.name}: n=${leg.samples} p50 ${leg.response.p50}ms p99 ${leg.response.p99}ms ` +
    `(host-adjusted p99 ${leg.hostAdjusted?.p99 ?? "n/a"}ms) over-budget ${leg.overBudget} ` +
    `unanswered ${leg.unanswered} off-path ${leg.offPath} load ${JSON.stringify(leg.actorCycles)}`
  );
}

function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Spin: the probes below must see a main thread that does not yield.
  }
}

test("percentile uses the nearest rank", () => {
  const values = [5, 1, 4, 2, 3];
  assert.equal(percentile(values, 0.5), 3);
  assert.equal(percentile(values, 0.99), 5);
  assert.equal(percentile(values, 1), 5);
  assert.equal(percentile([], 0.5), 0);
  assert.deepEqual(values, [5, 1, 4, 2, 3], "the input is not reordered");
});

test("profile samples are attributed only inside the given windows, to the product frame above them", () => {
  const profile: CapturedCpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2, 4] },
      {
        id: 2,
        callFrame: { functionName: "readStore", url: "file:///repo/packages/remnic-core/src/storage.ts", lineNumber: 9 },
        children: [3],
      },
      { id: 3, callFrame: { functionName: "readFileSync", url: "node:fs", lineNumber: 0 } },
      { id: 4, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
    ],
    // One sample per millisecond, at 1 ms .. 5 ms on the performance clock.
    samples: [3, 3, 4, 3, 2],
    timeDeltas: [1000, 1000, 1000, 1000, 1000],
    startTime: 1_000_000,
    clockOffsetMs: -1000,
  };
  const isProduct = (url: string) => url.includes("/remnic-core/src/");

  const single = topFramesInWindows(profile, [{ startMs: 1.5, endMs: 4.5 }], isProduct);
  assert.equal(single.sampledMs, 2, "the samples at 2 ms and 4 ms count; the idle one at 3 ms does not");
  assert.deepEqual(single.byOwnFrame, [{ frame: "readStore storage.ts:10", ms: 2 }]);
  assert.deepEqual(single.bySelfFrame, [{ frame: "readFileSync node:fs:1", ms: 2 }]);

  const overlapping = topFramesInWindows(
    profile,
    [{ startMs: 1.5, endMs: 3.5 }, { startMs: 2.5, endMs: 4.5 }],
    isProduct,
  );
  assert.equal(overlapping.sampledMs, 2, "a sample inside two overlapping windows is counted once");
  assert.equal(topFramesInWindows(profile, [], isProduct).sampledMs, 0);
});

test("a blocked event loop is recorded as a stall, with the thread's own accounting where the host has it", async () => {
  const sched = new ThreadSchedReader();
  const monitor = new LoopStallMonitor(sched, 25);
  try {
    assert.equal(sched.available, process.platform === "linux", "per-thread accounting is a Linux probe");
    // The monitor measures the real event loop, so this test blocks the real
    // thread; a fake clock would have nothing to observe.
    monitor.start();
    const blockedAtMs = performance.now();
    busyFor(120);
    const releasedAtMs = performance.now();
    // The monitor's own timer records the stall on the first turn it gets.
    for (let turn = 0; turn < 10_000 && monitor.stalls.length === 0; turn += 1) await nextLoopTurn();

    const stall = monitor.longestOverlapping(blockedAtMs, releasedAtMs);
    assert.ok(stall, "the 120 ms block was recorded");
    assert.ok(stall.endMs - stall.startMs >= 100, `the stall covers the block (${stall.endMs - stall.startMs} ms)`);
    if (sched.available) {
      assert.ok(stall.cpuMs !== null && stall.runQueueMs !== null);
      // The thread was spinning or waiting for a core the whole time; nothing else.
      assert.ok(stall.cpuMs > 0, "a spinning thread accrues CPU time");
      assert.ok(
        stall.cpuMs + stall.runQueueMs <= stall.endMs - stall.startMs + 5,
        "CPU plus run-queue wait cannot exceed the stall itself",
      );
    } else {
      assert.equal(sched.read(), null);
      assert.equal(stall.cpuMs, null);
    }
  } finally {
    monitor.stop();
    sched.close();
  }
});

test("a store too small to give every recall its own subject is refused", async () => {
  await assert.rejects(
    () => runRecallStressFixture({ corpusSize: 50 }),
    /cannot give each of up to \d+ recalls a subject of its own/,
  );
});

test("recalls never fail, and every leg ran its load while recalls were in flight", { timeout: RUN_TIMEOUT_MS }, async () => {
  const rep = await report();
  for (const leg of rep.legs) console.log(`[recall-stress] ${formatLeg(leg)}`);
  console.log(
    `[recall-stress] journal_mode=${rep.journalMode} thread accounting ${rep.threadAccounting} ` +
      `first recall ${JSON.stringify(rep.firstRecallMs)} host load ${rep.host.loadAverage.join(" ")} on ${rep.host.cpus} cpus`,
  );

  assert.deepEqual(
    rep.legs.map((leg) => leg.name),
    STRESS_MODES.flatMap((mode) => STRESS_SCENARIOS.map((scenario) => `${mode}/${scenario}`)),
  );
  for (const leg of rep.legs) {
    assert.ok(leg.samples >= SAMPLES_PER_LEG * leg.readers, `${leg.name} issued its planned recalls`);
    assert.equal(leg.errors, 0, `${leg.name}: a recall threw`);
    assert.deepEqual(
      leg.actorFailures,
      {},
      `${leg.name}: an actor cycle failed: ${JSON.stringify(leg.actorFailureReasons)}`,
    );
  }

  const expectedActors = {
    baseline: [],
    readers: [],
    writes: ["writes"],
    extraction: ["extraction"],
    projection_writer: ["projection_writer"],
    projection_rebuild: ["projection_rebuild"],
    foreign_writer: ["foreign_writer"],
    combined: ["extraction", "foreign_writer", "projection_rebuild", "projection_writer", "writes"],
  } satisfies Record<StressScenario, string[]>;
  for (const leg of rep.legs) {
    assert.deepEqual(
      Object.keys(leg.actorCycles).sort(),
      expectedActors[leg.scenario],
      `${leg.name}: each of its actors completed at least one cycle, and no other actor ran`,
    );
    if (expectedActors[leg.scenario].length > 0) {
      assert.ok(leg.recallsUnderLoad > 0, `${leg.name}: no recall overlapped the load it is meant to measure`);
    }
  }
  assert.equal(rep.modelCalls, 0, "the fixture must not reach a model");
});

test("an idle store answers every cold recall from the measured path, inside the budget at the median", { timeout: RUN_TIMEOUT_MS }, async () => {
  const rep = await report();
  for (const leg of rep.legs.filter((entry) => entry.scenario === "baseline" || entry.scenario === "readers")) {
    assert.equal(leg.unanswered, 0, `${leg.name}: a recall did not return the memory it asked for`);
    assert.equal(leg.offPath, 0, `${leg.name}: a recall answered from another source`);
  }
  for (const leg of rep.legs.filter((entry) => entry.scenario === "baseline")) {
    const median = leg.hostAdjusted?.p50 ?? leg.response.p50;
    assert.ok(
      median < RECALL_STRESS_BUDGET_MS,
      `${leg.name}: median cold recall ${median}ms is over the ${RECALL_STRESS_BUDGET_MS}ms budget with nothing else running`,
    );
  }
});

