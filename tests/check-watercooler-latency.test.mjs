import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MIN_SAMPLES, evaluateWatercoolerLatency, p99 } from "../scripts/check-watercooler-latency.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-watercooler-latency.mjs", import.meta.url));

function reportOf(latencies) {
  return {
    latencyMs: {
      samples: latencies.map((ms, position) => ({ index: position + 1, query: "q", status: 200, ms, discoveries: 1 })),
    },
  };
}

function withSlowest(ms, count = MIN_SAMPLES) {
  return reportOf([...Array(count - 1).fill(40), ms]);
}

async function runCli(t, contents) {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-latency-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "report.json");
  if (contents !== undefined) await writeFile(reportPath, contents, "utf8");
  return spawnSync(process.execPath, [SCRIPT, reportPath], { encoding: "utf8" });
}

test("p99 is the nearest-rank percentile", () => {
  assert.equal(p99(Array.from({ length: 50 }, (_, index) => index + 1)), 50);
  assert.equal(p99(Array.from({ length: 100 }, (_, index) => index + 1)), 99);
  assert.equal(p99(Array.from({ length: 200 }, (_, index) => index + 1)), 198);
});

test("a clean run at or under 900 ms passes without a warning", () => {
  const result = evaluateWatercoolerLatency(withSlowest(900));
  assert.deepEqual(result, { ok: true, recorded: 50, p99Ms: 900, failures: [], warnings: [] });
});

test("p99 between the target and the limit passes with a warning", () => {
  const result = evaluateWatercoolerLatency(withSlowest(1000));
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
});

test("p99 above 1000 ms fails, even by a fraction", () => {
  const result = evaluateWatercoolerLatency(withSlowest(1000.001));
  assert.equal(result.ok, false);
  assert.match(result.failures.join("\n"), /p99 1000\.001 ms exceeds/);
});

test("fewer than 50 samples fail, however fast they are", () => {
  const result = evaluateWatercoolerLatency(withSlowest(40, 49));
  assert.equal(result.ok, false);
  assert.match(result.failures.join("\n"), /49 usable samples/);
});

test("a sample that failed or found nothing does not count as recorded", () => {
  for (const broken of [{ status: 500 }, { discoveries: 0 }, { unavailable: "timeout" }, { ms: null }, { ms: "40" }]) {
    const report = withSlowest(40);
    Object.assign(report.latencyMs.samples[10], broken);
    const result = evaluateWatercoolerLatency(report);
    assert.equal(result.ok, false, JSON.stringify(broken));
    assert.equal(result.recorded, 49, JSON.stringify(broken));
  }
});

test("a run with a sample removed fails even when 50 remain", () => {
  const report = withSlowest(40, 51);
  report.latencyMs.samples.splice(10, 1);
  const result = evaluateWatercoolerLatency(report);
  assert.equal(result.recorded, 50);
  assert.match(result.failures.join("\n"), /not consecutive/);
});

test("the summary fields of the report cannot override the raw samples", () => {
  const report = withSlowest(1500);
  Object.assign(report, { ok: true });
  Object.assign(report.latencyMs, { p95: 40, slowest: 40, budgetMs: 5000, sampleCount: 50 });
  assert.equal(evaluateWatercoolerLatency(report).ok, false);
});

test("the CLI exit code follows the gate, and an unusable report fails", async (t) => {
  assert.equal((await runCli(t, JSON.stringify(withSlowest(900)))).status, 0);
  assert.equal((await runCli(t, JSON.stringify(withSlowest(1001)))).status, 1);
  assert.equal((await runCli(t, JSON.stringify(withSlowest(40, 49)))).status, 1);
  assert.equal((await runCli(t, "{}")).status, 1);
  assert.equal((await runCli(t, "null")).status, 1);
  assert.equal((await runCli(t, "not json")).status, 1);
  assert.equal((await runCli(t, undefined)).status, 1);
});

test("the staging-watercooler-latency-gate job gates the uploaded report", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci-staging.yml", import.meta.url), "utf8");
  assert.match(workflow, /^name: ci\/staging$/m);
  const start = workflow.indexOf("\n  staging-watercooler-latency-gate:\n");
  assert.notEqual(start, -1, "the job exists under its exact name");
  const job = workflow.slice(start);
  assert.ok(job.includes("needs: ci-staging"));
  assert.ok(job.includes("!cancelled()"), "a failed staging job fails the gate instead of skipping it");
  assert.ok(job.includes("name: g19-fuzzy-recall-latency-staging"), "the job reads the artifact the staging job uploads");
  assert.ok(job.includes("node scripts/check-watercooler-latency.mjs"));
  assert.ok(!job.includes("continue-on-error"));
});
