import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  LIVE_WATERCOOLER_LATENCY_BUDGET_MS,
  buildLiveCrossRepoWatercoolerReceipt,
} from "../scripts/live-cross-repo-watercooler-receipt.mjs";

const HOME_SCOPE = "default-project-origin-home";
const WEB_SCOPE = "default-project-origin-web";
const DOCS_SCOPE = "default-project-origin-docs";

function member(namespace, snippet, fileName, project = namespace.replace(/^default-/, "")) {
  return {
    project,
    namespace,
    path: `/home/alice/staging/memory/namespaces/${namespace}/${fileName}`,
    snippet,
    score: 1.25,
    verified: true,
    problems: [],
  };
}

const FACT_SNIPPET =
  "Verified fact: forge-web shares the ingest pipeline contract: webhook deliveries that fail are retried.\nEvidence for this verified fact: load test";
const DEAD_END_SNIPPET =
  "Ruled out: forge-docs can drop exponential backoff because fixed interval retries overran the scheduler.\nEvidence this is ruled out: load test";

function passingReport() {
  return {
    schemaVersion: 1,
    goal: "G19",
    ok: true,
    mode: "local",
    homeNamespace: HOME_SCOPE,
    query: "failing webhook deliveries under load",
    agentQuery: { status: 200, ms: 321.0528, adjacentMembers: 2, slugs: ["project-origin-web", "project-origin-docs"] },
    latencyMs: { cold: 498.2 },
    discoveries: [
      {
        members: [
          member(WEB_SCOPE, FACT_SNIPPET, "fact-web.md"),
          member(DOCS_SCOPE, DEAD_END_SNIPPET, "fact-docs.md"),
        ],
        verified: true,
      },
    ],
  };
}

test("the live smoke receipt carries a cross-scope record, a dead-end record, and sub-second query latency", () => {
  const receipt = buildLiveCrossRepoWatercoolerReceipt(passingReport(), "2026-12-30T00:00:00.000Z");

  assert.equal(receipt.ok, true);
  assert.equal(receipt.smoke, "live-cross-repo-watercooler");
  assert.equal(receipt.generatedAt, "2026-12-30T00:00:00.000Z");
  assert.equal(receipt.queryLatencyMs, 321.053);
  assert.ok(receipt.queryLatencyMs < LIVE_WATERCOOLER_LATENCY_BUDGET_MS);
  assert.deepEqual(receipt.assertions, {
    reportPassed: true,
    discoveredRecordFromDifferentRepoScope: true,
    deadEndRecordDiscovered: true,
    queryLatencyUnder1000Ms: true,
  });

  assert.equal(receipt.crossRepoRecord.scope, WEB_SCOPE);
  assert.equal(receipt.crossRepoRecord.differentRepoScope, true);
  assert.equal(receipt.crossRepoRecord.knowledgeKind, "know_fact");
  assert.equal(receipt.deadEndRecord.scope, DOCS_SCOPE);
  assert.equal(receipt.deadEndRecord.knowledgeKind, "know_fail");
  assert.equal(receipt.deadEndRecord.deadEnd, true);
  assert.notEqual(receipt.crossRepoRecord.scope, receipt.homeScope);
  assert.notEqual(receipt.deadEndRecord.scope, receipt.homeScope);
  assert.equal(receipt.discoveredRecords.length, 2);

  const serialized = JSON.stringify(receipt);
  assert.ok(!serialized.includes("/home/alice"), "operator-machine absolute paths stay out of the receipt");
  assert.equal(receipt.crossRepoRecord.path, "fact-web.md");
  assert.equal(receipt.deadEndRecord.path, "fact-docs.md");
});

test("the receipt uses the cold query latency when no wired agent-query measurement is present", () => {
  const report = passingReport();
  delete report.agentQuery;
  const receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  assert.equal(receipt.queryLatencyMs, 498.2);
  assert.equal(receipt.assertions.queryLatencyUnder1000Ms, true);
});

test("the exact one-second boundary fails because the latency must be below 1000 ms", () => {
  const report = passingReport();
  report.agentQuery.ms = 1000;
  const receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.assertions.queryLatencyUnder1000Ms, false);
});

test("a negative latency is not accepted as a valid measurement", () => {
  const report = passingReport();
  report.agentQuery.ms = -1;
  const receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.assertions.queryLatencyUnder1000Ms, false);
});

test("a same-scope-only discovery and a missing dead end fail their explicit assertions", () => {
  const report = passingReport();
  report.discoveries[0].members = [
    member(HOME_SCOPE, FACT_SNIPPET, "fact-home.md", "project-origin-home"),
  ];
  const receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.assertions.discoveredRecordFromDifferentRepoScope, false);
  assert.equal(receipt.assertions.deadEndRecordDiscovered, false);
  assert.equal(receipt.crossRepoRecord, null);
  assert.equal(receipt.deadEndRecord, null);
});

test("a missing dead end fails even when another repo scope is discovered", () => {
  const report = passingReport();
  report.discoveries[0].members[1] = member(DOCS_SCOPE, FACT_SNIPPET, "fact-docs-2.md");
  const receipt = buildLiveCrossRepoWatercoolerReceipt(report);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.assertions.discoveredRecordFromDifferentRepoScope, true);
  assert.equal(receipt.assertions.deadEndRecordDiscovered, false);
});

test("the receipt CLI prints RECEIPT JSON, writes the artifact, and follows the assertions", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "live-watercooler-receipt-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "report.json");
  const receiptPath = path.join(dir, "receipt.json");
  writeFileSync(reportPath, JSON.stringify(passingReport()), "utf8");

  const scriptPath = new URL("../scripts/live-cross-repo-watercooler-receipt.mjs", import.meta.url).pathname;
  const passed = spawnSync(process.execPath, [scriptPath, reportPath, receiptPath], { encoding: "utf8" });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^RECEIPT=\{/);
  const printed = JSON.parse(passed.stdout.trim().slice("RECEIPT=".length));
  assert.equal(printed.ok, true);
  assert.equal(printed.deadEndRecord.knowledgeKind, "know_fail");
  assert.deepEqual(JSON.parse(readFileSync(receiptPath, "utf8")).assertions, printed.assertions);

  const failedReport = passingReport();
  failedReport.agentQuery.ms = 1000;
  writeFileSync(reportPath, JSON.stringify(failedReport), "utf8");
  const failed = spawnSync(process.execPath, [scriptPath, reportPath], { encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /^RECEIPT=\{/);
  assert.match(failed.stderr, /queryLatencyUnder1000Ms/);
});

test("the shell smoke runs the staging harness and then emits the receipt", async () => {
  const shell = await readFile(new URL("../scripts/live-cross-repo-watercooler.sh", import.meta.url), "utf8");
  assert.match(shell, /^#!\/usr\/bin\/env bash/);
  assert.ok(shell.includes("pnpm exec tsx scripts/verify-watercooler-staging.ts"));
  assert.ok(shell.includes("node scripts/live-cross-repo-watercooler-receipt.mjs"));
  assert.ok(shell.includes("REMNIC_WATERCOOLER_STAGING_URL"), "deployed staging can be targeted explicitly");
  assert.ok(!shell.includes("--token \"$staging_token\""), "the bearer token stays out of process arguments");
  assert.ok(!shell.includes("echo \"$staging_token\""), "the bearer token is never printed");
});

test("the CI staging job runs the live smoke and uploads both machine artifacts", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci-staging.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes("run: scripts/live-cross-repo-watercooler.sh"), "CI runs the required smoke script");
  assert.ok(workflow.includes("docs/verification/g19-fuzzy-recall-latency.json"), "the detailed latency report is uploaded");
  assert.ok(workflow.includes("docs/verification/live-cross-repo-watercooler-receipt.json"), "the concise receipt is uploaded");
});
