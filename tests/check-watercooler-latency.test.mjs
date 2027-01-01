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
  p99,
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

function withSlowest(ms, count = MIN_SAMPLES) {
  return reportOf([...Array(count - 1).fill(40), ms]);
}

function smokeWithSlowest(ms, count = MIN_SAMPLES, overrides = {}) {
  return smokeReportOf([...Array(count - 1).fill(40), ms], overrides);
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

test("evaluateWatercoolerAgentSmoke passes on a clean live agent staging smoke report", () => {
  const result = evaluateWatercoolerAgentSmoke(smokeWithSlowest(40));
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

test("evaluateWatercoolerAgentSmoke warns between 900 ms and 1000 ms and fails above 1000 ms", () => {
  const atLimit = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 1000, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(atLimit.ok, true);
  assert.equal(atLimit.warnings.length, 1);

  const overLimit = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 1000.001, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(overLimit.ok, false);
  assert.match(overLimit.failures.join("\n"), /live agent query latency 1000\.001 ms exceeds/);
});

test("evaluateWatercoolerAgentSmoke fails when live agent query misses adjacent repo records or fails HTTP", () => {
  const missingAgent = evaluateWatercoolerAgentSmoke(smokeWithSlowest(40, MIN_SAMPLES, { agentQuery: undefined }));
  assert.equal(missingAgent.ok, false);
  assert.match(missingAgent.failures.join("\n"), /no agentQuery/);

  const badStatus = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 503, ms: 40, adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.failures.join("\n"), /HTTP 503/);

  const noAdjacent = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 0, slugs: [] },
    })
  );
  assert.equal(noAdjacent.ok, false);
  assert.match(noAdjacent.failures.join("\n"), /surfaced 0 verified adjacent-repo record/);

  const blankSlug = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 1, slugs: ["   "] },
    })
  );
  assert.equal(blankSlug.ok, false);
  assert.match(blankSlug.failures.join("\n"), /valid adjacent-repo slugs/);

  const badLatency = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: "40", adjacentMembers: 1, slugs: ["project-origin-dd165e50"] },
    })
  );
  assert.equal(badLatency.ok, false);
  assert.match(badLatency.failures.join("\n"), /no valid latency/);
});

test("evaluateWatercoolerAgentSmoke fails on missing/unverified discoveries, failed scoped recall, or report failures", () => {
  const noDiscoveries = evaluateWatercoolerAgentSmoke(smokeWithSlowest(40, MIN_SAMPLES, { discoveries: [] }));
  assert.equal(noDiscoveries.ok, false);
  assert.match(noDiscoveries.failures.join("\n"), /no verified adjacent-repo discovery/);

  const unverifiedDiscovery = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, {
      discoveries: [{ verified: false, members: [{ project: "project-origin-dd165e50", verified: false }] }],
    })
  );
  assert.equal(unverifiedDiscovery.ok, false);
  assert.match(unverifiedDiscovery.failures.join("\n"), /unverified|no verified adjacent-repo discovery/);

  const failedScoped = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, { scopedRecall: { pass: false, scopeSlugs: [], foundAdjacentSlugs: [] } })
  );
  assert.equal(failedScoped.ok, false);
  assert.match(failedScoped.failures.join("\n"), /scoped adjacent-repo recall/);

  const failedOk = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, { ok: false, failures: ["adjacent-knowledge-records: missing label"] })
  );
  assert.equal(failedOk.ok, false);
  assert.match(failedOk.failures.join("\n"), /adjacent-knowledge-records/);

  const spoofedOk = evaluateWatercoolerAgentSmoke(
    smokeWithSlowest(40, MIN_SAMPLES, { ok: true, failures: ["agent-recall-adjacent-repo: failed"] })
  );
  assert.equal(spoofedOk.ok, false);
  assert.match(spoofedOk.failures.join("\n"), /recorded failures/);
});

test("evaluateWatercoolerStagingGate fails when either live agent smoke or p99 latency fails", async () => {
  const receipt = JSON.parse(await readFile(COMMITTED_RECEIPT, "utf8"));
  assert.equal(evaluateWatercoolerStagingGate(receipt).ok, true);

  // Fast 50 samples cannot mask a failed live agent adjacent-repo query.
  const missedAdjacent = evaluateWatercoolerStagingGate(
    smokeWithSlowest(40, MIN_SAMPLES, {
      agentQuery: { status: 200, ms: 40, adjacentMembers: 0, slugs: [] },
    })
  );
  assert.equal(missedAdjacent.ok, false);
  assert.equal(missedAdjacent.latency.ok, true);
  assert.equal(missedAdjacent.smoke.ok, false);

  // Passing live agent query cannot mask a > 1 s p99 latency regression.
  const slowP99 = evaluateWatercoolerStagingGate(smokeWithSlowest(1001));
  assert.equal(slowP99.ok, false);
  assert.equal(slowP99.smoke.ok, true);
  assert.equal(slowP99.latency.ok, false);
});

test("the CLI exit code follows the combined smoke + latency gate, and an unusable report fails", async (t) => {
  assert.equal((await runCli(t, JSON.stringify(smokeWithSlowest(900)))).status, 0);
  assert.equal(spawnSync(process.execPath, [SCRIPT, COMMITTED_RECEIPT], { encoding: "utf8" }).status, 0);
  assert.equal((await runCli(t, JSON.stringify(smokeWithSlowest(1001)))).status, 1);
  assert.equal(
    (
      await runCli(
        t,
        JSON.stringify(
          smokeWithSlowest(40, MIN_SAMPLES, {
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
          smokeWithSlowest(40, MIN_SAMPLES, {
            agentQuery: { status: 200, ms: 1001, adjacentMembers: 2, slugs: ["project-origin-dd165e50"] },
          })
        )
      )
    ).status,
    1
  );
  assert.equal((await runCli(t, JSON.stringify(smokeWithSlowest(40, 49)))).status, 1);
  assert.equal((await runCli(t, JSON.stringify(withSlowest(900)))).status, 1);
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
  assert.ok(!job.includes("continue-on-error"));
});
