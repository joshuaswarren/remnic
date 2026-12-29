import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";

import {
  FUZZY_SAMPLE_COUNT,
  G19_VERIFICATION_ARTIFACT_PATH,
  LATENCY_BUDGET_MS,
  STAGE,
  parseArgs,
  redactKeyMaterial,
  renderReport,
  runWatercoolerStagingVerification,
  verifyDiscoveries,
} from "../scripts/verify-watercooler-staging.ts";

/**
 * The staging harness for the fuzzy cross-repo watercooler (#4155). It is the
 * only proof that the feature works over HTTP against real git repos: the
 * unit tests in remnic-core stub the all-readable search. These cases pin
 * what the harness calls a verified discovery, and then run it for real.
 */

const LESSON =
  "Retry the webhook delivery with exponential backoff and a jitter cap; the scheduler caps attempts at five.";

function member(namespace, path = "/memories/0.md") {
  return { project: namespace, namespace, path, snippet: "snippet", score: 0.9 };
}

function pattern(...namespaces) {
  return {
    sharedTerms: ["webhook", "backoff", "retry"],
    projects: namespaces,
    touchesThisRecall: false,
    members: namespaces.map((namespace) => member(namespace)),
  };
}

function storedLesson(_namespace, path) {
  assert.equal(path, "/memories/0.md");
  return Promise.resolve(LESSON);
}

test("verifyDiscoveries verifies the exact namespace and path the pattern reports", async () => {
  const paths = [];
  const found = (
    await verifyDiscoveries(
      { patterns: [pattern("project-payments", "project-checkout")], projectsSeen: 2 },
      {
        homeProject: "project-home",
        readMemory: (namespace, path) => {
          paths.push([namespace, path]);
          return storedLesson(namespace, path);
        },
      }
    )
  ).find((discovery) => discovery.verified);
  assert.ok(found, "a pattern whose members all verify is verified");
  assert.deepEqual(paths, [
    ["project-payments", "/memories/0.md"],
    ["project-checkout", "/memories/0.md"],
  ]);
});

test("verifyDiscoveries trusts nothing the watercooler cannot prove in stored memory", async () => {
  let reads = 0;
  const options = {
    homeProject: "project-home",
    readMemory: (namespace) => {
      reads += 1;
      // Only project-payments carries the lesson; any other read proves nothing.
      return Promise.resolve(namespace === "project-payments" ? LESSON : "an unrelated note");
    },
  };
  const [found] = await verifyDiscoveries({ patterns: [pattern("project-payments", "project-checkout")] }, options);
  const payments = found.members.find((m) => m.namespace === "project-payments");
  const checkout = found.members.find((m) => m.namespace === "project-checkout");
  assert.equal(payments.verified, true);
  assert.equal(checkout.verified, false);
  assert.match(checkout.problems.join("; "), /fewer than 3/);
  assert.equal(found.verified, false);

  // A member missing from the store is not verified.
  const [missing] = await verifyDiscoveries(
    { patterns: [pattern("project-payments", "project-checkout")] },
    {
      ...options,
      readMemory: (namespace) => Promise.resolve(namespace === "project-payments" ? LESSON : null),
    }
  );
  assert.equal(missing.members.find((m) => m.namespace === "project-checkout").verified, false);
  assert.match(missing.members.find((m) => m.namespace === "project-checkout").problems[0], /not verified/);
});

test("verifyDiscoveries reports nothing for an unavailable watercooler without reading memory", async () => {
  let reads = 0;
  const options = {
    homeProject: "project-home",
    readMemory: () => {
      reads += 1;
      return Promise.resolve(LESSON);
    },
  };
  assert.deepEqual(await verifyDiscoveries({ patterns: [] }, options), []);
  assert.deepEqual(
    await verifyDiscoveries({ patterns: [], unavailable: "the search took longer than 3000 ms" }, options),
    []
  );
  // An unavailable watercooler cannot back its claims even when it lists patterns.
  assert.deepEqual(
    await verifyDiscoveries(
      {
        patterns: [pattern("project-payments", "project-checkout")],
        unavailable: "the search took longer than 3000 ms",
      },
      options
    ),
    []
  );
  assert.equal(reads, 0);
});

test("the stage seeds at least three repos with fuzzy queries quoted nowhere verbatim", () => {
  assert.ok(STAGE.minRepos >= 3, "at least three seed repos");
  assert.ok(STAGE.sharedMemoryVariants.length >= STAGE.minRepos, "a distinct shared-memory variant per seed repo");
  assert.ok(STAGE.fuzzyQueries.length >= 4, "several fuzzy phrasings for the 50 latency samples");
  assert.equal(new Set(STAGE.fuzzyQueries).size, STAGE.fuzzyQueries.length, "fuzzy phrasings are distinct");
  for (const query of [STAGE.query, ...STAGE.fuzzyQueries].map((value) => value.toLowerCase())) {
    for (const content of STAGE.sharedMemoryVariants) {
      assert.ok(!query.includes(content.toLowerCase()), `a seed is quoted verbatim by the query: ${content}`);
      assert.ok(!content.toLowerCase().includes(query), `the query is quoted verbatim by a seed: ${content}`);
    }
  }
});

test("parseArgs validates the staging target and seed-set shape", () => {
  assert.equal(parseArgs([]).options.repos, 3);
  assert.equal(parseArgs(["--repos", "4"]).options.repos, 4);
  assert.throws(() => parseArgs(["--repos", "2"]), /at least 3/);
  assert.throws(() => parseArgs(["--url", "http://127.0.0.1:1"]), /--token is required/);
  assert.throws(() => parseArgs(["--url", "http://127.0.0.1:1", "--token", "t"]), /--home-namespace is required/);
  assert.throws(() => parseArgs(["--token", "t"]), /only valid with --url/);
  assert.throws(() => parseArgs(["--format"]), /unknown flag/);
  assert.throws(() => parseArgs(["--url", "file:///tmp/staging"]), /HTTP\(S\) base URL/);
  assert.throws(
    () =>
      parseArgs(["--url", "http://127.0.0.1:1", "--token", "fixture-token\ninvalid", "--home-namespace", "project-x"]),
    /^Error: --token needs a valid bearer token$/
  );
  const { options: external } = parseArgs([
    "--url",
    "http://127.0.0.1:1/",
    "--token",
    "t",
    "--home-namespace",
    "project-x",
  ]);
  assert.equal(external.url, "http://127.0.0.1:1");
  assert.equal(external.homeNamespace, "project-x");
});

test("deployed staging requires HTTPS outside loopback", () => {
  const args = ["--token", "fixture-token", "--home-namespace", "project-home"];
  for (const url of ["http://staging.example.invalid", "http://127.staging.example.invalid"]) {
    assert.throws(() => parseArgs(["--url", url, ...args]), /requires HTTPS outside loopback/);
  }
  for (const url of ["https://staging.example.invalid", "http://localhost", "http://127.0.0.2", "http://[::1]"]) {
    assert.equal(parseArgs(["--url", url, ...args]).options.url, url);
  }
});

test("deployed staging verifies browsed discoveries and rejects failed fuzzy samples", async (t) => {
  const stored = { id: "0", path: "/memories/0.md", content: LESSON };
  let patterns = [pattern("project-payments", "project-checkout")];
  let flagged = 0;
  let failWarm = false;
  const queries = [];
  const server = createServer(async (request, response) => {
    const route = new URL(request.url, "http://localhost");
    const namespace = route.searchParams.get("namespace");
    response.setHeader("content-type", "application/json");
    if (route.pathname === "/engram/v1/recall") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body);
      if (!parsed.watercooler) response.end(JSON.stringify({ latencyMs: 1 }));
      else if (queries.push(parsed.query) && ++flagged > 1 && failWarm) {
        response.statusCode = 503;
        response.end(JSON.stringify({ error: "unavailable" }));
      } else response.end(JSON.stringify({ watercooler: { patterns } }));
    } else if (route.pathname === "/engram/v1/memories") {
      const memories = route.searchParams.get("offset") === "1" ? [stored] : [{ id: "x", path: "/other/0.md" }];
      response.end(JSON.stringify({ namespace, total: 2, memories }));
    } else {
      response.end(JSON.stringify({ namespace, found: true, memory: stored }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      })
  );

  const args = [
    "--url",
    `http://127.0.0.1:${server.address().port}`,
    "--token",
    "test-token",
    "--home-namespace",
    "project-home",
  ];
  const passed = await runWatercoolerStagingVerification(args);
  assert.deepEqual(passed.failures, []);
  assert.match(passed.checks.find((check) => check.name === "discovery-verified")?.detail, /remote disk check skipped/);

  const homePattern = pattern("project-home", "project-payments");
  homePattern.members[0].namespace = "fixture-project-home-branch-main";
  patterns.push(homePattern);
  const leaked = await runWatercoolerStagingVerification(args);
  assert.equal(leaked.ok, false);
  assert.match(leaked.failures.join("\n"), /discovery-verified/);
  assert.equal(leaked.checks.find((check) => check.name === "adjacent-repo-discovery")?.passed, true);
  assert.match(leaked.discoveries[1].members[0].problems.join("; "), /home project/);

  patterns = [pattern("project-payments")];
  const single = await runWatercoolerStagingVerification(args);
  assert.equal(single.ok, false);
  assert.match(single.failures.join("\n"), /adjacent-repo-discovery/);

  patterns = [pattern("project-payments", "project-checkout")];
  flagged = 0;
  failWarm = true;
  const failed = await runWatercoolerStagingVerification(args);
  assert.equal(failed.discoveries[0]?.verified, true);
  assert.equal(failed.ok, false);
  assert.match(failed.failures.join("\n"), new RegExp(`fuzzy-p50-p95-under-budget: 0/${FUZZY_SAMPLE_COUNT} consecutive`));

  // A deployed corpus answering `--query` is sampled at that query, not at the seeded lesson.
  patterns = [pattern("project-payments", "project-checkout")];
  failWarm = false;
  queries.length = 0;
  const custom = await runWatercoolerStagingVerification([...args, "--query", "custom corpus topic"]);
  assert.deepEqual(custom.failures, []);
  assert.ok(queries.length > FUZZY_SAMPLE_COUNT, "the cold recall plus every fuzzy sample");
  assert.deepEqual(new Set(queries), new Set(["custom corpus topic"]));
});

test("redactKeyMaterial strips keys and secrets but keeps the rest of the line", () => {
  assert.equal(redactKeyMaterial('openaiApiKey="sk-abcdefghijklmnop" at /tmp/x'), "openaiApiKey=[redacted] at /tmp/x");
  assert.equal(redactKeyMaterial("nothing secret here"), "nothing secret here");
});

test("renderReport prints PASS or FAIL plus every failure line", () => {
  const base = {
    schemaVersion: 1,
    goal: "G19",
    generatedAt: "2026-12-29T00:00:00.000Z",
    ok: true,
    mode: "local",
    repos: ["forge-api", "forge-web", "forge-docs"],
    seededMemories: 6,
    query: STAGE.query,
    projectsSeen: 2,
    discoveries: [],
    latencyMs: {
      cold: 34,
      warm: [10],
      p50: 10,
      p95: 10,
      slowest: 10,
      budgetMs: LATENCY_BUDGET_MS,
      sampleCount: 1,
      percentileMethod: "nearest-rank",
      samples: [{ index: 1, query: STAGE.query, status: 200, ms: 10, discoveries: 1 }],
    },
    checks: [],
  };
  const passed = renderReport({ ...base, failures: [] }).join("\n");
  assert.match(passed, /watercooler staging: PASS/);
  const failed = renderReport({
    ...base,
    ok: false,
    failures: ["no verified pattern spans an adjacent repo"],
  }).join("\n");
  assert.match(failed, /FAIL\n {2}no verified pattern spans an adjacent repo/);
});

test("staging: a fuzzy watercooler recall finds verified adjacent-repo discoveries in under a second", async () => {
  const report = await runWatercoolerStagingVerification();
  assert.deepEqual(report.failures, []);
  assert.equal(report.ok, true);
  assert.equal(report.mode, "local");
  assert.ok(report.repos.length >= 3, "at least three real git repos seeded");
  assert.equal(report.seededMemories, report.repos.length * 2);
  assert.ok(report.discoveries.length > 0, "at least one verified discovery");
  for (const discovery of report.discoveries) {
    assert.equal(discovery.verified, true);
    for (const m of discovery.members) {
      assert.equal(m.verified, true);
      assert.match(m.namespace, /project-origin-/, `${m.namespace} is a project namespace`);
    }
  }
  assert.ok(report.latencyMs.p50 < LATENCY_BUDGET_MS);
  assert.ok(report.latencyMs.p95 < LATENCY_BUDGET_MS);
  assert.ok(report.latencyMs.slowest < LATENCY_BUDGET_MS);
  assert.equal(report.latencyMs.warm.length, FUZZY_SAMPLE_COUNT);
  assert.equal(report.latencyMs.sampleCount, FUZZY_SAMPLE_COUNT);
  assert.equal(report.latencyMs.samples.length, FUZZY_SAMPLE_COUNT);
  assert.ok(report.latencyMs.samples.every((sample) => sample.status === 200 && sample.discoveries > 0));
  assert.ok(report.latencyMs.samples.every((sample) => STAGE.fuzzyQueries.includes(sample.query)));
});

test("the CI staging job writes the G19 verification artifact", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci-staging.yml", import.meta.url), "utf8");
  assert.match(workflow, /^ {2}ci-staging:/m);
  assert.ok(workflow.includes("types: [opened, synchronize, reopened, ready_for_review]"), "ready draft PRs run the job");
  assert.ok(workflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"), "main-push runs are never cancelled");
  assert.ok(
    workflow.includes(`pnpm run verify:watercooler-staging --report ${G19_VERIFICATION_ARTIFACT_PATH}`),
    "the job passes the G19 verification path to the staging harness without an extra argument separator"
  );
  assert.ok(workflow.includes(`path: ${G19_VERIFICATION_ARTIFACT_PATH}`), "the job uploads that exact artifact");
});
