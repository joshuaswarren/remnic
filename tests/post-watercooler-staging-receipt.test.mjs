import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_RUNBOOK,
  RECEIPT_MARKER_END,
  RECEIPT_MARKER_START,
  buildReceipt,
  parseReceiptArgs,
  postReceipt,
  readStagingReport,
  renderReceiptMarkdown,
  upsertRunbookReceipt,
} from "../scripts/post-watercooler-staging-receipt.mjs";
import { evaluateWatercoolerStagingGate } from "../scripts/check-watercooler-latency.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/post-watercooler-staging-receipt.mjs", import.meta.url));
const RUNBOOK = fileURLToPath(new URL("../docs/verification/watercooler-discovery-runbook.md", import.meta.url));
const WORKFLOW = fileURLToPath(new URL("../.github/workflows/ci-staging.yml", import.meta.url));
const REPORT_PATH = "docs/verification/g19-fuzzy-recall-latency.json";
const HARNESS_INVOCATION = `./scripts/live-cross-repo-watercooler.sh --report ${REPORT_PATH}`;
const RECEIPT_INVOCATION = `node scripts/post-watercooler-staging-receipt.mjs ${REPORT_PATH}`;

function latencySamples(count, ms = 40) {
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    query: `fuzzy watercooler phrasing ${index + 1}`,
    status: 200,
    ms,
    discoveries: 1,
  }));
}

function latencySamplesWithP95(ms) {
  // Six tail samples put the value at the nearest-rank 95th position for 100 samples.
  return [
    ...latencySamples(94),
    ...Array.from({ length: 6 }, (_, index) => ({
      index: 95 + index,
      query: `slow fuzzy watercooler phrasing ${index + 1}`,
      status: 200,
      ms,
      discoveries: 1,
    })),
  ];
}

function cleanReport(overrides = {}) {
  return {
    schemaVersion: 1,
    goal: "G19",
    generatedAt: "2026-12-30T16:40:00.000Z",
    ok: true,
    mode: "local",
    repos: ["forge-api", "forge-docs", "forge-web"],
    seededRepos: [{ slug: "forge-web", namespace: "project-web", sharedMemory: "shared" }],
    seededMemories: 6,
    query: "failing webhook deliveries under load",
    projectsSeen: 3,
    discoveries: [
      {
        verified: true,
        projects: ["forge-web", "forge-docs"],
        members: [
          { project: "forge-web", namespace: "project-web", path: "/memories/0.md", verified: true, problems: [] },
          { project: "forge-docs", namespace: "project-docs", path: "/memories/1.md", verified: true, problems: [] },
        ],
      },
    ],
    agentQuery: {
      status: 200,
      ms: 65,
      adjacentMembers: 2,
      slugs: ["forge-web", "forge-docs"],
      breakthroughMembers: 1,
      breakthroughSlugs: ["forge-web"],
      deadEndMembers: 1,
      deadEndSlugs: ["forge-docs"],
    },
    scopedRecall: {
      pass: true,
      scopeSlugs: ["forge-api", "forge-docs", "forge-web"],
      queries: ["one", "two", "three"],
      foundAdjacentSlugs: ["forge-api", "forge-docs", "forge-web"],
    },
    latencyMs: {
      cold: 182.4,
      warm: latencySamples(100),
      p50: 40,
      p95: 40,
      slowest: 40,
      budgetMs: 1000,
      sampleCount: 100,
      percentileMethod: "nearest-rank",
      samples: latencySamples(100),
    },
    checks: [
      { name: "staging-provisioned", passed: true, detail: "provisioned" },
      { name: "watercooler-recall-ok", passed: true, detail: "cold recall ok" },
      { name: "fuzzy-p50-p95-under-budget", passed: true, detail: "p50/p95 under budget" },
      { name: "agent-recall-adjacent-repo", passed: true, detail: "plain agent query answered HTTP 200 in 65.0 ms with 2 verified adjacent-repo member(s)" },
      { name: "agent-recall-breakthrough-dead-end", passed: true, detail: "1 breakthrough record(s) tagged know_fact and 1 dead-end record(s) tagged know_fail" },
      { name: "scoped-adjacent-recall", passed: true, detail: "adjacent repos recalled" },
      { name: "adjacent-repo-discovery", passed: true, detail: "1 verified pattern(s) span adjacent repo(s)" },
      { name: "adjacent-knowledge-records", passed: true, detail: "both seeded knowledge records returned labelled" },
      { name: "discovery-verified", passed: true, detail: "2/2 members verified" },
    ],
    failures: [],
    ...overrides,
  };
}

function placeholderRunbook() {
  return [
    "# Runbook",
    "",
    "## Staging CI receipt",
    "",
    RECEIPT_MARKER_START,
    "_Placeholder body._",
    RECEIPT_MARKER_END,
    "",
  ].join("\n");
}

async function runCli(t, { report, reportJson = null, runbook = null, extraArgs = [] }) {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "g19-fuzzy-recall-latency.json");
  const runbookPath = path.join(dir, "watercooler-discovery-runbook.md");
  await writeFile(reportPath, reportJson ?? JSON.stringify(report));
  if (runbook !== null) await writeFile(runbookPath, runbook);
  const summaryPath = path.join(dir, "step-summary.md");
  const result = spawnSync(process.execPath, [SCRIPT, reportPath, "--runbook", runbookPath, "--run-url", "https://example.invalid/actions/runs/123", "--summary", summaryPath, ...extraArgs], {
    encoding: "utf8",
  });
  return { result, dir, reportPath, runbookPath, summaryPath };
}

test("the CLI rejects valueless options before touching the runbook", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runbookPath = path.join(dir, "watercooler-discovery-runbook.md");
  await writeFile(runbookPath, placeholderRunbook());
  const result = spawnSync(process.execPath, [SCRIPT, path.join(dir, "g19-fuzzy-recall-latency.json"), "--runbook"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected a value after --runbook/);
  assert.equal(await readFile(runbookPath, "utf8"), placeholderRunbook(), "the default runbook was not touched");
});

test("parseReceiptArgs reads the report path, flags, and the step-summary default", () => {
  const previous = process.env.GITHUB_STEP_SUMMARY;
  try {
    delete process.env.GITHUB_STEP_SUMMARY;
    assert.deepEqual(parseReceiptArgs(["report.json"]), {
      reportPath: "report.json",
      runbook: DEFAULT_RUNBOOK,
      runUrl: null,
      summary: null,
    });
    process.env.GITHUB_STEP_SUMMARY = "/tmp/summary.md";
    assert.equal(parseReceiptArgs(["report.json"]).summary, "/tmp/summary.md");
    assert.equal(parseReceiptArgs(["--runbook", "rb.md", "report.json"]).runbook, "rb.md");
    assert.match(parseReceiptArgs(["--wat"]).error, /unknown flag/);
    assert.match(parseReceiptArgs([]).error, /exactly one report path/);
    // Value-taking options reject missing, empty, or option-like values.
    assert.match(parseReceiptArgs(["report.json", "--runbook"]).error, /expected a value after --runbook/);
    assert.match(parseReceiptArgs(["report.json", "--run-url", ""]).error, /expected a value after --run-url/);
    assert.match(
      parseReceiptArgs(["report.json", "--summary", "--run-url", "https://example.invalid/r/1"]).error,
      /expected a value after --summary/
    );
  } finally {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previous;
  }
});

test("readStagingReport reports a problem instead of throwing on unusable input", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = await readStagingReport(path.join(dir, "nope.json"));
  assert.equal(missing.report, null);
  assert.match(missing.problem, /missing or unreadable/);

  const malformedPath = path.join(dir, "broken.json");
  await writeFile(malformedPath, "{not json");
  const malformed = await readStagingReport(malformedPath);
  assert.equal(malformed.report, null);
  assert.match(malformed.problem, /missing or unreadable/);

  const arrayPath = path.join(dir, "array.json");
  await writeFile(arrayPath, "[]");
  assert.match((await readStagingReport(arrayPath)).problem, /not a JSON object/);
});

test("buildReceipt passes on a clean local report and derives both smokes from the harness checks", () => {
  const report = cleanReport();
  const receipt = buildReceipt(report, evaluateWatercoolerStagingGate(report), {
    generatedAt: "2026-12-30T16:40:12.000Z",
    commit: "a8eb7f791abcdef",
    runUrl: "https://example.invalid/actions/runs/123",
    reportPath: REPORT_PATH,
    problem: null,
  });
  assert.equal(receipt.verdict, "PASS");
  assert.equal(receipt.commit, "a8eb7f791");
  assert.equal(receipt.smokes.adjacentBreakthroughDeadEnd.pass, true);
  assert.equal(receipt.smokes.adjacentBreakthroughDeadEnd.source, "agent-recall-breakthrough-dead-end");
  assert.deepEqual(receipt.smokes.adjacentBreakthroughDeadEnd.breakthroughSlugs, ["forge-web"]);
  assert.deepEqual(receipt.smokes.adjacentBreakthroughDeadEnd.deadEndSlugs, ["forge-docs"]);
  assert.equal(receipt.smokes.liveAgentWatercooler.pass, true);
  assert.equal(receipt.smokes.liveAgentWatercooler.status, 200);
  assert.equal(receipt.latencyGate.pass, true);
  assert.equal(receipt.latencyGate.recorded, 100);
  assert.equal(receipt.latencyGate.p95Ms, 40);
  assert.equal(receipt.combinedGate.harnessOk, true);
  assert.deepEqual(receipt.combinedGate.failures, []);
});

test("buildReceipt falls back to the agentQuery fields when the checks array is missing", () => {
  const report = cleanReport({ checks: undefined });
  const gate = evaluateWatercoolerStagingGate(report);
  const receipt = buildReceipt(report, gate, { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  assert.equal(receipt.smokes.adjacentBreakthroughDeadEnd.source, "agentQuery");
  assert.equal(receipt.smokes.adjacentBreakthroughDeadEnd.pass, true);
  assert.equal(receipt.smokes.liveAgentWatercooler.source, "agentQuery");
  assert.equal(receipt.verdict, "PASS");
});

test("buildReceipt fails the verdict when the recorded knowledge evidence is missing or failed despite a passing gate", () => {
  // An older or inconsistent report: gate-clean shape, but the knowledge smoke surfaced neither tag.
  const stale = cleanReport({
    agentQuery: { ...cleanReport().agentQuery, breakthroughMembers: 0, breakthroughSlugs: [], deadEndMembers: 0, deadEndSlugs: [] },
    checks: cleanReport().checks.filter((check) => check.name !== "agent-recall-breakthrough-dead-end"),
  });
  const receipt = buildReceipt(stale, evaluateWatercoolerStagingGate(stale), { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  assert.equal(receipt.verdict, "FAIL", "a PASS receipt must never show a FAIL knowledge row");
  assert.equal(receipt.combinedGate.pass, false);
  assert.match(receipt.combinedGate.failures.join("\n"), /breakthrough\/dead-end smoke did not pass/);

  const staleAgentless = cleanReport({ agentQuery: undefined, checks: cleanReport().checks.filter((check) => check.name !== "agent-recall-adjacent-repo" && check.name !== "agent-recall-breakthrough-dead-end") });
  const agentless = buildReceipt(staleAgentless, evaluateWatercoolerStagingGate(staleAgentless), { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  assert.equal(agentless.verdict, "FAIL");

  // A recorded failed knowledge row is not masked by positive tag counts.
  const failedRow = cleanReport({
    checks: cleanReport().checks.map((check) =>
      check.name === "agent-recall-breakthrough-dead-end" ? { ...check, passed: false } : check
    ),
  });
  const failedRowReceipt = buildReceipt(failedRow, evaluateWatercoolerStagingGate(failedRow), {
    generatedAt: "x",
    commit: null,
    runUrl: null,
    reportPath: "r.json",
    problem: null,
  });
  assert.equal(failedRowReceipt.smokes.adjacentBreakthroughDeadEnd.pass, false);
  assert.equal(failedRowReceipt.verdict, "FAIL");
  assert.equal(failedRowReceipt.combinedGate.pass, false);
});

test("buildReceipt fails the verdict when the gate fails, the harness failed, or the report is unusable", () => {
  const slow = cleanReport();
  slow.latencyMs.samples = latencySamplesWithP95(1001);
  slow.latencyMs.slowest = 1001;
  const slowGate = evaluateWatercoolerStagingGate(slow);
  const slowReceipt = buildReceipt(slow, slowGate, { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  assert.equal(slowReceipt.verdict, "FAIL");
  assert.equal(slowReceipt.latencyGate.pass, false);
  assert.equal(slowReceipt.combinedGate.pass, false);

  const failedHarness = cleanReport({ ok: false, failures: ["adjacent-knowledge-records: label missing"] });
  const failedReceipt = buildReceipt(failedHarness, evaluateWatercoolerStagingGate(failedHarness), {
    generatedAt: "x",
    commit: null,
    runUrl: null,
    reportPath: "r.json",
    problem: null,
  });
  assert.equal(failedReceipt.verdict, "FAIL");
  assert.match(failedReceipt.combinedGate.failures.join("\n"), /adjacent-knowledge-records/);

  // A recorded failed check row outweighs a reported ok=true.
  const failedRow = cleanReport({
    checks: cleanReport().checks.map((check) =>
      check.name === "discovery-verified" ? { ...check, passed: false } : check
    ),
  });
  const failedRowReceipt = buildReceipt(failedRow, evaluateWatercoolerStagingGate(failedRow), {
    generatedAt: "x",
    commit: null,
    runUrl: null,
    reportPath: "r.json",
    problem: null,
  });
  assert.equal(failedRowReceipt.verdict, "FAIL", "a recorded failed check outweighs ok=true");
  assert.equal(failedRowReceipt.combinedGate.harnessOk, false);
  assert.match(failedRowReceipt.combinedGate.failures.join("\n"), /harness check discovery-verified recorded passed=false/);

  const unusable = buildReceipt(null, null, { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: "the staging report is missing or unreadable (ENOENT)" });
  assert.equal(unusable.verdict, "FAIL");
  assert.deepEqual(unusable.combinedGate.failures, ["the staging report is missing or unreadable (ENOENT)"]);
  assert.equal(unusable.smokes.adjacentBreakthroughDeadEnd.pass, null);
});

test("renderReceiptMarkdown renders the combined table, both smoke details, and the reproduce line", () => {
  const report = cleanReport();
  const receipt = buildReceipt(report, evaluateWatercoolerStagingGate(report), {
    generatedAt: "2026-12-30T16:40:12.000Z",
    commit: "a8eb7f791abcdef",
    runUrl: "https://example.invalid/actions/runs/123",
    reportPath: REPORT_PATH,
    problem: null,
  });
  const markdown = renderReceiptMarkdown(receipt);
  assert.match(markdown, /\*\*G19 staging receipt — 2026-12-30T16:40:12\.000Z — PASS\*\*/);
  assert.match(markdown, /\[run 123\]\(https:\/\/example\.invalid\/actions\/runs\/123\)/);
  assert.match(markdown, /\| Adjacent breakthrough \/ dead-end smoke \(`agent-recall-breakthrough-dead-end`\) \| PASS — 1 `know_fact` breakthrough record\(s\) from forge-web; 1 `know_fail` dead-end record\(s\) from forge-docs \|/);
  assert.match(markdown, /\| Live agent watercooler smoke \(`agent-recall-adjacent-repo`\) \| PASS — HTTP 200 in 65\.0 ms, 2 verified adjacent-repo member\(s\) \(forge-web, forge-docs\) \|/);
  assert.match(markdown, /\| 1 s latency gate \(recomputed from raw samples\) \| PASS — p95 40\.0 ms over 100 usable sample\(s\) \(limit 1000 ms, clean target 900 ms\) \|/);
  assert.match(markdown, /\| Harness verdict \| PASS — ok=true, 9\/9 checks, 0 gate failure\(s\) \|/);
  assert.match(markdown, /Reproduce: `pnpm run verify:watercooler-staging/);
  assert.doesNotMatch(markdown, /Bearer|token=/);
});

test("renderReceiptMarkdown lists failures and warnings on a FAIL receipt, escaping pipes, backslashes, and newlines", () => {
  const report = cleanReport({
    ok: false,
    failures: ["adjacent-knowledge-records: label swapped | and newline\nhere", "odd \\ path | both"],
  });
  const receipt = buildReceipt(report, evaluateWatercoolerStagingGate(report), { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  const markdown = renderReceiptMarkdown(receipt);
  assert.match(markdown, /— FAIL\*\*/);
  assert.match(markdown, /\*\*Failures\*\*/);
  assert.match(markdown, /label swapped \\\| and newline here/);
  assert.match(markdown, /odd \\\\ path \\\| both/, "backslash is escaped before the pipe so the cell cannot be broken out of");
});

test("report-derived slugs inside the smoke detail are escaped for the table cell", () => {
  const report = cleanReport({ agentQuery: { ...cleanReport().agentQuery, slugs: ["forge|web", "forge\\docs"] } });
  const receipt = buildReceipt(report, evaluateWatercoolerStagingGate(report), { generatedAt: "x", commit: null, runUrl: null, reportPath: "r.json", problem: null });
  const markdown = renderReceiptMarkdown(receipt);
  assert.match(markdown, /\(forge\\\|web, forge\\\\docs\)/);
});

test("upsertRunbookReceipt replaces the marker block exactly once and is idempotent", () => {
  const first = upsertRunbookReceipt(placeholderRunbook(), "RECEIPT-V1");
  assert.equal(first.match(new RegExp(RECEIPT_MARKER_START, "g")).length, 1);
  assert.match(first, /RECEIPT-V1/);
  assert.doesNotMatch(first, /_Placeholder body\._/);
  const second = upsertRunbookReceipt(first, "RECEIPT-V2");
  assert.equal(second.match(new RegExp(RECEIPT_MARKER_START, "g")).length, 1);
  assert.match(second, /RECEIPT-V2/);
  assert.doesNotMatch(second, /RECEIPT-V1/);
  // The heading that came with the committed runbook is not duplicated.
  assert.equal(second.match(/## Staging CI receipt/g).length, 1);
});

test("upsertRunbookReceipt appends a self-contained section when the markers are absent", () => {
  const appended = upsertRunbookReceipt("# Runbook\n\ntroubleshooting table\n", "RECEIPT-V1");
  assert.match(appended, /## Staging CI receipt/);
  assert.match(appended, /RECEIPT-V1/);
  assert.equal(appended.match(new RegExp(RECEIPT_MARKER_START, "g")).length, 1);
  assert.equal(upsertRunbookReceipt(appended, "RECEIPT-V2").match(/RECEIPT-V1/g), null);
});

test("upsertRunbookReceipt rejects inverted and half-present markers", () => {
  assert.throws(() => upsertRunbookReceipt(`${RECEIPT_MARKER_END}\n${RECEIPT_MARKER_START}`, "r"), /inverted/);
  assert.throws(() => upsertRunbookReceipt(`${RECEIPT_MARKER_START}\nno end marker`, "r"), /only one of the two/);
});

test("postReceipt posts a PASS receipt to the runbook, the JSON/MD artifacts, and the step summary", async (t) => {
  const { result, runbookPath, summaryPath, dir } = await runCli(t, { report: cleanReport(), runbook: placeholderRunbook() });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /watercooler staging receipt: PASS/);

  const runbook = await readFile(runbookPath, "utf8");
  assert.equal(runbook.match(new RegExp(RECEIPT_MARKER_START, "g")).length, 1);
  assert.match(runbook, /— PASS\*\*/);
  assert.doesNotMatch(runbook, /_Placeholder body\._/);

  const receipt = JSON.parse(await readFile(path.join(dir, "g19-watercooler-staging-receipt.json"), "utf8"));
  assert.equal(receipt.verdict, "PASS");
  assert.equal(receipt.goal, "G19");
  assert.equal(receipt.runUrl, "https://example.invalid/actions/runs/123");
  assert.equal(receipt.latencyGate.recorded, 100);
  assert.equal(receipt.smokes.adjacentBreakthroughDeadEnd.deadEndSlugs[0], "forge-docs");
  const receiptMd = await readFile(path.join(dir, "g19-watercooler-staging-receipt.md"), "utf8");
  assert.match(receiptMd, /# G19 staging CI receipt/);
  const summary = await readFile(summaryPath, "utf8");
  assert.match(summary, /G19 staging receipt/);
});

test("postReceipt posts a FAIL receipt with a nonzero exit when the p95 gate fails", async (t) => {
  const slow = cleanReport();
  slow.latencyMs.samples = latencySamplesWithP95(1001);
  slow.latencyMs.slowest = 1001;
  const { result, runbookPath } = await runCli(t, { report: slow, runbook: placeholderRunbook() });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /watercooler staging receipt: FAIL/);
  assert.match(result.stderr, /p95 1001\.000 ms is not below the 1000 ms limit/);
  const runbook = await readFile(runbookPath, "utf8");
  assert.match(runbook, /— FAIL\*\*/);
  assert.match(runbook, /\*\*Failures\*\*/);
});

test("postReceipt posts a FAIL receipt when the harness itself failed", async (t) => {
  const failed = cleanReport({ ok: false, failures: ["agent-recall-breakthrough-dead-end: plain agent query surfaced 0 breakthrough record(s)"] });
  const { result, runbookPath } = await runCli(t, { report: failed, runbook: placeholderRunbook() });
  assert.equal(result.status, 1);
  const runbook = await readFile(runbookPath, "utf8");
  assert.match(runbook, /— FAIL\*\*/);
  assert.match(runbook, /agent-recall-breakthrough-dead-end/);
});

test("postReceipt posts a FAIL receipt when the report parses but the evaluator throws", async (t) => {
  const hostile = cleanReport({ agentQuery: { ...cleanReport().agentQuery, status: { toString: 0 } } });
  const { result, runbookPath, dir } = await runCli(t, { report: hostile, runbook: placeholderRunbook() });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /watercooler staging receipt: FAIL/);
  assert.match(await readFile(runbookPath, "utf8"), /— FAIL\*\*/);
  const receipt = JSON.parse(await readFile(path.join(dir, "g19-watercooler-staging-receipt.json"), "utf8"));
  assert.match(receipt.combinedGate.failures.join("\n"), /could not be evaluated/);
});

test("the CLI exits nonzero on usage errors even though no receipt is posted", async (t) => {
  const { result, dir } = await runCli(t, { report: cleanReport(), runbook: placeholderRunbook(), extraArgs: ["--wat"] });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /usage:.*unknown flag --wat/s);
  const missing = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /expected exactly one report path/);
  assert.ok(!existsSync(path.join(dir, "g19-watercooler-staging-receipt.json")), "no receipt for a usage error");
});

test("postReceipt posts a FAIL receipt for a missing or malformed report and still updates the runbook", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runbookPath = path.join(dir, "watercooler-discovery-runbook.md");
  await writeFile(runbookPath, placeholderRunbook());
  const missing = spawnSync(process.execPath, [SCRIPT, path.join(dir, "absent.json"), "--runbook", runbookPath], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /cannot|missing/);
  assert.match(await readFile(runbookPath, "utf8"), /— FAIL\*\*/);

  const brokenPath = path.join(dir, "broken.json");
  await writeFile(brokenPath, "{oops");
  const malformed = spawnSync(process.execPath, [SCRIPT, brokenPath, "--runbook", runbookPath], { encoding: "utf8" });
  assert.equal(malformed.status, 1);
  assert.match(await readFile(runbookPath, "utf8"), /— FAIL\*\*/);
});

test("the committed runbook carries the receipt markers so the CI step can replace them", async () => {
  const runbook = await readFile(RUNBOOK, "utf8");
  assert.match(runbook, /## 7\. Staging CI receipt/);
  assert.equal(runbook.match(new RegExp(RECEIPT_MARKER_START, "g")).length, 1);
  assert.equal(runbook.match(new RegExp(RECEIPT_MARKER_END, "g")).length, 1);
  // The block content is replaceable (a posted local receipt is valid too); only the markers must hold.
  const block = runbook.split(RECEIPT_MARKER_START)[1].split(RECEIPT_MARKER_END)[0];
  assert.match(block.trim(), /\S/, "the marker block is non-empty so the poster has a body to replace");
});

test("one staging workflow step runs both smokes and posts the combined receipt to the runbook", async () => {
  const workflow = await readFile(WORKFLOW, "utf8");
  // Steps are the `- name:` blocks at six-space indent; the smoke step must hold both commands.
  const steps = workflow.split(/\n {6}- name: /).slice(1);
  const smokeStep = steps.find((step) => step.includes(HARNESS_INVOCATION));
  assert.ok(smokeStep, "the staging job keeps the harness invocation");
  assert.match(smokeStep, /Run the live agent watercooler smoke, the adjacent breakthrough\/dead-end smoke, and post the combined receipt to the runbook/);
  assert.ok(smokeStep.includes(RECEIPT_INVOCATION), "the same step posts the receipt to the runbook");
  assert.ok(smokeStep.includes(`--runbook docs/verification/watercooler-discovery-runbook.md`), "the receipt targets the runbook");
  assert.match(smokeStep, /exit "\$status"/, "a failed smoke still fails the step after the receipt is posted");

  const receiptUpload = steps.find((step) => step.includes("g19-watercooler-staging-receipt"));
  assert.ok(receiptUpload, "the receipt and the updated runbook are uploaded");
  assert.match(receiptUpload, /docs\/verification\/watercooler-discovery-runbook\.md/);
  assert.match(receiptUpload, /if: always\(\)/, "a failed run still uploads its FAIL receipt");

  // The gate job keeps its independent recomputation from the raw report artifact.
  const gateStep = steps.find((step) => step.includes("check-watercooler-latency.mjs"));
  assert.ok(gateStep, "the latency gate job still re-verifies the raw report");
});
