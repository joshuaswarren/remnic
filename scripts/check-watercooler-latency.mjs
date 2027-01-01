#!/usr/bin/env node
/**
 * G19 staging gate: the live agent watercooler smoke must surface verified
 * adjacent-repo records within 1,000 ms, and at least 100 consecutive fuzzy
 * watercooler recalls must keep nearest-rank p95 below 1,000 ms.
 *
 * Reads the report `scripts/verify-watercooler-staging.ts` writes and checks
 * the raw agent-query result, verified discoveries, scoped recall, and raw
 * latency samples independently so a wrong summary field or a relaxed harness
 * budget cannot turn this gate green.
 *
 * Usage: node scripts/check-watercooler-latency.mjs <report.json>
 * Exit codes: 0 = smoke and latency within budget, 1 = gate failed or report unusable.
 */

import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** A p95 latency at or above this fails the gate. */
export const P95_LIMIT_MS = 1000;
/** A clean staging run stays at or under this; between it and the limit the gate passes with a warning. */
export const P95_TARGET_MS = 900;
export const MIN_SAMPLES = 100;

function isPlainObject(value) {
  return value !== null && value !== undefined && value.constructor === Object;
}

function isNonEmptyText(value) {
  return value !== null && value !== undefined && value.constructor === String && value.trim().length > 0;
}

/** Nearest-rank p95. At 100 samples this is the 95th-ordered sample. */
export function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil((sorted.length * 95) / 100) - 1];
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
    return {
      ok: false,
      recorded: 0,
      p95Ms: null,
      failures: ["the report has no latencyMs.samples array"],
      warnings: [],
    };
  }
  const failures = [];
  const warnings = [];
  const recorded = samples.filter(isRecorded);
  if (recorded.length < MIN_SAMPLES) {
    failures.push(
      `${recorded.length} usable samples recorded of ${samples.length} taken; at least ${MIN_SAMPLES} are required`
    );
  }
  // Without this check, a failed sample in a longer run would be masked by the extra samples.
  if (recorded.length !== samples.length) {
    failures.push(
      `${samples.length - recorded.length} of ${samples.length} samples did not answer HTTP 200 with a discovery; every sample must be usable`
    );
  }
  // Without a gap check, slow samples dropped from a longer run would go unnoticed.
  if (samples.some((sample, position) => sample?.index !== position + 1)) {
    failures.push("the samples are not consecutive: their indexes do not run 1, 2, 3, ...");
  }
  const p95Ms = recorded.length > 0 ? p95(recorded.map((sample) => sample.ms)) : null;
  if (p95Ms !== null && p95Ms >= P95_LIMIT_MS) {
    failures.push(`p95 ${p95Ms.toFixed(3)} ms is not below the ${P95_LIMIT_MS} ms limit`);
  } else if (p95Ms !== null && p95Ms > P95_TARGET_MS) {
    warnings.push(`p95 ${p95Ms.toFixed(3)} ms is above the ${P95_TARGET_MS} ms clean-run target`);
  }
  return { ok: failures.length === 0, recorded: recorded.length, p95Ms, failures, warnings };
}

function checkAgentQuery(agentQuery, failures, warnings) {
  let agentQueryMs = null;
  let adjacentMembers = 0;
  let adjacentSlugs = [];
  if (!isPlainObject(agentQuery)) {
    failures.push("the report has no agentQuery live smoke result");
    return { agentQueryMs, adjacentMembers, adjacentSlugs };
  }
  if (agentQuery.status !== 200) {
    failures.push(`live agent query returned HTTP ${String(agentQuery.status)}; expected 200`);
  }
  if (Number.isInteger(agentQuery.adjacentMembers) && agentQuery.adjacentMembers >= 1) {
    adjacentMembers = agentQuery.adjacentMembers;
  } else {
    failures.push(
      `live agent query surfaced ${String(agentQuery.adjacentMembers ?? 0)} verified adjacent-repo record(s); at least 1 is required`
    );
  }
  if (Array.isArray(agentQuery.slugs) && agentQuery.slugs.length > 0 && agentQuery.slugs.every(isNonEmptyText)) {
    adjacentSlugs = [...agentQuery.slugs];
  } else {
    failures.push("live agent query did not report valid adjacent-repo slugs");
  }
  if (Number.isFinite(agentQuery.ms) && agentQuery.ms >= 0) {
    agentQueryMs = agentQuery.ms;
    if (agentQueryMs >= P95_LIMIT_MS) {
      failures.push(`live agent query latency ${agentQueryMs.toFixed(3)} ms is not below the ${P95_LIMIT_MS} ms limit`);
    } else if (agentQueryMs > P95_TARGET_MS) {
      warnings.push(
        `live agent query latency ${agentQueryMs.toFixed(3)} ms is above the ${P95_TARGET_MS} ms clean-run target`
      );
    }
  } else {
    failures.push("live agent query recorded no valid latency");
  }
  return { agentQueryMs, adjacentMembers, adjacentSlugs };
}

function isVerifiedDiscovery(discovery) {
  return (
    isPlainObject(discovery) &&
    discovery.verified === true &&
    Array.isArray(discovery.members) &&
    discovery.members.length > 0 &&
    discovery.members.every(
      (member) => isPlainObject(member) && member.verified === true && isNonEmptyText(member.project)
    )
  );
}

function checkDiscoveries(discoveries, failures) {
  if (!Array.isArray(discoveries) || discoveries.length === 0) {
    failures.push("the report has no verified adjacent-repo discovery");
    return 0;
  }
  const verified = discoveries.filter(isVerifiedDiscovery);
  if (verified.length === 0) {
    failures.push("the report has no verified adjacent-repo discovery");
  } else if (verified.length < discoveries.length) {
    failures.push("the report includes an unverified watercooler discovery");
  }
  return verified.length;
}

function checkScopedRecall(report, failures) {
  if (report.mode === "local" && !isPlainObject(report.scopedRecall)) {
    failures.push("the report has no scopedRecall result");
    return;
  }
  if (report.scopedRecall === undefined) return;
  const scoped = report.scopedRecall;
  const slugsOk =
    Array.isArray(scoped?.foundAdjacentSlugs) &&
    scoped.foundAdjacentSlugs.length > 0 &&
    scoped.foundAdjacentSlugs.every(isNonEmptyText);
  if (scoped?.pass !== true || !slugsOk) {
    failures.push("scoped adjacent-repo recall did not pass");
  }
}

export function evaluateWatercoolerAgentSmoke(report) {
  if (!isPlainObject(report)) {
    return {
      ok: false,
      agentQueryMs: null,
      adjacentMembers: 0,
      adjacentSlugs: [],
      verifiedDiscoveries: 0,
      failures: ["the report is not a JSON object"],
      warnings: [],
    };
  }
  const failures = [];
  const warnings = [];
  const { agentQueryMs, adjacentMembers, adjacentSlugs } = checkAgentQuery(report.agentQuery, failures, warnings);
  const verifiedDiscoveries = checkDiscoveries(report.discoveries, failures);
  checkScopedRecall(report, failures);

  const reportFailures = Array.isArray(report.failures) ? report.failures.filter(isNonEmptyText) : [];
  if (report.ok !== true) {
    const detail = reportFailures.length > 0 ? `: ${reportFailures.join("; ")}` : "";
    failures.push(`staging smoke report marked ok=${String(report.ok)}${detail}`);
  } else if (reportFailures.length > 0) {
    failures.push(`staging smoke report recorded failures despite ok=true: ${reportFailures.join("; ")}`);
  }

  return {
    ok: failures.length === 0,
    agentQueryMs,
    adjacentMembers,
    adjacentSlugs,
    verifiedDiscoveries,
    failures,
    warnings,
  };
}

export function evaluateWatercoolerStagingGate(report) {
  const smoke = evaluateWatercoolerAgentSmoke(report);
  const latency = evaluateWatercoolerLatency(report);
  const failures = [...smoke.failures, ...latency.failures];
  const warnings = [...smoke.warnings, ...latency.warnings];
  return { ok: failures.length === 0, smoke, latency, failures, warnings };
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
    console.error(`::error::cannot read the watercooler staging report: ${error.message}`);
    return 1;
  }
  const result = evaluateWatercoolerStagingGate(report);
  for (const warning of result.warnings) console.log(`::warning::${warning}`);
  for (const failure of result.failures) console.error(`::error::${failure}`);
  const agentText = result.smoke.agentQueryMs === null ? "n/a" : `${result.smoke.agentQueryMs.toFixed(1)} ms`;
  const p95Text = result.latency.p95Ms === null ? "n/a" : `${result.latency.p95Ms.toFixed(1)} ms`;
  console.log(
    `watercooler staging gate: ${result.ok ? "PASS" : "FAIL"} - live agent query ${agentText} (${result.smoke.adjacentMembers} adjacent repo member(s)), p95 ${p95Text} over ${result.latency.recorded} samples (limit ${P95_LIMIT_MS} ms, minimum ${MIN_SAMPLES} samples)`
  );
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
