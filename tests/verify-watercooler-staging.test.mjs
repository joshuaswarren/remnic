import assert from "node:assert/strict";
import test from "node:test";

import {
  LATENCY_BUDGET_MS,
  STAGE,
  redactKeyMaterial,
  renderReport,
  runWatercoolerStagingVerification,
  verifyDiscoveries,
} from "../scripts/verify-watercooler-staging.mjs";

/**
 * The staging harness for the cross-repo watercooler (G19). It is the only
 * proof that the feature works over HTTP against real repos: the unit tests
 * in remnic-core stub the all-readable search. These cases pin what the
 * harness calls a verified discovery, and then run it for real.
 */

const HOME = "project-home";
const LESSON = "Retry the webhook delivery with exponential backoff and a jitter cap";
const TERMS = ["backoff", "jitter", "webhook"];

function pattern(...namespaces) {
  return {
    sharedTerms: TERMS,
    projects: namespaces,
    touchesThisRecall: false,
    members: namespaces.map((namespace, index) => ({
      project: namespace,
      namespace,
      path: `/memories/${index}.md`,
      snippet: LESSON,
      score: 1 - index / 10,
    })),
  };
}

const storedLesson = async () => LESSON;

test("a pattern is verified when every member is stored in another repo and carries the shared terms", async () => {
  const [found] = await verifyDiscoveries(
    { patterns: [pattern("project-payments", "project-checkout")] },
    { home: HOME, readMemory: storedLesson }
  );
  assert.equal(found.verified, true);
  assert.deepEqual(found.members.map((member) => member.verified), [true, true]);
  const paths = [];
  await verifyDiscoveries({ patterns: [pattern("project-payments")] }, {
    home: HOME,
    readMemory: async (namespace, memoryPath) => {
      paths.push([namespace, memoryPath]);
      return LESSON;
    },
  });
  assert.deepEqual(paths, [["project-payments", "/memories/0.md"]]);
});

test("a home member, a missing memory, or text without the shared terms is not verified", async () => {
  const stored = new Map([
    ["/memories/1.md", LESSON],
    ["/memories/2.md", "The webhook signer rejects stale timestamps"],
  ]);
  const [found] = await verifyDiscoveries(
    { patterns: [pattern("project-home", "project-payments", "project-checkout")] },
    { home: HOME, readMemory: async (_namespace, memoryPath) => stored.get(memoryPath) ?? null }
  );
  assert.equal(found.verified, false);
  assert.deepEqual(
    found.members.map((member) => member.problems),
    [
      ["belongs to the home repo", "is not stored in its repo"],
      [],
      ["stored text carries fewer than 3 of the shared terms"],
    ]
  );
});

test("no patterns, or a watercooler that could not run, verify nothing", async () => {
  let reads = 0;
  const options = {
    home: HOME,
    readMemory: async () => {
      reads += 1;
      return LESSON;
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
      { patterns: [pattern("project-payments", "project-checkout")], unavailable: "the search took longer than 3000 ms" },
      options
    ),
    []
  );
  assert.equal(reads, 0);
});

test("a pattern with no members verifies nothing, so an empty list cannot be a span", async () => {
  const empty = { ...pattern("project-payments", "project-checkout"), members: [] };
  const [found] = await verifyDiscoveries({ patterns: [empty] }, { home: HOME, readMemory: storedLesson });
  assert.equal(found.verified, false);
});

test("an error message reaches the log without the api-key material it carries", () => {
  const redacted = redactKeyMaterial(
    'invalid openaiApiKey=sk-abcdefghijklmnopqrstuvwxyz and localLlmApiKey: "hunter2", plus sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ bare'
  );
  assert.equal(redacted, "invalid openaiApiKey=[redacted] and localLlmApiKey=[redacted] plus [redacted] bare");
  assert.equal(redactKeyMaterial("the search index sync did not complete"), "the search index sync did not complete");
});

test("the stage seeds three adjacent repos beside the home repo, and the query is fuzzy", () => {
  assert.ok(STAGE.adjacent.length >= 3, "at least three adjacent repos");
  assert.ok(!STAGE.adjacent.includes(STAGE.home));
  assert.deepEqual(
    [...new Set(STAGE.seeds.map((seed) => seed.namespace))].sort(),
    [STAGE.home, ...STAGE.adjacent].sort()
  );
  const query = STAGE.query.toLowerCase();
  for (const seed of STAGE.seeds) {
    const content = seed.content.toLowerCase();
    assert.ok(!content.includes(query), `the query is quoted verbatim by ${seed.namespace}`);
    assert.ok(!query.includes(content), `a seed is quoted verbatim by the query: ${seed.content}`);
  }
});

test("the report logs each verified discovery and the latency against the budget", () => {
  const lines = renderReport({
    ok: true,
    repos: [HOME, ...STAGE.adjacent],
    seededMemories: 7,
    query: STAGE.query,
    projectsSeen: 3,
    discoveries: [
      { ...pattern("project-checkout", "project-payments"), verified: true },
    ],
    latencyMs: { cold: 113, warm: [17, 13, 12, 11, 12], p50: 12 },
    failures: [],
  }).join("\n");
  assert.match(lines, /seeded 4 repos \(home \+ 3 adjacent\) with 7 memories/);
  assert.match(lines, /fuzzy query from project-home: "failing webhook deliveries under load"/);
  assert.match(lines, /discovery 1: project-checkout, project-payments — terms backoff, jitter, webhook — verified/);
  assert.match(lines, /project-checkout 1\.00 "Retry the webhook delivery with exponential backoff and a jitter cap"/);
  assert.match(lines, /latency cold 113 ms, warm p50 12 ms \(max 17 ms\) against the 1000 ms budget/);
  assert.match(lines, /PASS/);
  const failed = renderReport({
    ok: false,
    repos: [HOME],
    seededMemories: 1,
    query: STAGE.query,
    projectsSeen: 0,
    discoveries: [],
    latencyMs: { cold: 1200, warm: [1200], p50: 1200 },
    failures: ["no verified pattern spans all 3 adjacent repos"],
  }).join("\n");
  assert.match(failed, /FAIL\n {2}no verified pattern spans all 3 adjacent repos/);
  assert.doesNotMatch(failed, /PASS/);
});

test("staging: a fuzzy watercooler recall finds verified adjacent-repo discoveries in under a second", async () => {
  const report = await runWatercoolerStagingVerification();
  assert.deepEqual(report.failures, []);
  assert.equal(report.ok, true);
  assert.equal(report.projectsSeen, STAGE.adjacent.length);
  const crossRepo = report.discoveries.filter(
    (discovery) =>
      discovery.verified &&
      new Set(discovery.members.filter((member) => member.verified).map((member) => member.namespace)).size
        >= STAGE.adjacent.length
  );
  assert.ok(crossRepo.length >= 1, "a verified pattern spanning all three adjacent repos");
  for (const discovery of crossRepo) {
    assert.ok(discovery.touchesThisRecall === false);
    for (const member of discovery.members) {
      assert.ok(STAGE.adjacent.includes(member.project), `${member.project} is an adjacent repo`);
    }
  }
  assert.ok(report.latencyMs.p50 < LATENCY_BUDGET_MS);
  assert.equal(report.latencyMs.warm.length, 5);
});
