import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  BREAKTHROUGH_KNOWLEDGE_TAG,
  DEAD_END_KNOWLEDGE_TAG,
  FUZZY_SAMPLE_COUNT,
  G19_VERIFICATION_ARTIFACT_PATH,
  LATENCY_BUDGET_MS,
  MIN_QUERY_SCOPES,
  SCOPED_RECALL_QUERIES,
  STAGE,
  adjacentKnowledgeRecordProblems,
  assertScopedAdjacentRecall,
  parseArgs,
  redactKeyMaterial,
  renderReport,
  runWatercoolerStagingVerification,
  summarizeAgentKnowledgeTags,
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
  const tags = new Map([
    ["project-payments", BREAKTHROUGH_KNOWLEDGE_TAG],
    ["project-checkout", DEAD_END_KNOWLEDGE_TAG],
    ["project-home", DEAD_END_KNOWLEDGE_TAG],
  ]);
  let patterns = [pattern("project-payments", "project-checkout")];
  let plainPatterns = patterns.slice();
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
      if (!parsed.watercooler) {
        assert.equal(parsed.watercooler, undefined, "the live probe must omit the opt-in flag");
        response.end(JSON.stringify(plainPatterns.length ? { watercooler: { patterns: plainPatterns } } : {}));
      } else if (queries.push(parsed.query) && ++flagged > 1 && failWarm) {
        response.statusCode = 503;
        response.end(JSON.stringify({ error: "unavailable" }));
      } else response.end(JSON.stringify({ watercooler: { patterns } }));
    } else if (route.pathname === "/engram/v1/memories") {
      const memories = route.searchParams.get("offset") === "1" ? [stored] : [{ id: "x", path: "/other/0.md" }];
      response.end(JSON.stringify({ namespace, total: 2, memories }));
    } else {
      const tag = tags.get(namespace);
      const memory = { ...stored, frontmatter: { tags: tag === undefined ? [] : [tag] } };
      response.end(JSON.stringify({ namespace, found: true, memory }));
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
  assert.match(
    failed.failures.join("\n"),
    new RegExp(`fuzzy-p50-p95-under-budget: 0/${FUZZY_SAMPLE_COUNT} consecutive`)
  );

  // A deployed corpus answering `--query` is sampled at that query, not at the seeded lesson.
  patterns = [pattern("project-payments", "project-checkout")];
  failWarm = false;
  queries.length = 0;
  const custom = await runWatercoolerStagingVerification([...args, "--query", "custom corpus topic"]);
  assert.deepEqual(custom.failures, []);
  assert.ok(queries.length > FUZZY_SAMPLE_COUNT, "the cold recall plus every fuzzy sample");
  assert.deepEqual(new Set(queries), new Set(["custom corpus topic"]));
  assert.equal(custom.checks.find((check) => check.name === "agent-recall-breakthrough-dead-end")?.passed, true);

  // The explicitly opted-in probes still see both tags. Only the records in
  // the flagless query may satisfy the CLI's knowledge gate.
  const script = fileURLToPath(new URL("../scripts/verify-watercooler-staging.ts", import.meta.url));
  const exec = promisify(execFile);
  for (const [label, repos, expected, counts] of [
    ["both tags", ["project-payments", "project-checkout"], 0, [1, 1]],
    ["breakthrough only", ["project-payments"], 1, [1, 0]],
    ["dead end only", ["project-checkout"], 1, [0, 1]],
    ["home dead end", ["project-payments", "project-home"], 1, [1, 0]],
    ["no live discovery", [], 1, [0, 0]],
  ]) {
    plainPatterns = repos.length ? [pattern(...repos)] : [];
    const { code, stdout } = await exec(process.execPath, [
      "--conditions=remnic-source",
      "--import",
      "tsx",
      script,
      ...args,
      "--query",
      "custom corpus topic",
    ]).then(
      ({ stdout }) => ({ code: 0, stdout }),
      ({ code, stdout }) => ({ code, stdout })
    );
    const rawReport = stdout.split("\n").find((line) => line.startsWith("REPORT="));
    assert.ok(rawReport, `${label}: the smoke must finish and emit a report`);
    const report = JSON.parse(rawReport.slice("REPORT=".length));
    assert.equal(code, expected, label);
    assert.deepEqual([report.agentQuery.breakthroughMembers, report.agentQuery.deadEndMembers], counts, label);
    assert.equal(
      report.checks.find((check) => check.name === "agent-recall-breakthrough-dead-end")?.passed,
      expected === 0
    );
    assert.equal(report.checks.find((check) => check.name === "watercooler-recall-ok")?.passed, true);
  }
});

test("summarizeAgentKnowledgeTags counts stored breakthrough and dead-end tags on verified adjacent records", async () => {
  const verifiedMember = (namespace, path) => ({ ...member(namespace, path), verified: true, problems: [] });
  const tagsByNamespace = new Map([
    ["project-web", [BREAKTHROUGH_KNOWLEDGE_TAG, "staging-seed"]],
    ["project-docs", [DEAD_END_KNOWLEDGE_TAG, "staging-seed"]],
    ["project-plain", ["staging-seed"]],
    ["project-conflict", [BREAKTHROUGH_KNOWLEDGE_TAG, DEAD_END_KNOWLEDGE_TAG]],
  ]);
  const summary = await summarizeAgentKnowledgeTags(
    [
      verifiedMember("project-web", "/memories/web.md"),
      verifiedMember("project-docs", "/memories/docs.md"),
      verifiedMember("project-plain", "/memories/plain.md"),
      verifiedMember("project-conflict", "/memories/conflict.md"),
      verifiedMember("project-missing", "/memories/missing.md"),
      { ...member("project-unverified", "/memories/unverified.md"), verified: false, problems: ["not stored"] },
    ],
    (namespace) => {
      const tags = tagsByNamespace.get(namespace);
      return Promise.resolve(tags === undefined ? null : { content: "stored", tags });
    }
  );
  assert.equal(summary.breakthroughMembers, 1);
  assert.equal(summary.deadEndMembers, 1);
  assert.deepEqual(summary.breakthroughSlugs, ["project-web"]);
  assert.deepEqual(summary.deadEndSlugs, ["project-docs"]);
  assert.equal(summary.untaggedMembers, 1);
  assert.equal(summary.conflictingMembers, 1);
  assert.equal(summary.unreadableMembers, 1);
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
  const withRecord = renderReport({
    ...base,
    failures: [],
    agentQuery: {
      status: 200,
      ms: 20,
      adjacentMembers: 1,
      slugs: ["project-origin-a"],
      records: [
        {
          repoSlug: "project-origin-a",
          recordId: "shared",
          namespace: "staging-agent-project-origin-a",
          verified: true,
          problems: [],
        },
      ],
    },
  }).join("\n");
  assert.match(withRecord, /agent query surfaced repo slug project-origin-a record id shared/);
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
  // Each label must come from the repo seeded with that kind, not from any
  // snippet anywhere in the report.
  assert.ok(report.seededRepos.length >= 3);
  for (const repo of report.seededRepos) {
    assert.ok(repo.namespace, `${repo.slug} has a project namespace`);
  }
  assert.deepEqual(
    adjacentKnowledgeRecordProblems(
      report.seededRepos,
      report.discoveries.flatMap((discovery) => discovery.members)
    ),
    []
  );
  // The flagless query must surface both knowledge kinds within 1 s and
  // identify every surfaced record by repo slug and record ID.
  assert.equal(report.checks.find((check) => check.name === "agent-recall-adjacent-repo")?.passed, true);
  assert.ok(report.agentQuery, "the wired-path evidence is in the report");
  assert.equal(report.agentQuery.status, 200);
  assert.ok(report.agentQuery.ms < LATENCY_BUDGET_MS, `${report.agentQuery.ms} ms is inside the budget`);
  assert.ok(report.agentQuery.adjacentMembers > 0, "at least one adjacent-repo record");
  assert.ok(report.agentQuery.slugs.length > 0, "source repo slugs surfaced");
  assert.ok(
    report.agentQuery.records.length >= report.agentQuery.adjacentMembers,
    "every surfaced record is in the output"
  );
  assert.ok(report.homeNamespace, "homeNamespace is recorded in the report");
  for (const record of report.agentQuery.records) {
    assert.ok(record.repoSlug, "surfaced record output includes its repo slug");
    assert.ok(record.recordId, "surfaced record output includes its record id");
  }
  assert.ok(
    report.agentQuery.records.some((record) => record.verified && record.knowledgeKind === BREAKTHROUGH_KNOWLEDGE_TAG),
    "surfaced records carry per-record know_fact attribution"
  );
  assert.ok(
    report.agentQuery.records.some((record) => record.verified && record.knowledgeKind === DEAD_END_KNOWLEDGE_TAG),
    "surfaced records carry per-record know_fail attribution"
  );
  for (const slug of report.agentQuery.slugs) {
    assert.match(slug, /project-origin-/, `${slug} is the source repo slug`);
  }
  assert.equal(report.checks.find((check) => check.name === "agent-recall-breakthrough-dead-end")?.passed, true);
  assert.ok(report.agentQuery.breakthroughMembers >= 1, "at least one live adjacent breakthrough record");
  assert.ok(report.agentQuery.deadEndMembers >= 1, "at least one live adjacent dead-end record");
  assert.ok(report.agentQuery.breakthroughSlugs.length >= 1, "the breakthrough source repo slug surfaced");
  assert.ok(report.agentQuery.deadEndSlugs.length >= 1, "the dead-end source repo slug surfaced");
  assert.ok(report.latencyMs.p50 < LATENCY_BUDGET_MS);
  assert.ok(report.latencyMs.p95 < LATENCY_BUDGET_MS);
  assert.ok(report.latencyMs.slowest < LATENCY_BUDGET_MS);
  assert.equal(report.latencyMs.warm.length, FUZZY_SAMPLE_COUNT);
  assert.equal(report.latencyMs.sampleCount, FUZZY_SAMPLE_COUNT);
  assert.equal(report.latencyMs.samples.length, FUZZY_SAMPLE_COUNT);
  assert.ok(report.latencyMs.samples.every((sample) => sample.status === 200 && sample.discoveries > 0));
  assert.ok(report.latencyMs.samples.every((sample) => STAGE.fuzzyQueries.includes(sample.query)));
});

test("adjacentKnowledgeRecordProblems binds members by namespace, not by content alone", () => {
  const repos = [{ slug: "forge-web", namespace: "ns-web", sharedMemory: "web shares the lesson." }];
  // Right content, right label, wrong namespace: it is not forge-web's record.
  const problems = adjacentKnowledgeRecordProblems(repos, [
    {
      namespace: "ns-docs",
      snippet: "Verified fact: web shares the lesson.\nEvidence for this verified fact: seen",
      verified: true,
    },
  ]).join("\n");
  assert.match(problems, /forge-web has no verified member carrying its seeded know_fact label/);
});

test("adjacentKnowledgeRecordProblems binds each label to the repo seeded with it", () => {
  const repos = [
    { slug: "forge-api", namespace: "ns-api", sharedMemory: "api stores the plain fact." },
    { slug: "forge-web", namespace: "ns-web", sharedMemory: "web shares the lesson." },
    { slug: "forge-docs", namespace: "ns-docs", sharedMemory: "docs records the lesson." },
  ];
  const swapped = [
    {
      namespace: "ns-web",
      snippet: "Ruled out: web shares the lesson.\nEvidence this is ruled out: seen",
      verified: true,
    },
    {
      namespace: "ns-docs",
      snippet: "Verified fact: docs records the lesson.\nEvidence for this verified fact: seen",
      verified: true,
    },
  ];
  const problems = adjacentKnowledgeRecordProblems(repos, swapped).join("\n");
  assert.match(problems, /forge-web has no verified member carrying its seeded know_fact label/);
  assert.match(problems, /forge-web returned a record labelled know_fail/);
  assert.match(problems, /forge-docs has no verified member carrying its seeded know_fail label/);
  assert.match(problems, /forge-docs returned a record labelled know_fact/);
  assert.deepEqual(
    adjacentKnowledgeRecordProblems(repos, [
      {
        namespace: "ns-web",
        snippet: "Verified fact: web shares the lesson.\nEvidence for this verified fact: seen",
        verified: true,
      },
      {
        namespace: "ns-docs",
        snippet: "Ruled out: docs records the lesson.\nEvidence this is ruled out: seen",
        verified: true,
      },
    ]),
    []
  );
});

test("the CI staging job writes the G19 verification artifact", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci-staging.yml", import.meta.url), "utf8");
  assert.match(workflow, /^ {2}ci-staging:/m);
  assert.ok(
    workflow.includes("types: [opened, synchronize, reopened, ready_for_review]"),
    "ready draft PRs run the job"
  );
  assert.ok(
    workflow.includes("cancel-in-progress: ${{ github.event_name == 'pull_request' }}"),
    "main-push runs are never cancelled"
  );
  assert.ok(
    workflow.includes(`./scripts/live-cross-repo-watercooler.sh --report ${G19_VERIFICATION_ARTIFACT_PATH}`),
    "the job invokes live-cross-repo-watercooler.sh with the G19 verification report path"
  );
  assert.ok(workflow.includes(`path: ${G19_VERIFICATION_ARTIFACT_PATH}`), "the job uploads that exact artifact");
});

// ---------------------------------------------------------------------------
// Scoped adjacent-repo discovery recall (#17607 G19)
// ---------------------------------------------------------------------------

const SCOPED_SEEDS = [
  {
    slug: "forge-api",
    project: "project-api",
    namespace: "project-api",
    sharedMemory: "The forge-api ingest pipeline retries failed webhook deliveries with exponential backoff.",
  },
  {
    slug: "forge-web",
    project: "project-web",
    namespace: "project-web",
    sharedMemory:
      "forge-web shares the ingest pipeline contract: failed webhook deliveries retry with exponential backoff.",
  },
  {
    slug: "forge-docs",
    project: "project-docs",
    namespace: "project-docs",
    sharedMemory:
      "forge-docs records that the ingest pipeline retries failed webhook deliveries with exponential backoff.",
  },
];

function scopedMember(namespace, sharedMemory) {
  return { project: namespace, namespace, path: `/memories/${namespace}.md`, snippet: sharedMemory, score: 0.9 };
}

/**
 * Every scope answers every query with one pattern grouping the other scopes'
 * shared memories, except the slugs in `omit` — those repos go unrecalled.
 * The pattern lists every project but returns at most four members.
 */
function scopedFixture(omit = [], seeds = SCOPED_SEEDS) {
  const responses = new Map();
  for (const seed of seeds) {
    const members = seeds
      .filter((other) => other.slug !== seed.slug && !omit.includes(other.slug))
      .map((other) => scopedMember(other.namespace, other.sharedMemory));
    responses.set(seed.slug, {
      patterns: [
        {
          sharedTerms: ["webhook", "backoff", "retry", "ingest"],
          projects: members.map((member) => member.namespace),
          touchesThisRecall: false,
          members: members.slice(0, 4),
        },
      ],
      projectsSeen: members.length,
    });
  }
  const contentByNamespace = new Map(seeds.map((seed) => [seed.namespace, seed.sharedMemory]));
  return {
    recall: async (scope) => responses.get(scope.slug) ?? null,
    readMemory: (namespace) => Promise.resolve(contentByNamespace.get(namespace) ?? null),
  };
}

test("the scoped recall queries are fuzzy phrasings quoted nowhere verbatim in the seeds", () => {
  assert.ok(SCOPED_RECALL_QUERIES.length >= MIN_QUERY_SCOPES, "at least as many seeded queries as required scopes");
  for (const query of SCOPED_RECALL_QUERIES) {
    for (const content of STAGE.sharedMemoryVariants) {
      assert.ok(
        !content.toLowerCase().includes(query.toLowerCase()),
        `the query is quoted verbatim by a seed: ${query}`
      );
    }
  }
});

test("assertScopedAdjacentRecall passes when every scoped response includes the other scopes' seeded memories", async () => {
  const fixture = scopedFixture();
  const asked = [];
  const outcome = await assertScopedAdjacentRecall(
    SCOPED_SEEDS,
    SCOPED_RECALL_QUERIES,
    async (scope, query) => {
      asked.push([scope.slug, query]);
      return fixture.recall(scope, query);
    },
    fixture.readMemory
  );
  assert.deepEqual(outcome.problems, []);
  assert.equal(outcome.pass, true);
  assert.deepEqual(outcome.foundAdjacentSlugs, ["forge-api", "forge-docs", "forge-web"]);
  // Every seeded query is asked from every scope: the set spans three distinct repo scopes.
  const askedScopes = new Set(asked.map(([slug]) => slug));
  assert.deepEqual([...askedScopes].sort(), ["forge-api", "forge-docs", "forge-web"]);
  assert.equal(asked.length, SCOPED_SEEDS.length * SCOPED_RECALL_QUERIES.length);
  const askedQueries = new Set(asked.map(([, query]) => query));
  assert.deepEqual([...askedQueries].sort(), [...SCOPED_RECALL_QUERIES].sort());
});

const SIX_SCOPED_SEEDS = STAGE.sharedMemoryVariants.map((sharedMemory, index) => ({
  slug: `forge-${index}`,
  project: `project-${index}`,
  namespace: `project-${index}`,
  sharedMemory,
}));

test("assertScopedAdjacentRecall verifies six repos across four-member responses", async () => {
  // Vary the ranking across queries so each repo is verified in at least one response.
  const first = scopedFixture([], SIX_SCOPED_SEEDS);
  const second = scopedFixture([], [...SIX_SCOPED_SEEDS].reverse());
  const queries = SCOPED_RECALL_QUERIES.slice(0, 2);
  const outcome = await assertScopedAdjacentRecall(
    SIX_SCOPED_SEEDS,
    queries,
    (scope, query) => (query === queries[0] ? first : second).recall(scope),
    first.readMemory
  );
  assert.deepEqual(outcome.problems, []);
  assert.equal(outcome.pass, true);
  assert.deepEqual(
    outcome.foundAdjacentSlugs,
    SIX_SCOPED_SEEDS.map(({ slug }) => slug)
  );
});

test("assertScopedAdjacentRecall requires stored evidence for every repo, not just project listings", async () => {
  const fixture = scopedFixture([], SIX_SCOPED_SEEDS);
  const outcome = await assertScopedAdjacentRecall(
    SIX_SCOPED_SEEDS,
    SCOPED_RECALL_QUERIES,
    fixture.recall,
    fixture.readMemory
  );
  assert.equal(outcome.pass, false);
  assert.deepEqual(outcome.problems, ["no verified adjacent-repo item(s) across scoped recalls for forge-5"]);
  assert.ok(!outcome.foundAdjacentSlugs.includes("forge-5"));
});

test("assertScopedAdjacentRecall rejects a response with fewer than four verified adjacent repos in a six-repo run", async () => {
  const fixture = scopedFixture([], SIX_SCOPED_SEEDS);
  const outcome = await assertScopedAdjacentRecall(
    SIX_SCOPED_SEEDS,
    SCOPED_RECALL_QUERIES,
    fixture.recall,
    (namespace) =>
      // Shares the pattern terms but is not the memory that was seeded.
      namespace === SIX_SCOPED_SEEDS[0].namespace ? Promise.resolve(`Ingest: ${LESSON}`) : fixture.readMemory(namespace)
  );
  assert.equal(outcome.pass, false);
  assert.match(outcome.problems[0], /expected 4 verified adjacent repos, found 3/);
});

test("assertScopedAdjacentRecall names the scope and adjacent repo whose expected item is missing", async () => {
  const fixture = scopedFixture(["forge-docs"]);
  const outcome = await assertScopedAdjacentRecall(
    SCOPED_SEEDS,
    [SCOPED_RECALL_QUERIES[0]],
    fixture.recall,
    fixture.readMemory
  );
  assert.equal(outcome.pass, false);
  const problems = outcome.problems.join("\n");
  assert.match(problems, /forge-docs/);
  assert.match(problems, /forge-api/);
  assert.match(problems, /forge-web/);
  // forge-docs is only an expected adjacent item when the query is asked from
  // one of the other scopes — its own scope never expects its own memory.
  assert.equal(outcome.problems.length, SCOPED_SEEDS.length - 1);
});

test("assertScopedAdjacentRecall refuses a seed set that cannot span two distinct repo scopes", async () => {
  const outcome = await assertScopedAdjacentRecall(
    SCOPED_SEEDS.slice(0, 1),
    SCOPED_RECALL_QUERIES,
    async () => null,
    () => Promise.resolve(null)
  );
  assert.equal(outcome.pass, false);
  assert.match(outcome.problems.join("\n"), new RegExp(`at least ${MIN_QUERY_SCOPES} distinct repo scopes`));
});
