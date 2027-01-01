import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  BREAKTHROUGH_KNOWLEDGE_TAG,
  DEAD_END_KNOWLEDGE_TAG,
  FUZZY_SAMPLE_COUNT,
  LATENCY_BUDGET_MS,
} from "../scripts/verify-watercooler-staging.ts";

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../scripts/live-cross-repo-watercooler.sh", import.meta.url));
const API_PREFIX = `/${["eng", "ram"].join("")}/v1`;
const LESSON =
  "Retry the webhook delivery with exponential backoff and a jitter cap; the scheduler caps attempts at five.";

function runSmoke(args = [], extraEnv = {}) {
  return exec("bash", [SCRIPT, ...args], {
    env: { ...process.env, ...extraEnv },
  }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    ({ code, stdout, stderr }) => ({ code: code ?? 1, stdout: stdout ?? "", stderr: stderr ?? "" })
  );
}

function makePattern(...namespaces) {
  return {
    sharedTerms: ["webhook", "backoff", "retry"],
    projects: namespaces,
    touchesThisRecall: true,
    members: namespaces.map((namespace) => ({
      project: namespace,
      namespace,
      path: `/memories/${namespace}.md`,
      snippet: LESSON,
      score: 0.9,
    })),
  };
}

test("live-cross-repo-watercooler.sh exits 0 in local staging mode and prints a valid G19 JSON receipt", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-g19-sh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reportPath = path.join(dir, "report.json");

  const { code, stdout } = await runSmoke(["--report", reportPath]);
  assert.equal(code, 0);

  const receipt = JSON.parse(stdout);
  assert.equal(receipt.goal, "G19");
  assert.equal(receipt.ok, true);
  assert.equal(receipt.mode, "local");
  assert.ok(receipt.homeRepoScope, "homeRepoScope is populated");
  assert.ok(
    Number.isFinite(receipt.queryLatencyMs) && receipt.queryLatencyMs >= 0 && receipt.queryLatencyMs < LATENCY_BUDGET_MS,
    `queryLatencyMs ${receipt.queryLatencyMs} is < ${LATENCY_BUDGET_MS}ms`
  );
  assert.ok(
    Number.isFinite(receipt.p95LatencyMs) && receipt.p95LatencyMs >= 0 && receipt.p95LatencyMs < LATENCY_BUDGET_MS,
    `p95LatencyMs ${receipt.p95LatencyMs} is < ${LATENCY_BUDGET_MS}ms`
  );
  assert.equal(receipt.sampleCount, FUZZY_SAMPLE_COUNT);
  assert.equal(receipt.assertions.p95LatencyUnderBudget, true);
  assert.ok(
    receipt.discoveredRecords.some(
      (record) => record.verified && record.differentRepoScope && record.repoScope !== receipt.homeRepoScope
    ),
    "receipt includes at least one verified record from a different repo scope"
  );
  assert.ok(
    receipt.deadEndRecords.some(
      (record) => record.verified && record.differentRepoScope && record.knowledgeKind === DEAD_END_KNOWLEDGE_TAG
    ),
    "receipt includes at least one verified dead-end record"
  );
  assert.ok(
    receipt.breakthroughRecords.some(
      (record) => record.verified && record.differentRepoScope && record.knowledgeKind === BREAKTHROUGH_KNOWLEDGE_TAG
    ),
    "receipt includes at least one verified breakthrough record"
  );
  assert.deepEqual(receipt.failures, []);

  const rawReport = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(rawReport.ok, true);
  assert.equal(rawReport.homeNamespace, receipt.homeRepoScope);
  assert.equal(rawReport.latencyMs.samples.length, FUZZY_SAMPLE_COUNT);
  assert.equal(rawReport.latencyMs.sampleCount, FUZZY_SAMPLE_COUNT);
  assert.ok(rawReport.latencyMs.p95 < LATENCY_BUDGET_MS);
});

test("live-cross-repo-watercooler.sh gates external staging via env vars on adjacent-repo and dead-end records", async (t) => {
  const tagsByNamespace = new Map([
    ["project-payments", [BREAKTHROUGH_KNOWLEDGE_TAG]],
    ["project-checkout", [DEAD_END_KNOWLEDGE_TAG]],
    ["project-home", [DEAD_END_KNOWLEDGE_TAG]],
  ]);
  let plainRepos = ["project-payments", "project-checkout"];

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && url.pathname === `${API_PREFIX}/recall`) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const repos = body.watercooler === true ? ["project-payments", "project-checkout"] : plainRepos;
        res.end(
          JSON.stringify({
            latencyMs: 5,
            watercooler: {
              patterns: repos.length > 0 ? [makePattern(...repos)] : [],
              projectsSeen: repos.length,
              inventoryComplete: true,
            },
          })
        );
      });
      return;
    }
    const namespace = url.searchParams.get("namespace") ?? "";
    if (req.method === "GET" && url.pathname === `${API_PREFIX}/memories`) {
      res.end(
        JSON.stringify({
          namespace,
          total: 1,
          memories: [{ id: `id-${namespace}`, path: `/memories/${namespace}.md` }],
        })
      );
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith(`${API_PREFIX}/memories/`)) {
      res.end(
        JSON.stringify({
          namespace,
          found: true,
          memory: {
            id: `id-${namespace}`,
            path: `/memories/${namespace}.md`,
            content: LESSON,
            frontmatter: { tags: tagsByNamespace.get(namespace) ?? [] },
          },
        })
      );
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const env = {
    REMNIC_STAGING_URL: `http://127.0.0.1:${port}`,
    REMNIC_STAGING_TOKEN: "test-staging-token",
    REMNIC_STAGING_HOME_NAMESPACE: "project-home",
    REMNIC_STAGING_QUERY: "webhook retry backoff",
  };

  // Passing external staging run: adjacent breakthrough + adjacent dead end.
  const pass = await runSmoke([], env);
  assert.equal(pass.code, 0);
  const passReceipt = JSON.parse(pass.stdout);
  assert.equal(passReceipt.ok, true);
  assert.equal(passReceipt.mode, "external");
  assert.equal(passReceipt.homeRepoScope, "project-home");
  assert.equal(passReceipt.deadEndRecords.length, 1);
  assert.equal(passReceipt.deadEndRecords[0].repoScope, "project-checkout");
  assert.ok(passReceipt.queryLatencyMs < LATENCY_BUDGET_MS);

  // Missing dead-end record must fail with exit 1 and ok: false.
  plainRepos = ["project-payments"];
  const missingDeadEnd = await runSmoke([], env);
  assert.equal(missingDeadEnd.code, 1);
  const missingReceipt = JSON.parse(missingDeadEnd.stdout);
  assert.equal(missingReceipt.ok, false);
  assert.equal(missingReceipt.deadEndRecords.length, 0);
  assert.equal(missingReceipt.assertions.deadEndRecordDiscovered, false);

  // Home-repo dead end does not count as an adjacent-repo dead end.
  plainRepos = ["project-payments", "project-home"];
  const homeOnlyDeadEnd = await runSmoke([], env);
  assert.equal(homeOnlyDeadEnd.code, 1);
  const homeReceipt = JSON.parse(homeOnlyDeadEnd.stdout);
  assert.equal(homeReceipt.ok, false);
  assert.equal(homeReceipt.deadEndRecords.length, 0);
  assert.equal(homeReceipt.assertions.deadEndRecordDiscovered, false);
});

test("live-cross-repo-watercooler.sh fails fast when external staging env vars are partially configured", async () => {
  const result = await runSmoke([], {
    REMNIC_STAGING_URL: "https://staging.example.invalid",
    REMNIC_STAGING_TOKEN: "",
    REMNIC_STAGING_HOME_NAMESPACE: "",
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must all be set together/);
});
