#!/usr/bin/env node
/**
 * G19 gate: 50 consecutive fuzzy watercooler recalls must keep p99 at or under 1,000 ms.
 *
 * Reads the report `scripts/verify-watercooler-staging.ts` writes and recomputes
 * p99 from the raw samples, so a wrong summary field or a relaxed harness budget
 * cannot turn this gate green. A recall that failed or found nothing is not a
 * recorded sample, and a missing or malformed report fails the gate.
 *
 * Usage: node scripts/check-watercooler-latency.mjs <report.json>
 * Exit codes: 0 = within budget, 1 = gate failed or report unusable.
 */

import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** A p99 above this fails the gate. */
export const P99_LIMIT_MS = 1000;
/** A clean staging run stays at or under this; between it and the limit the gate passes with a warning. */
export const P99_TARGET_MS = 900;
export const MIN_SAMPLES = 50;

/** Nearest-rank p99. At 50 samples this is the slowest one. */
export function p99(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((sorted.length * 99) / 100) - 1];
}

function isRecorded(sample) {
  return (
    sample?.status === 200 &&
    sample.discoveries > 0 &&
    sample.unavailable === undefined &&
    Number.isFinite(sample.ms) &&
    sample.ms >= 0
  );
}

export function evaluateWatercoolerLatency(report) {
  const samples = report?.latencyMs?.samples;
  if (!Array.isArray(samples)) {
    return { ok: false, recorded: 0, p99Ms: null, failures: ["the report has no latencyMs.samples array"], warnings: [] };
  }
  const failures = [];
  const warnings = [];
  const recorded = samples.filter(isRecorded);
  if (recorded.length < MIN_SAMPLES) {
    failures.push(`${recorded.length} usable samples recorded of ${samples.length} taken; at least ${MIN_SAMPLES} are required`);
  }
  // Without a gap check, slow samples dropped from a longer run would go unnoticed.
  if (samples.some((sample, position) => sample?.index !== position + 1)) {
    failures.push("the samples are not consecutive: their indexes do not run 1, 2, 3, ...");
  }
  const p99Ms = recorded.length > 0 ? p99(recorded.map((sample) => sample.ms)) : null;
  if (p99Ms !== null && p99Ms > P99_LIMIT_MS) {
    failures.push(`p99 ${p99Ms.toFixed(3)} ms exceeds the ${P99_LIMIT_MS} ms limit`);
  } else if (p99Ms !== null && p99Ms > P99_TARGET_MS) {
    warnings.push(`p99 ${p99Ms.toFixed(3)} ms is above the ${P99_TARGET_MS} ms clean-run target`);
  }
  return { ok: failures.length === 0, recorded: recorded.length, p99Ms, failures, warnings };
}

function main() {
  const reportPath = process.argv[2];
  if (!reportPath) {
    console.error("usage: node scripts/check-watercooler-latency.mjs <report.json>");
    return 1;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    console.error(`::error::cannot read the watercooler latency report: ${error.message}`);
    return 1;
  }
  const result = evaluateWatercoolerLatency(report);
  for (const warning of result.warnings) console.log(`::warning::${warning}`);
  for (const failure of result.failures) console.error(`::error::${failure}`);
  const p99Text = result.p99Ms === null ? "n/a" : `${result.p99Ms.toFixed(1)} ms`;
  console.log(
    `watercooler latency gate: ${result.ok ? "PASS" : "FAIL"} - p99 ${p99Text} over ${result.recorded} samples (limit ${P99_LIMIT_MS} ms, minimum ${MIN_SAMPLES} samples)`
  );
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
