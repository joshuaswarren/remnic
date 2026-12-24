/**
 * Cold recall under concurrent reads, writes and extraction.
 *
 * Run from the repo root:
 *   node --conditions=remnic-source --import tsx scripts/bench/recall-concurrency-stress.ts \
 *     [--scale smoke|standard|deployment] [--samples N] [--interval-ms N] \
 *     [--mode interactive|full]... [--scenario NAME]... [--profile] [--json FILE]
 *
 * Prints one line per leg of `packages/remnic-core/src/testing/recall-stress-fixture.ts`,
 * then, for every leg with recalls over the 200 ms budget, what the main thread
 * was doing during them. `--profile` adds the functions it was running.
 *
 * Exits non-zero when a leg's p99 is over budget, or when any recall failed,
 * missed the memory it asked for, or answered from the wrong source. On Linux
 * the p99 that decides is the one with the main thread's wait for a core taken
 * out, so a busy host does not fail a leg on its own; the raw number is printed
 * next to it. A second process and the worker pool still feel a busy host, so
 * treat a close call on a loaded machine as a reason to run it again.
 */

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  type RecallStressOptions,
  runRecallStressFixture,
  STRESS_MODES,
  STRESS_SCENARIOS,
  type StressLegReport,
  type StressMode,
  type StressScenario,
} from "../../packages/remnic-core/src/testing/recall-stress-fixture.js";

const SCALES = {
  smoke: { corpusSize: 2_000, ruleCount: 40, samplesPerLeg: 16, recallIntervalMs: 250 },
  standard: { corpusSize: 20_000, ruleCount: 200, samplesPerLeg: 100, recallIntervalMs: 250 },
  deployment: { corpusSize: 150_000, ruleCount: 400, samplesPerLeg: 100, recallIntervalMs: 250 },
} satisfies Record<string, RecallStressOptions>;

const { values } = parseArgs({
  options: {
    scale: { type: "string", default: "standard" },
    samples: { type: "string" },
    "interval-ms": { type: "string" },
    mode: { type: "string", multiple: true },
    scenario: { type: "string", multiple: true },
    profile: { type: "boolean", default: false },
    json: { type: "string" },
  },
});

function oneOf<T extends string>(flag: string, allowed: readonly T[], given: string[] | undefined): readonly T[] {
  if (!given?.length) return allowed;
  for (const value of given) {
    if (!allowed.some((entry) => entry === value)) {
      throw new Error(`--${flag} ${value}: expected one of ${allowed.join(", ")}`);
    }
  }
  return allowed.filter((entry) => given.includes(entry));
}

function positiveInteger(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${flag} ${raw}: expected a positive integer`);
  return value;
}

const scaleName = values.scale ?? "standard";
if (!Object.hasOwn(SCALES, scaleName)) {
  throw new Error(`--scale ${scaleName}: expected one of ${Object.keys(SCALES).join(", ")}`);
}
// SAFETY: the name was checked against the table's own keys on the line above.
const scale = SCALES[scaleName as keyof typeof SCALES];
const modes: readonly StressMode[] = oneOf("mode", STRESS_MODES, values.mode);
const scenarios: readonly StressScenario[] = oneOf("scenario", STRESS_SCENARIOS, values.scenario);

const report = await runRecallStressFixture({
  ...scale,
  samplesPerLeg: positiveInteger("samples", values.samples, scale.samplesPerLeg),
  recallIntervalMs: positiveInteger("interval-ms", values["interval-ms"], scale.recallIntervalMs),
  modes,
  scenarios,
  cpuProfile: values.profile,
  onProgress: (line) => console.error(`  ${line}`),
});

console.log(
  `store ${report.corpusSize} memories, ${report.ruleCount} rules; projection journal_mode=${report.journalMode}; ` +
    `seed ${report.setupMs.seed}ms, projection ${report.setupMs.projection}ms`,
);
console.log(
  `host ${report.host.platform}, ${report.host.cpus} cpus, load ${report.host.loadAverage.join(" ")}; ` +
    `recalls every ${report.recallIntervalMs}ms; budget ${report.budgetMs}ms; ` +
    `first recall ${JSON.stringify(report.firstRecallMs)}ms`,
);
if (!report.threadAccounting) {
  console.log("per-thread accounting is not available on this platform: every number below is raw wall clock");
}

/** The p99 the verdict reads: host wait taken out where it can be measured. */
function decidingP99(leg: StressLegReport): number {
  return leg.hostAdjusted?.p99 ?? leg.response.p99;
}

const cell = (value: number | string, width: number) => String(value).padStart(width);
console.log(
  `\n${"".padEnd(5)} ${"leg".padEnd(30)} ${cell("n", 5)} ${cell("p50", 7)} ${cell("p95", 7)} ${cell("p99", 7)} ` +
    `${cell("max", 7)} ${cell("adj p99", 8)} ${cell("over", 5)} ${cell("adj", 4)} ${cell("stall", 7)} ${cell("wrong", 5)}  load`,
);

let failed = 0;
for (const leg of report.legs) {
  const verdict = leg.wrong > 0 ? "BAD" : decidingP99(leg) >= report.budgetMs ? "OVER" : "ok";
  if (verdict !== "ok") failed += 1;
  const longest = new Map(Object.entries(leg.actorLongestMs));
  const load = Object.entries(leg.actorCycles)
    .map(([actor, cycles]) => `${actor}×${cycles}(${longest.get(actor) ?? 0}ms)`)
    .join(" ") || "-";
  const reasons = new Map(Object.entries(leg.actorFailureReasons));
  const failures = Object.entries(leg.actorFailures)
    .map(([actor, count]) => `${actor} failed×${count} (${reasons.get(actor) ?? "no reason given"})`)
    .join(" ");
  console.log(
    `${verdict.padEnd(5)} ${leg.name.padEnd(30)} ${cell(leg.samples, 5)} ${cell(leg.response.p50, 7)} ` +
      `${cell(leg.response.p95, 7)} ${cell(leg.response.p99, 7)} ${cell(leg.response.max, 7)} ` +
      `${cell(leg.hostAdjusted?.p99 ?? "-", 8)} ${cell(leg.overBudget, 5)} ${cell(leg.overBudgetHostAdjusted ?? "-", 4)} ` +
      `${cell(leg.stalls.longestMs, 7)} ${cell(leg.wrong, 5)}  ${load}${failures ? ` ${failures}` : ""}`,
  );
}
console.log(
  "\ncolumns: response time in ms from the scheduled start; adj = with the main thread's wait for a core taken out; " +
    "over = recalls at or above the budget; stall = longest event-loop turn; wrong = recalls that failed, missed the asked memory or left the path; " +
    "load = completed cycles per actor and the longest one",
);

for (const leg of report.legs) {
  if (leg.overBudget === 0 && leg.wrong === 0) continue;
  console.log(`\n${leg.name}: ${leg.overBudget} of ${leg.samples} over budget ${JSON.stringify(leg.spikeCauses)}`);
  if (leg.wrong > 0) {
    console.log(`  failed ${leg.errors}, did not return the asked memory ${leg.unanswered}, off-path ${leg.offPath}`);
  }
  if (leg.mainThread) {
    console.log(
      `  leg ${leg.wallMs}ms: main thread on a core ${leg.mainThread.cpuMs}ms, waiting for one ${leg.mainThread.runQueueMs}ms; ` +
        `${leg.stalls.count} stalls totalling ${leg.stalls.totalMs}ms`,
    );
  }
  for (const spike of leg.spikes.slice(0, 4)) {
    console.log(
      `  ${cell(spike.responseMs, 7)}ms ${spike.cause.padEnd(15)} start+${spike.startDelayMs}ms cpu ${spike.cpuMs ?? "-"}ms ` +
        `waited ${spike.runQueueMs ?? "-"}ms stall ${spike.longestStallMs}ms ` +
        `during [${spike.overlapping.join(",") || "nothing"}] ${spike.slowestPhases.join(" ")}`,
    );
  }
  if (leg.profile) {
    console.log(`  main thread, ${leg.profile.sampledMs}ms sampled inside the over-budget recalls, by responsible function:`);
    for (const frame of leg.profile.byOwnFrame) console.log(`    ${cell(frame.ms, 8)}ms  ${frame.frame}`);
    console.log("  and by what was on top of the stack:");
    for (const frame of leg.profile.bySelfFrame) console.log(`    ${cell(frame.ms, 8)}ms  ${frame.frame}`);
  }
}

if (report.modelCalls > 0) {
  console.error(`\n${report.modelCalls} request(s) reached the model endpoint; the fixture is meant to need none`);
  failed += 1;
}
if (values.json) await writeFile(values.json, `${JSON.stringify(report, null, 2)}\n`);
if (failed > 0) {
  console.error(`\n${failed} leg(s) over the ${report.budgetMs}ms cold-recall budget or answering wrongly`);
  process.exit(1);
}
