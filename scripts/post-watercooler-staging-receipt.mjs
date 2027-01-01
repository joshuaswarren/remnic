#!/usr/bin/env node
/**
 * G19 receipt poster: read the staging smoke report, recompute the combined
 * gate (live agent watercooler smoke + adjacent breakthrough/dead-end tags +
 * 1 s latency) and post one combined pass/fail receipt into the watercooler
 * runbook.
 *
 * `scripts/verify-watercooler-staging.ts` runs both smokes in the single
 * staging CI step and writes the raw report; `scripts/check-watercooler-latency.mjs`
 * independently re-verifies that report in the gate job. This script is the
 * bridge to the runbook (docs/verification/watercooler-discovery-runbook.md):
 * it replaces the block between the receipt markers with the verdict for this
 * run, so the runbook always records the latest combined result — including a
 * FAIL after a failed smoke, and a FAIL for a missing or malformed report.
 *
 * Usage:
 *   node scripts/post-watercooler-staging-receipt.mjs <report.json> \
 *     [--runbook <path>] [--run-url <url>] [--summary <path>]
 *
 * Defaults: runbook docs/verification/watercooler-discovery-runbook.md; the
 * step summary falls back to $GITHUB_STEP_SUMMARY when set.
 * Exit codes: 0 = receipt posted and the combined gate passed,
 * 1 = the receipt posted but the gate failed (or the inputs were unusable).
 */

import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { evaluateWatercoolerStagingGate, P99_LIMIT_MS, P99_TARGET_MS } from "./check-watercooler-latency.mjs";

export const RECEIPT_MARKER_START = "<!-- g19-watercooler-staging-receipt:start -->";
export const RECEIPT_MARKER_END = "<!-- g19-watercooler-staging-receipt:end -->";
export const DEFAULT_RUNBOOK = "docs/verification/watercooler-discovery-runbook.md";
export const RECEIPT_BASENAME = "g19-watercooler-staging-receipt";

/** The harness check that binds the plain agent query to both knowledge kinds. */
const BREAKTHROUGH_DEAD_END_CHECK = "agent-recall-breakthrough-dead-end";
/** Fallback when a mode records the seeded-label binder instead of the agent-query binder. */
const BREAKTHROUGH_DEAD_END_CHECK_FALLBACK = "adjacent-knowledge-records";
/** The harness check for the plain, flagless live agent recall. */
const LIVE_AGENT_CHECK = "agent-recall-adjacent-repo";

/** Escape a value for one markdown table cell or bullet: backslash first, then pipe, then collapse newlines. */
function cell(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function isPlainObject(value) {
  return value !== null && value !== undefined && value.constructor === Object;
}

function shortSha(sha) {
  return sha !== null && sha !== undefined && sha.length > 0 ? sha.slice(0, 9) : null;
}

export function parseReceiptArgs(argv) {
  const args = [...argv];
  const positional = [];
  const options = { runbook: DEFAULT_RUNBOOK, runUrl: null, summary: process.env.GITHUB_STEP_SUMMARY || null };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--runbook" || arg === "--run-url" || arg === "--summary") {
      const value = args[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        return { error: `expected a value after ${arg}` };
      }
      if (arg === "--runbook") {
        options.runbook = value;
      } else if (arg === "--run-url") {
        options.runUrl = value;
      } else {
        options.summary = value;
      }
      index += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown flag ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) return { error: "expected exactly one report path" };
  return { reportPath: positional[0], ...options };
}

/** Read the staging report; a missing or malformed report still yields a FAIL receipt. */
export async function readStagingReport(reportPath) {
  try {
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    if (!isPlainObject(report)) {
      return { report: null, problem: "the staging report is not a JSON object" };
    }
    return { report, problem: null };
  } catch (error) {
    return { report: null, problem: `the staging report is missing or unreadable (${error.message})` };
  }
}

function checkEntry(report, name) {
  const entries = Array.isArray(report?.checks) ? report.checks : [];
  return entries.find((entry) => entry && entry.name === name) ?? null;
}

function integerOrNull(value) {
  return Number.isInteger(value) ? value : null;
}

function textList(value) {
  return Array.isArray(value) ? value.filter((item) => item !== null && item !== undefined && item.constructor === String) : [];
}

/** The report is untrusted input: keep only well-typed agent-query fields so the evaluator and the markdown never coerce an arbitrary value. */
function smokeFromAgentQuery(agentQuery) {
  if (!isPlainObject(agentQuery)) return null;
  return {
    status: integerOrNull(agentQuery.status),
    ms: Number.isFinite(agentQuery.ms) ? agentQuery.ms : null,
    adjacentMembers: integerOrNull(agentQuery.adjacentMembers),
    slugs: textList(agentQuery.slugs),
    breakthroughMembers: integerOrNull(agentQuery.breakthroughMembers),
    deadEndMembers: integerOrNull(agentQuery.deadEndMembers),
    breakthroughSlugs: textList(agentQuery.breakthroughSlugs),
    deadEndSlugs: textList(agentQuery.deadEndSlugs),
  };
}

export function buildReceipt(report, gate, meta) {
  const usable = report !== null;
  const agentQuery = usable ? smokeFromAgentQuery(report.agentQuery) : null;
  // A recorded check row that says it failed outweighs a reported ok=true: the
  // receipt must never render PASS while a recorded harness check failed.
  const checks = usable && Array.isArray(report.checks) ? report.checks : [];
  const failedChecks = checks.filter(
    (entry) => isPlainObject(entry) && entry.name && entry.name.constructor === String && entry.passed === false
  );
  const harnessOk = usable && report.ok === true && failedChecks.length === 0;

  const knowledgeCheck =
    checkEntry(report, BREAKTHROUGH_DEAD_END_CHECK) ?? checkEntry(report, BREAKTHROUGH_DEAD_END_CHECK_FALLBACK);
  const agentCheck = checkEntry(report, LIVE_AGENT_CHECK);

  let adjacentBreakthroughDeadEnd;
  if (agentQuery) {
    // With an agent query recorded, both the tag counts and the recorded check
    // row must pass: a check row cannot turn a zero-tag surface into a PASS
    // knowledge smoke, and a failed row cannot be masked by positive counts.
    const primary = checkEntry(report, BREAKTHROUGH_DEAD_END_CHECK);
    adjacentBreakthroughDeadEnd = {
      pass:
        (primary ? primary.passed === true : true) &&
        (agentQuery.breakthroughMembers ?? 0) > 0 &&
        (agentQuery.deadEndMembers ?? 0) > 0,
      source: primary ? primary.name : "agentQuery",
    };
  } else if (knowledgeCheck) {
    adjacentBreakthroughDeadEnd = { pass: knowledgeCheck.passed === true, source: knowledgeCheck.name };
  } else {
    adjacentBreakthroughDeadEnd = { pass: null, source: "unavailable" };
  }
  if (agentQuery) {
    adjacentBreakthroughDeadEnd.breakthroughMembers = agentQuery.breakthroughMembers;
    adjacentBreakthroughDeadEnd.deadEndMembers = agentQuery.deadEndMembers;
    adjacentBreakthroughDeadEnd.breakthroughSlugs = agentQuery.breakthroughSlugs;
    adjacentBreakthroughDeadEnd.deadEndSlugs = agentQuery.deadEndSlugs;
  }

  let liveAgentWatercooler;
  if (agentQuery) {
    liveAgentWatercooler = {
      pass:
        (agentCheck ? agentCheck.passed === true : true) &&
        agentQuery.status === 200 &&
        (agentQuery.adjacentMembers ?? 0) >= 1 &&
        agentQuery.ms !== null,
      source: agentCheck ? agentCheck.name : "agentQuery",
    };
  } else if (agentCheck) {
    liveAgentWatercooler = { pass: agentCheck.passed === true, source: agentCheck.name };
  } else {
    liveAgentWatercooler = { pass: null, source: "unavailable" };
  }
  if (agentQuery) {
    liveAgentWatercooler.status = agentQuery.status;
    liveAgentWatercooler.ms = agentQuery.ms;
    liveAgentWatercooler.adjacentMembers = agentQuery.adjacentMembers;
    liveAgentWatercooler.slugs = agentQuery.slugs;
  }

  // The combined verdict covers both smokes, not only the gate: a report whose
  // recorded knowledge evidence is missing or failed gets a FAIL receipt even
  // when the shared evaluator passes it, so a PASS receipt never shows a FAIL row.
  const smokeFailures = [];
  if (adjacentBreakthroughDeadEnd.pass !== true) {
    smokeFailures.push(
      adjacentBreakthroughDeadEnd.pass === null
        ? "the adjacent breakthrough/dead-end smoke is not recorded in the report; the combined verdict requires it"
        : "the adjacent breakthrough/dead-end smoke did not pass in the report"
    );
  }
  if (liveAgentWatercooler.pass !== true) {
    smokeFailures.push(
      liveAgentWatercooler.pass === null
        ? "the live agent watercooler smoke is not recorded in the report; the combined verdict requires it"
        : "the live agent watercooler smoke did not pass in the report"
    );
  }
  const harnessFailures = failedChecks.map((entry) => `harness check ${entry.name} recorded passed=false`);
  const failures = usable ? [...gate.failures, ...smokeFailures, ...harnessFailures] : [meta.problem];
  const warnings = usable ? [...gate.warnings] : [];
  const pass = usable && harnessOk && gate.ok && smokeFailures.length === 0;

  return {
    schemaVersion: 1,
    goal: "G19",
    generatedAt: meta.generatedAt,
    verdict: pass ? "PASS" : "FAIL",
    commit: shortSha(meta.commit),
    runUrl: meta.runUrl,
    reportPath: meta.reportPath,
    harnessChecks: { total: checks.length, passed: checks.filter((entry) => entry && entry.passed).length },
    smokes: { adjacentBreakthroughDeadEnd, liveAgentWatercooler },
    latencyGate: {
      pass: usable ? gate.latency.ok === true : false,
      recorded: usable ? gate.latency.recorded : 0,
      p99Ms: usable ? gate.latency.p99Ms : null,
      limitMs: P99_LIMIT_MS,
      targetMs: P99_TARGET_MS,
    },
    combinedGate: { pass, harnessOk, failures, warnings },
  };
}

function verdictWord(pass) {
  return pass ? "PASS" : "FAIL";
}

function smokeCell(label, smoke, renderDetail) {
  // Report-derived detail (slugs, counts) goes through the same cell escape as failures.
  const detail = renderDetail ? ` — ${cell(renderDetail)}` : "";
  if (smoke.pass === null) return `| ${label} | n/a — not recorded in this report |`;
  return `| ${label} | ${verdictWord(smoke.pass)}${detail} |`;
}

/** The receipt body posted between the runbook markers (no code fences, no heading). */
export function renderReceiptMarkdown(receipt) {
  const { smokes, latencyGate, combinedGate } = receipt;
  const knowledge = smokes.adjacentBreakthroughDeadEnd;
  const live = smokes.liveAgentWatercooler;
  const knowledgeDetail = knowledge.pass !== null
    ? [
        (knowledge.breakthroughMembers ?? 0) > 0
          ? `${knowledge.breakthroughMembers} \`know_fact\` breakthrough record(s)${knowledge.breakthroughSlugs?.length ? ` from ${knowledge.breakthroughSlugs.join(", ")}` : ""}`
          : "no `know_fact` breakthrough record surfaced",
        (knowledge.deadEndMembers ?? 0) > 0
          ? `${knowledge.deadEndMembers} \`know_fail\` dead-end record(s)${knowledge.deadEndSlugs?.length ? ` from ${knowledge.deadEndSlugs.join(", ")}` : ""}`
          : "no `know_fail` dead-end record surfaced",
      ].join("; ")
    : null;
  const liveDetail = live.pass !== null && Number.isInteger(live.status)
    ? `HTTP ${live.status}${live.ms !== null && live.ms !== undefined ? ` in ${Number(live.ms).toFixed(1)} ms` : ""}${(live.adjacentMembers ?? 0) > 0 ? `, ${live.adjacentMembers} verified adjacent-repo member(s)${live.slugs?.length ? ` (${live.slugs.join(", ")})` : ""}` : ", no verified adjacent-repo member"}`
    : null;
  const p99Text = latencyGate.p99Ms === null ? "n/a" : `${latencyGate.p99Ms.toFixed(1)} ms`;

  const lines = [
    `**G19 staging receipt — ${receipt.generatedAt} — ${receipt.verdict}**`,
    "",
    receipt.runUrl
      ? `Posted by the \`ci/staging\` job ([run ${receipt.runUrl.split("/").pop()}](${receipt.runUrl})${receipt.commit ? `, commit \`${receipt.commit}\`` : ""}): one step runs the adjacent breakthrough/dead-end smoke, the live-agent watercooler smoke, and the 1 s latency gate, and this receipt is the combined result recomputed from the raw report. Committed reference evidence: [2026-12-30 receipt](./2026-12-30-watercooler-agent-smoke-receipt.md).`
      : `Posted locally from \`${receipt.reportPath}\`${receipt.commit ? ` on commit \`${receipt.commit}\`` : ""}: one step runs the adjacent breakthrough/dead-end smoke, the live-agent watercooler smoke, and the 1 s latency gate, and this receipt is the combined result recomputed from the raw report. Committed reference evidence: [2026-12-30 receipt](./2026-12-30-watercooler-agent-smoke-receipt.md).`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    smokeCell(
      `Adjacent breakthrough / dead-end smoke (\`${knowledge.source === "unavailable" ? "not recorded" : knowledge.source}\`)`,
      knowledge,
      knowledgeDetail
    ),
    smokeCell(
      `Live agent watercooler smoke (\`${live.source === "unavailable" ? "not recorded" : live.source}\`)`,
      live,
      liveDetail
    ),
    `| 1 s latency gate (recomputed from raw samples) | ${verdictWord(latencyGate.pass)} — p99 ${p99Text} over ${latencyGate.recorded} usable sample(s) (limit ${latencyGate.limitMs} ms, clean target ${latencyGate.targetMs} ms) |`,
    `| Harness verdict | ${verdictWord(combinedGate.harnessOk)} — ok=${combinedGate.harnessOk}, ${receipt.harnessChecks.passed}/${receipt.harnessChecks.total} checks, ${combinedGate.failures.length} gate failure(s) |`,
  ];
  if (combinedGate.failures.length > 0) {
    lines.push("", "**Failures**", "");
    for (const failure of combinedGate.failures) lines.push(`- ${cell(failure)}`);
  }
  if (combinedGate.warnings.length > 0) {
    lines.push("", "**Warnings**", "");
    for (const warning of combinedGate.warnings) lines.push(`- ${cell(warning)}`);
  }
  lines.push(
    "",
    `Reproduce: \`pnpm run verify:watercooler-staging --report ${receipt.reportPath}\` then \`node scripts/post-watercooler-staging-receipt.mjs ${receipt.reportPath}\`.`
  );
  return lines.join("\n");
}

/** Replace the marker block in the runbook; append a self-contained section when the markers are absent. */
export function upsertRunbookReceipt(runbookText, receiptMarkdown) {
  const startIndex = runbookText.indexOf(RECEIPT_MARKER_START);
  const endIndex = runbookText.indexOf(RECEIPT_MARKER_END);
  if (startIndex !== -1 && endIndex !== -1) {
    if (endIndex < startIndex) throw new Error("the runbook receipt markers are inverted");
    return (
      runbookText.slice(0, startIndex) +
      `${RECEIPT_MARKER_START}\n${receiptMarkdown}\n${RECEIPT_MARKER_END}` +
      runbookText.slice(endIndex + RECEIPT_MARKER_END.length)
    );
  }
  if (startIndex !== -1 || endIndex !== -1) {
    throw new Error("the runbook has only one of the two receipt markers");
  }
  const separator = runbookText.endsWith("\n") ? "" : "\n";
  return `${runbookText}${separator}\n## Staging CI receipt\n\n${RECEIPT_MARKER_START}\n${receiptMarkdown}\n${RECEIPT_MARKER_END}\n`;
}

export async function postReceipt({ reportPath, runbook = DEFAULT_RUNBOOK, runUrl = null, summary = null }) {
  const { report, problem } = await readStagingReport(reportPath);
  // A parseable report can still make the evaluator throw (e.g. a status field
  // that is an object); that must become a FAIL receipt, not a missing one.
  const failedGate = (failures) => ({
    ok: false,
    smoke: { ok: false, agentQueryMs: null, adjacentMembers: 0, adjacentSlugs: [], verifiedDiscoveries: 0, failures: [], warnings: [] },
    latency: { ok: false, recorded: 0, p99Ms: null, failures: [], warnings: [] },
    failures,
    warnings: [],
  });
  let gate = failedGate([]);
  if (report) {
    try {
      gate = evaluateWatercoolerStagingGate(report);
    } catch (error) {
      gate = failedGate([`the report could not be evaluated (${error.message})`]);
    }
  }
  const receipt = buildReceipt(report, gate, {
    generatedAt: new Date().toISOString(),
    commit: process.env.GITHUB_SHA || null,
    runUrl,
    reportPath,
    problem,
  });
  const receiptMarkdown = renderReceiptMarkdown(receipt);

  const runbookText = await readFile(runbook, "utf8");
  const updated = upsertRunbookReceipt(runbookText, receiptMarkdown);
  await mkdir(dirname(runbook), { recursive: true });
  await writeFile(runbook, updated, "utf8");

  const receiptJsonPath = join(dirname(runbook), `${RECEIPT_BASENAME}.json`);
  const receiptMdPath = join(dirname(runbook), `${RECEIPT_BASENAME}.md`);
  await writeFile(receiptJsonPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  await writeFile(receiptMdPath, `# G19 staging CI receipt\n\n${receiptMarkdown}\n`, "utf8");

  if (summary) {
    await appendFile(summary, `${receiptMarkdown}\n`, "utf8");
  }

  for (const warning of receipt.combinedGate.warnings) console.log(`::warning::${warning}`);
  for (const failure of receipt.combinedGate.failures) console.error(`::error::${failure}`);
  console.log(
    `watercooler staging receipt: ${receipt.verdict} - posted to ${runbook} (${receiptJsonPath}, ${receiptMdPath}${summary ? `, ${summary}` : ""})`
  );
  return { receipt, runbook, receiptJsonPath, receiptMdPath };
}

function main() {
  const parsed = parseReceiptArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(
      `usage: node scripts/post-watercooler-staging-receipt.mjs <report.json> [--runbook <path>] [--run-url <url>] [--summary <path>]\nerror: ${parsed.error}`
    );
    process.exitCode = 1;
    return 1;
  }
  postReceipt(parsed)
    .then(({ receipt }) => {
      process.exitCode = receipt.verdict === "PASS" ? 0 : 1;
    })
    .catch((error) => {
      console.error(`::error::could not post the watercooler staging receipt: ${error.message}`);
      process.exitCode = 1;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
