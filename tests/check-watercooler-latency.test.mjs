import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MIN_SAMPLES,
  evaluateWatercoolerAgentSmoke,
  evaluateWatercoolerLatency,
  evaluateWatercoolerStagingGate,
  p95,
} from "../scripts/check-watercooler-latency.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-watercooler-latency.mjs", import.meta.url));
const COMMITTED_RECEIPT = fileURLToPath(
  new URL("../docs/verification/2027-01-01-watercooler-agent-smoke-receipt.json", import.meta.url)
);

function reportOf(latencies) {
  return {
    latencyMs: {
      samples: latencies.map((ms, position) => ({ index: position + 1, query: "q", status: 200, ms, discoveries: 1 })),
    },
  };
}

function smokeReportOf(latencies, overrides = {}) {
  return {
    ok: true,
    mode: "local",
    failures: [],
    agentQuery: {
      status: 200,
      ms: 65,
      adjacentMembers: 2,
      slugs: ["project-origin-a6f6f231", "project-origin-dd165e50"],
    },
    discoveries: [
      {
        verified: true,
        projects: ["project-origin-a6f6f231", "project-origin-dd165e50"],
        members: [
          { project: "project-origin-dd165e50", namespace: "default-project-origin-dd165e50", verified: true },
          { project: "project-origin-a6f6f231", namespace: "default-project-origin-a6f6f231", verified: true },
        ],
      },
    ],
    scopedRecall: {
      pass: true,
      scopeSlugs: ["forge-api", "forge-web", "forge-docs"],
      foundAdjacentSlugs: ["forge-api", "forge-docs", "forge-web"],
    },
    ...reportOf(latencies),
    ...overrides,
  };
}

function withP95(ms, count = MIN_SAMPLES) {
  // Six tail samples put the value at the nearest-rank 95th position for 100 samples.
  const tail = Math.min(6, count);
  return reportOf([...Array(count - tail).fill(40), ...Array(tail).fill(ms)]);
}

function smokeWithP95(ms, count = MIN_SAMPLES, overrides = {}) {
  const tail = Math.min(6, count);
  return smokeReportOf([...Array(count - tail).fill(40), ...Array(tail).fill(ms)], overrides);
}

async function runCli(t, contents) {
  const dir = await mkdtemp(path.join(tmpdir(), "watercooler-latency-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "report.json");
  if (contents !== undefined) await writeFile(reportPath, contents, "utf8");
  return spawnSync(process.execPath, [SCRIPT, reportPath], { encoding: "utf8" });
}

test("p95 is the nearest-rank percentile", () => {
  assert.equal(p95(Array.from({ length: 50 }, (_, index) => index + 1)), 48);
  assert.equal(p95(Array.from({ length: 100 }, (_, index) => index + 1)), 95);
  assert.equal(p95(Array.from({ length: 200 }, (_, index) => index + 1)), 190);
});

test("a clean run at or under 900 ms passes without a warning", () => {
  const result = evaluateWatercoolerLatency(withP95(900));
  assert.deepEqual(result, { ok: true, recorded: 100, p95Ms: 900, failures: [], warnings: [] });
});

test("p95 between the target and the limit passes with a warning", () => {
  const result = evaluateWatercoolerLatency(withP95(999.999));
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
});

test("p95 at or above 1000 ms fails", () => {
  for (const ms of [1000, 1000.001]) {
    const result = evaluateWatercoolerLatency(withP95(ms));
    assert.equal(result.ok, false);
    assert.match(result.failures.join("\n"), /is not below the 1000 ms limit/);
  }
});

test("up to five slow tail samples do not mask a passing 100-sample p95", () => {
  const report = reportOf([...Array(95).fill(40), ...Array(5).fill(1500)]);
  const result = evaluateWatercoolerLatency(report);
  assert.equal(result.ok, true);
  assert.equal(result.recorded, 100);
  assert.equal(result.p95Ms, 40);
});

test("fewer than 100 samples fail, however fast they are", () => {
  const result = evaluateWatercoolerLatency(withP95(40, 99));
  assert.equal(result.ok, false);
  assert.match(result.failures.join("\n"), /99 usable samples/);
});

test("a sample that failed or found nothing does not count as recorded", () => {
  for (const broken of [{ status: 500 }, { discoveries: 0 }, { unavailable: "timeout" }, { ms: null }, { ms: "40" }]) {
    const report = withP95(40);
    Object.assign(report.latencyMs.samples[10], broken);
    const result = evaluateWatercoolerLatency(report);
    assert.equal(result.ok, false, JSON.stringify(broken));
    assert.equal(result.recorded, 99, JSON.stringify(broken));
    assert.match(result.failures.join("\n"), /every sample must be usable/);
  }
});

test("a failed sample is not masked by extra samples in a longer run", () => {
  const report = withP95(40, 105);
  Object.assign(report.latencyMs.samples[102], { status: 503 });
  const result = evaluateWatercoolerLatency(report);
  assert.equal(result.ok, false);
  assert.equal(result.recorded, 104);
  assert.match(result.failures.join("\n"), /1 of 105 samples did not answer HTTP 200/);
});

test("a run with a sample removed fails even when 100 remain", () => {
  const report = withP95(40, 101);
  report.latencyMs.samples.splice(10, 1);
  const result = evaluateWatercoolerLatency(report);
  assert.equal(result.recorded, 100);
  assert.match(result.failures.join("\n"), /not consecutive/);
});

test("the summary fields of the report cannot override the raw samples", () => {
  const report = withP95(1500);
  Object.assign(report, { ok: true });
  Object.assign(report.latencyMs, { p95: 40, slowest: 40, budgetMs: 5000, sampleCount: 100 });
  assert.equal(evaluateWatercoolerLatency(report).ok, false);
});

test("evaluateWatercoolerAgentSmoke passes on a clean live agent staging smoke report", () => {
  const result = evaluateWatercoolerAgentSmoke(smokeWithP95(40));
  assert.deepEqual(result, {
    ok: true,
    agentQueryMs: 65,
    adjacentMembers: 2,
    adjacentSlugs: ["project-origin-a6f6f231", "project-origin-dd165e50"],
    verifiedDiscoveries: 1,
    failures: [],
    warnings: [],
  });
});

test("evaluateWatercoolerAgentSmoke warns between 900 ms and 1000 ms and fails at 1000 ms", () => {
  const warningBand = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 999.999, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(warningBand.ok, true);
  assert.equal(warningBand.warnings.length, 1);

  for (const ms of [1000, 1000.001]) {
    const atOrOverLimit = evaluateWatercoolerAgentSmoke(
      smokeWithP95(40, MIN_SAMPLES, {
        agentQuery: { status: 200, ms, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
      })
    );
    assert.equal(atOrOverLimit.ok, false);
    assert.match(atOrOverLimit.failures.join("\n"), /is not below the 1000 ms limit/);
  }
});

test("evaluateWatercoolerAgentSmoke fails when live agent query misses adjacent repo records or fails HTTP", () => {
  const missingAgent = evaluateWatercoolerAgentSmoke(smokeWithP95(40, MIN_SAMPLES, { agentQuery: undefined }));
  assert.equal(missingAgent.ok, false);
  assert.match(missingAgent.failures.join("\n"), /no agentQuery/);

  const badStatus = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 503, ms: 40, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.failures.join("\n"), /HTTP 503/);

  const noAdjacent = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 0, slugs: [] },
    })
  );
  assert.equal(noAdjacent.ok, false);
  assert.match(noAdjacent.failures.join("\n"), /surfaced 0 verified adjacent-repo record/);

  const blankSlug = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 1, slugs: ["   "] },
    })
  );
  assert.equal(blankSlug.ok, false);
  assert.match(blankSlug.failures.join("\n"), /valid adjacent-repo slugs/);

  const badLatency = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: "40", adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(badLatency.ok, false);
  assert.match(badLatency.failures.join("\n"), /no valid latency/);
});

test("evaluateWatercoolerAgentSmoke fails on missing/unverified discoveries, failed scoped recall, or report failures", () => {
  const noDiscoveries = evaluateWatercoolerAgentSmoke(smokeWithP95(40, MIN_SAMPLES, { discoveries: [] }));
  assert.equal(noDiscoveries.ok, false);
  assert.match(noDiscoveries.failures.join("\n"), /no verified adjacent-repo discovery/);

  const unverifiedDiscovery = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, {
      discoveries: [{ verified: false, members: [{ project: "project-origin-dd165e50", verified: false }] }],
    })
  );
  assert.equal(unverifiedDiscovery.ok, false);
  assert.match(unverifiedDiscovery.failures.join("\n"), /unverified|no verified adjacent-repo discovery/);

  const failedScoped = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, { scopedRecall: { pass: false, scopeSlugs: [], foundAdjacentSlugs: [] } })
  );
  assert.equal(failedScoped.ok, false);
  assert.match(failedScoped.failures.join("\n"), /scoped adjacent-repo recall/);

  const failedOk = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, { ok: false, failures: ["adjacent-knowledge-records: missing label"] })
  );
  assert.equal(failedOk.ok, false);
  assert.match(failedOk.failures.join("\n"), /adjacent-knowledge-records/);

  const spoofedOk = evaluateWatercoolerAgentSmoke(
    smokeWithP95(40, MIN_SAMPLES, { ok: true, failures: ["agent-recall-adjacent-repo: failed"] })
  );
  assert.equal(spoofedOk.ok, false);
  assert.match(spoofedOk.failures.join("\n"), /recorded failures/);
});

test("evaluateWatercoolerStagingGate fails when either live agent smoke or p95 latency fails", async () => {
  const receipt = JSON.parse(await readFile(COMMITTED_RECEIPT, "utf8"));
  assert.equal(evaluateWatercoolerStagingGate(receipt).ok, true);

  // Fast 100 samples cannot mask a failed live agent adjacent-repo query.
  const missedAdjacent = evaluateWatercoolerStagingGate(
    smokeWithP95(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 0, slugs: [] },
    })
  );
  assert.equal(missedAdjacent.ok, false);
  assert.equal(missedAdjacent.latency.ok, true);
  assert.equal(missedAdjacent.smoke.ok, false);

  // Passing live agent query cannot mask a > 1 s p95 latency regression.
  const slowP95 = evaluateWatercoolerStagingGate(smokeWithP95(1001));
  assert.equal(slowP95.ok, false);
  assert.equal(slowP95.smoke.ok, true);
  assert.equal(slowP95.latency.ok, false);
});

test("the CLI exit code follows the combined smoke + latency gate, and an unusable report fails", async (t) => {
  assert.equal((await runCli(t, JSON.stringify(smokeWithP95(900)))).status, 0);
  assert.equal(spawnSync(process.execPath, [SCRIPT, COMMITTED_RECEIPT], { encoding: "utf8" }).status, 0);
  assert.equal((await runCli(t, JSON.stringify(smokeWithP95(1001)))).status, 1);
  assert.equal(
    (
      await runCli(
        t,
        JSON.stringify(
          smokeWithP95(40, MIN_SAMPLES, {
            agentQuery: { status: 200, ms: 40, adjacentMembers: 0, slugs: [] },
          })
        )
      )
    ).status,
    1
  );
  assert.equal(
    (
      await runCli(
        t,
        JSON.stringify(
          smokeWithP95(40, MIN_SAMPLES, {
            agentQuery: { status: 200, ms: 1001, adjacentMembers: 2, slugs: ["project-origin-dd165e50"] },
          })
        )
      )
    ).status,
    1
  );
  assert.equal((await runCli(t, JSON.stringify(smokeWithP95(40, 99)))).status, 1);
  assert.equal((await runCli(t, JSON.stringify(withP95(900)))).status, 1);
  assert.equal((await runCli(t, "{}")).status, 1);
  assert.equal((await runCli(t, "null")).status, 1);
  assert.equal((await runCli(t, "not json")).status, 1);
  assert.equal((await runCli(t, undefined)).status, 1);
});

test("the staging-watercooler-latency-gate job gates the live agent smoke and latency report", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci-staging.yml", import.meta.url), "utf8");
  assert.match(workflow, /^name: ci\/staging$/m);
  const stagingStart = workflow.indexOf("\n  ci-staging:\n");
  const gateStart = workflow.indexOf("\n  staging-watercooler-latency-gate:\n");
  assert.notEqual(stagingStart, -1, "the ci-staging job exists");
  assert.notEqual(gateStart, -1, "the job exists under its exact name");
  const stagingJob = workflow.slice(stagingStart, gateStart);
  assert.match(stagingJob, /live agent watercooler smoke/i);
  assert.ok(
    stagingJob.includes("./scripts/live-cross-repo-watercooler.sh --report docs/verification/g19-fuzzy-recall-latency.json")
  );
  assert.ok(!stagingJob.includes("continue-on-error"));
  const job = workflow.slice(gateStart);
  assert.ok(job.includes("needs: ci-staging"));
  assert.ok(job.includes("!cancelled()"), "a failed staging job fails the gate instead of skipping it");
  assert.ok(
    job.includes("name: g19-fuzzy-recall-latency-staging"),
    "the job reads the artifact the staging job uploads"
  );
  assert.ok(job.includes("node scripts/check-watercooler-latency.mjs"));
  assert.match(job, /live agent watercooler smoke/i);
  assert.match(job, /p95 latency under 1s/i);
  assert.ok(!job.includes("continue-on-error"));
});
