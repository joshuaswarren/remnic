import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { z } from "zod";

import { getOperation } from "./access-boundary.js";
import type { RecallRequest } from "./access-schema.js";
import { type EngramAccessRecallResponse, EngramAccessService } from "./access-service.js";
import { TOKEN_CAPABILITIES_VERSION, tokenCapabilityStore } from "./access-token-capabilities.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import { recallRequestAllowsFastPath } from "./recall-fast-path.js";
import "./access-operations.js";
import {
  RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM,
  RECALL_HOLDOUT_RETIRE_THRESHOLD,
  type RecallHoldoutCandidate,
  RecallHoldoutLedger,
  type RecallHoldoutMemoryView,
  type RecallHoldoutStorage,
  decideRecallHoldoutDemotion,
  evaluateRecallHoldout,
  parseRecallHoldoutRate,
  planRecallHoldout,
  recallHoldoutBucket,
  recallHoldoutLedgerFor,
  settleRecallHoldoutOutcome,
} from "./recall-holdout.js";
import {
  WATERCOOLER_SEARCH_LIMIT,
  type WatercoolerDiscovery,
  type WatercoolerHit,
  discoverWatercoolerPatterns,
  runWatercoolerDiscovery,
  watercoolerProjectKey,
  watercoolerTerms,
} from "./watercooler-recall.js";

/**
 * PAWL counterfactual recall holdout (Workbook #363) and the agentic
 * watercooler (G27). Both are per-call opt-ins on `recall`; these cases pin
 * that neither does anything unless asked, and what each does when asked.
 */

async function withMemoryDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-holdout-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const RATE = 0.15;

function fact(id: string, namespace?: string): RecallHoldoutCandidate {
  const memory: RecallHoldoutCandidate = { id, category: "fact" };
  if (namespace) memory.namespace = namespace;
  return memory;
}

/** The `index`-th session key whose bucket puts `memory` in the wanted arm at `RATE`. */
function sessionInArm(
  memory: Pick<RecallHoldoutCandidate, "id" | "namespace">,
  arm: "injected" | "withheld",
  index = 0
): string {
  let found = 0;
  for (let i = 0; i < 100_000; i += 1) {
    const sessionKey = `${arm}-session-${i}`;
    const withheld = recallHoldoutBucket(sessionKey, memory.id, memory.namespace) < RATE;
    if (withheld !== (arm === "withheld")) continue;
    if (found === index) return sessionKey;
    found += 1;
  }
  throw new Error("no session key found");
}

// ---------------------------------------------------------------------------
// PAWL: rate, assignment
// ---------------------------------------------------------------------------

test("holdoutRate is off when absent and refused outside 0.10 to 0.15", () => {
  assert.equal(parseRecallHoldoutRate(undefined), undefined);
  assert.equal(parseRecallHoldoutRate(null), undefined);
  for (const ok of [0.1, 0.125, 0.15]) assert.equal(parseRecallHoldoutRate(ok), ok);
  for (const bad of [0, 0.09, 0.0999, 0.1501, 0.16, 1, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => parseRecallHoldoutRate(bad), RangeError, `accepted ${String(bad)}`);
  }
});

test("the bucket of a session and memory is stable, in [0, 1), and differs by session and namespace", () => {
  const a = recallHoldoutBucket("session-a", "fact-1");
  assert.equal(recallHoldoutBucket("session-a", "fact-1"), a);
  assert.ok(a >= 0 && a < 1);
  assert.notEqual(recallHoldoutBucket("session-b", "fact-1"), a);
  assert.notEqual(recallHoldoutBucket("session-a", "fact-1", "project-x"), a);
  // The parts are joined unambiguously: moving a character between them moves the bucket.
  assert.notEqual(recallHoldoutBucket("ab", "c"), recallHoldoutBucket("a", "bc"));
});

test("nothing is withheld without a rate or without a session", () => {
  const results = [fact("fact-1"), fact("fact-2"), fact("fact-3")];
  for (const options of [
    { sessionKey: "session-a", rate: undefined },
    { sessionKey: undefined, rate: 0.15 },
    { sessionKey: "   ", rate: 0.15 },
  ]) {
    const plan = planRecallHoldout(results, { ...options, isInjectable: () => true });
    assert.deepEqual(plan.kept, results);
    assert.deepEqual(plan.withheld, []);
    assert.deepEqual(plan.injected, []);
  }
});

test("the withheld share follows the rate", () => {
  const results = Array.from({ length: 4000 }, (_, i) => fact(`fact-${i}`));
  for (const [rate, low, high] of [
    [0.1, 0.08, 0.12],
    [0.15, 0.13, 0.17],
  ] as const) {
    const plan = planRecallHoldout(results, { sessionKey: "session-a", rate, isInjectable: () => true });
    const share = plan.withheld.length / results.length;
    assert.ok(share > low && share < high, `rate ${rate} withheld ${share}`);
    assert.equal(plan.withheld.length + plan.injected.length, results.length);
    assert.equal(plan.kept.length, plan.injected.length);
  }
});

test("only injectable facts take part, and the kept results keep their order", () => {
  const withheldFact = "fact-held";
  const sessionKey = sessionInArm({ id: withheldFact }, "withheld");
  const results = [
    { id: "pref-1", category: "preference" },
    { id: withheldFact, category: "fact" },
    { id: "correction-1", category: "correction" },
    // Same id, other categories: never withheld, whatever the bucket says.
    { id: withheldFact, category: "procedure" },
    { id: withheldFact, category: "decision" },
    { id: "constructor", category: "constructor" },
  ];
  const plan = planRecallHoldout(results, { sessionKey, rate: RATE, isInjectable: () => true });
  assert.deepEqual(plan.withheld, [results[1]]);
  assert.deepEqual(plan.kept, [results[0], results[2], results[3], results[4], results[5]]);
  assert.deepEqual(plan.injected, []);

  // A fact with no row in the injected context was not going to reach the model.
  const unrendered = planRecallHoldout(results, { sessionKey, rate: RATE, isInjectable: () => false });
  assert.deepEqual(unrendered.kept, results);
  assert.deepEqual(unrendered.withheld, []);
  assert.deepEqual(unrendered.injected, []);
});

test("a session keeps one arm per memory across its recalls", () => {
  const results = Array.from({ length: 200 }, (_, i) => fact(`fact-${i}`));
  const first = planRecallHoldout(results, { sessionKey: "session-a", rate: 0.15, isInjectable: () => true });
  const again = planRecallHoldout([...results].reverse(), {
    sessionKey: " session-a ",
    rate: 0.15,
    isInjectable: () => true,
  });
  assert.ok(first.withheld.length > 0);
  assert.deepEqual(new Set(again.withheld.map((r) => r.id)), new Set(first.withheld.map((r) => r.id)));
});

// ---------------------------------------------------------------------------
// PAWL: verdict and demotion rule
// ---------------------------------------------------------------------------

test("a memory is judged only when both arms have enough outcomes", () => {
  const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;
  const short = evaluateRecallHoldout({
    injected: { success: n, failure: 0 },
    withheld: { success: 0, failure: n - 1 },
  });
  assert.equal(short.status, "insufficient");
  assert.equal(short.lift, null);
  assert.equal(
    evaluateRecallHoldout({ injected: { success: n - 1, failure: 0 }, withheld: { success: 0, failure: n } }).status,
    "insufficient"
  );

  const helps = evaluateRecallHoldout({ injected: { success: n, failure: 0 }, withheld: { success: 0, failure: n } });
  assert.equal(helps.status, "positive");
  assert.ok(helps.lift !== null && helps.lift > 0);
  assert.equal(helps.injectedSamples, n);
  assert.equal(helps.withheldSamples, n);

  // No measured difference is not a positive outcome.
  const same = evaluateRecallHoldout({ injected: { success: 6, failure: 2 }, withheld: { success: 6, failure: 2 } });
  assert.equal(same.status, "non_positive");
  assert.equal(same.lift, 0);

  const hurts = evaluateRecallHoldout({ injected: { success: 2, failure: 6 }, withheld: { success: 7, failure: 1 } });
  assert.equal(hurts.status, "non_positive");
  assert.ok(hurts.lift !== null && hurts.lift < 0);
});

test("only a non-positive verdict on an unprotected active fact demotes", () => {
  const nonPositive = evaluateRecallHoldout({
    injected: { success: 2, failure: 6 },
    withheld: { success: 7, failure: 1 },
  });
  const positive = evaluateRecallHoldout({
    injected: { success: 8, failure: 0 },
    withheld: { success: 0, failure: 8 },
  });
  const insufficient = evaluateRecallHoldout({
    injected: { success: 1, failure: 0 },
    withheld: { success: 0, failure: 1 },
  });
  const active: RecallHoldoutMemoryView = { category: "fact", lifecycleState: "active" };

  assert.equal(decideRecallHoldoutDemotion(nonPositive, active), "demote");
  assert.equal(decideRecallHoldoutDemotion(nonPositive, { category: "fact" }), "demote");
  assert.equal(decideRecallHoldoutDemotion(positive, active), "positive_lift");
  assert.equal(decideRecallHoldoutDemotion(insufficient, active), "insufficient_samples");
  assert.equal(decideRecallHoldoutDemotion(nonPositive, { ...active, category: "preference" }), "ineligible_category");
  assert.equal(decideRecallHoldoutDemotion(nonPositive, { ...active, policyClass: "protected" }), "protected");
  assert.equal(
    decideRecallHoldoutDemotion(nonPositive, { ...active, verificationState: "user_confirmed" }),
    "user_confirmed"
  );
  for (const demoted of [{ lifecycleState: "stale" }, { lifecycleState: "archived" }, { status: "archived" }]) {
    assert.equal(decideRecallHoldoutDemotion(nonPositive, { ...active, ...demoted }), "already_demoted");
  }
});

// ---------------------------------------------------------------------------
// PAWL: ledger
// ---------------------------------------------------------------------------

test("one outcome is credited once to every memory of both arms", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    await ledger.recordAssignment({
      sessionKey: "session-a",
      injected: [fact("fact-in")],
      withheld: [fact("fact-out", "project-x")],
    });
    assert.equal(await ledger.statsFor("fact-in"), null, "no outcome yet");

    const touched = await ledger.settleSession(" session-a ", "success");
    assert.deepEqual(touched.map((s) => s.memoryId).sort(), ["fact-in", "fact-out"]);
    assert.deepEqual((await ledger.statsFor("fact-in"))?.injected, { success: 1, failure: 0 });
    assert.deepEqual((await ledger.statsFor("fact-in"))?.withheld, { success: 0, failure: 0 });
    assert.deepEqual((await ledger.statsFor("fact-out", "project-x"))?.withheld, { success: 1, failure: 0 });
    assert.equal(await ledger.statsFor("fact-out"), null, "counts are per namespace");

    // The session is settled: a second report for it credits nothing.
    assert.deepEqual(await ledger.settleSession("session-a", "failure"), []);
    assert.deepEqual((await ledger.statsFor("fact-in"))?.injected, { success: 1, failure: 0 });
    assert.deepEqual(await ledger.settleSession("never-seen", "success"), []);
    assert.deepEqual(await ledger.settleSession("", "success"), []);
  });
});

test("a memory keeps its first arm in a session, and an empty assignment writes nothing", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    await ledger.recordAssignment({ sessionKey: "session-a", injected: [], withheld: [] });
    await assert.rejects(readFile(path.join(dir, "state", "recall_holdout.json"), "utf-8"), { code: "ENOENT" });

    await ledger.recordAssignment({ sessionKey: "session-a", injected: [], withheld: [fact("fact-1")] });
    await ledger.recordAssignment({
      sessionKey: "session-a",
      injected: [fact("fact-1"), fact("fact-2")],
      withheld: [],
    });
    await ledger.settleSession("session-a", "failure");
    assert.deepEqual((await ledger.statsFor("fact-1"))?.withheld, { success: 0, failure: 1 });
    assert.deepEqual((await ledger.statsFor("fact-1"))?.injected, { success: 0, failure: 0 });
    assert.deepEqual((await ledger.statsFor("fact-2"))?.injected, { success: 0, failure: 1 });
  });
});

test("the ledger survives a restart and drops rows that do not parse", async () => {
  await withMemoryDir(async (dir) => {
    const first = new RecallHoldoutLedger(dir);
    await first.recordAssignment({ sessionKey: "session-a", injected: [fact("fact-1")], withheld: [] });
    await first.recordAssignment({ sessionKey: "session-b", injected: [], withheld: [fact("fact-1")] });
    await first.settleSession("session-a", "success");

    const second = new RecallHoldoutLedger(dir);
    assert.deepEqual((await second.statsFor("fact-1"))?.injected, { success: 1, failure: 0 });
    // session-b was still pending when the first instance went away.
    assert.equal((await second.settleSession("session-b", "failure")).length, 1);
    assert.deepEqual((await second.statsFor("fact-1"))?.withheld, { success: 0, failure: 1 });

    const statePath = path.join(dir, "state", "recall_holdout.json");
    const state = JSON.parse(await readFile(statePath, "utf-8"));
    assert.equal(state.version, 1);
    state.stats.push({
      memoryId: "bad-count",
      injected: { success: -1, failure: 0 },
      withheld: { success: 0, failure: 0 },
    });
    state.stats.push({ memoryId: "bad-shape", injected: null, withheld: { success: 0, failure: 0 } });
    state.pending.push({
      sessionKey: "session-c",
      at: "",
      assignments: [
        { id: "fact-9", arm: "sideways" },
        { id: "fact-8", arm: "withheld" },
      ],
    });
    await writeFile(statePath, JSON.stringify(state));
    const third = new RecallHoldoutLedger(dir);
    assert.equal(await third.statsFor("bad-count"), null);
    assert.equal(await third.statsFor("bad-shape"), null);
    assert.deepEqual(
      (await third.settleSession("session-c", "success")).map((s) => s.memoryId),
      ["fact-8"]
    );

    for (const junk of ["not json", JSON.stringify({ version: 2, stats: state.stats }), "[]", "null"]) {
      await writeFile(statePath, junk);
      assert.equal(await new RecallHoldoutLedger(dir).statsFor("fact-1"), null, junk.slice(0, 12));
    }
  });
});

test("the oldest pending session is dropped past the cap, and one process shares a ledger per directory", async () => {
  await withMemoryDir(async (dir) => {
    // No file is needed to see the cap; an in-memory writer spares 201 synced writes.
    const ledger = new RecallHoldoutLedger(dir, { writeStateFile: async () => undefined });
    for (let i = 0; i < 201; i += 1) {
      await ledger.recordAssignment({ sessionKey: `session-${i}`, injected: [fact("fact-1")], withheld: [] });
    }
    assert.deepEqual(await ledger.settleSession("session-0", "success"), []);
    assert.equal((await ledger.settleSession("session-200", "success")).length, 1);

    await mkdir(path.join(dir, "nested"), { recursive: true });
    assert.equal(recallHoldoutLedgerFor(dir), recallHoldoutLedgerFor(path.join(dir, "nested", "..")));
    assert.notEqual(recallHoldoutLedgerFor(dir), recallHoldoutLedgerFor(path.join(dir, "nested")));
  });
});

// ---------------------------------------------------------------------------
// PAWL: outcome settlement and demotion
// ---------------------------------------------------------------------------

interface FakeStorage extends RecallHoldoutStorage {
  writes: Array<{ id: string; patch: { lifecycleState: "stale"; updated: string } }>;
  reads: string[];
}

function fakeStorage(memories: Record<string, RecallHoldoutMemoryView>): FakeStorage {
  const writes: FakeStorage["writes"] = [];
  const reads: string[] = [];
  return {
    writes,
    reads,
    async getMemoryById(id) {
      reads.push(id);
      const frontmatter = Object.hasOwn(memories, id) ? memories[id] : undefined;
      return frontmatter ? { frontmatter } : null;
    },
    async updateMemoryFrontmatter(id, patch) {
      const current = Object.hasOwn(memories, id) ? memories[id] : undefined;
      if (!current) return false;
      writes.push({ id, patch });
      memories[id] = { ...current, lifecycleState: patch.lifecycleState };
      return true;
    },
  };
}

/** The structured retirement log row the gate appends on every demotion. */
const retirementRowSchema = z.object({
  timestamp: z.string(),
  skill_id: z.string(),
  eval_score: z.number(),
  threshold: z.number(),
  action: z.literal("retire"),
  namespace: z.string().optional(),
});

/** Drive `sessions` holdout recalls of one memory through the plan, the ledger and the outcome path. */
async function runSessions(options: {
  ledger: RecallHoldoutLedger;
  storage: RecallHoldoutStorage;
  memory: RecallHoldoutCandidate;
  arm: "injected" | "withheld";
  outcome: "success" | "failure";
  sessions: number;
}): Promise<string[]> {
  const demoted: string[] = [];
  for (let i = 0; i < options.sessions; i += 1) {
    const sessionKey = sessionInArm(options.memory, options.arm, i);
    const plan = planRecallHoldout([options.memory], { sessionKey, rate: RATE, isInjectable: () => true });
    assert.equal(plan[options.arm].length, 1, `${sessionKey} landed in the wrong arm`);
    await options.ledger.recordAssignment({ sessionKey, injected: plan.injected, withheld: plan.withheld });
    const settlement = await settleRecallHoldoutOutcome({
      ledger: options.ledger,
      sessionKey,
      outcome: options.outcome,
      namespace: "default",
      storage: options.storage,
      now: () => new Date("2026-12-24T12:00:00.000Z"),
    });
    assert.equal(settlement.settled, 1);
    demoted.push(...settlement.demoted);
  }
  return demoted;
}

test("a fact that does no better injected than withheld is demoted to stale, once", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    const storage = fakeStorage({ "fact-1": { category: "fact", lifecycleState: "active" } });
    const memory = fact("fact-1");
    const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;

    // Sessions that had the memory fail; sessions that did not have it succeed.
    assert.deepEqual(
      await runSessions({ ledger, storage, memory, arm: "injected", outcome: "failure", sessions: n }),
      []
    );
    assert.deepEqual(
      await runSessions({ ledger, storage, memory, arm: "withheld", outcome: "success", sessions: n - 1 }),
      [],
      "one outcome short of a verdict"
    );
    assert.deepEqual(storage.writes, []);

    const demoted = await runSessions({ ledger, storage, memory, arm: "withheld", outcome: "success", sessions: n });
    assert.deepEqual(demoted, ["fact-1"], "demoted by the outcome that completes the withheld arm, and not again");
    assert.deepEqual(storage.writes, [
      { id: "fact-1", patch: { lifecycleState: "stale", updated: "2026-12-24T12:00:00.000Z" } },
    ]);
    const records = await ledger.demotionRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.memoryId, "fact-1");
    assert.ok((records[0]?.lift ?? 0) < 0);
    assert.deepEqual(records[0]?.injected, { success: 0, failure: n });
  });
});

test("each demotion appends a structured retirement log row (timestamp, skill_id, eval_score, threshold, action=retire)", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    const storage = fakeStorage({
      "fact-regress": { category: "fact", lifecycleState: "active" },
      "fact-good": { category: "fact", lifecycleState: "active" },
      "fact-ns": { category: "fact", lifecycleState: "active" },
    });
    const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;

    // Seed the regression: the fact does harm injected and helps withheld.
    await runSessions({
      ledger,
      storage,
      memory: fact("fact-regress"),
      arm: "injected",
      outcome: "failure",
      sessions: n,
    });
    await runSessions({
      ledger,
      storage,
      memory: fact("fact-regress"),
      arm: "withheld",
      outcome: "success",
      sessions: n,
    });
    // The same regression recorded under the outcome call's namespace.
    await runSessions({
      ledger,
      storage,
      memory: fact("fact-ns", "default"),
      arm: "injected",
      outcome: "failure",
      sessions: n,
    });
    await runSessions({
      ledger,
      storage,
      memory: fact("fact-ns", "default"),
      arm: "withheld",
      outcome: "success",
      sessions: n,
    });
    // A fact the gate must keep: it helps injected and hurts withheld.
    await runSessions({ ledger, storage, memory: fact("fact-good"), arm: "injected", outcome: "success", sessions: n });
    await runSessions({ ledger, storage, memory: fact("fact-good"), arm: "withheld", outcome: "failure", sessions: n });
    assert.deepEqual(
      storage.writes.map((write) => write.id).sort(),
      ["fact-ns", "fact-regress"],
      "only the regressed facts are retired"
    );

    const logPath = path.join(dir, "state", "recall_holdout_retirements.jsonl");
    const rows = (await readFile(logPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => retirementRowSchema.parse(JSON.parse(line)));
    assert.equal(rows.length, 2, "one log row per retirement, and none for the fact that helps");
    const row = rows.find((entry) => entry.skill_id === "fact-regress");
    const namespaced = rows.find((entry) => entry.skill_id === "fact-ns");
    assert.ok(row, "the retirement log row for the plain fact exists");
    assert.ok(namespaced, "the retirement log row for the namespaced fact exists");
    assert.equal(row.action, "retire");
    assert.equal(row.timestamp, "2026-12-24T12:00:00.000Z");
    assert.equal(row.threshold, RECALL_HOLDOUT_RETIRE_THRESHOLD);
    assert.equal(row.namespace, undefined, "the plain fixture has no namespace");
    // The logged score must be the lift itself, not the threshold: compute
    // the expected lift from the same counts the gate judged.
    const regressStats = await ledger.statsFor("fact-regress");
    assert.ok(regressStats, "the judged counts exist");
    assert.equal(row.eval_score, evaluateRecallHoldout(regressStats).lift);
    assert.equal(namespaced.action, "retire");
    assert.equal(namespaced.namespace, "default", "the row carries the memory's namespace");
    const namespacedStats = await ledger.statsFor("fact-ns", "default");
    assert.ok(namespacedStats, "the namespaced counts exist");
    assert.equal(namespaced.eval_score, evaluateRecallHoldout(namespacedStats).lift);
  });
});

test("an incomplete tail row is isolated, never joined to the next append", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    const logPath = path.join(dir, "state", "recall_holdout_retirements.jsonl");
    await mkdir(path.join(dir, "state"), { recursive: true });
    // A rejected append can leave a row without its newline.
    await writeFile(logPath, '{"skill_id":"torn","timestamp":"2026-12-24T11:00:00.000Z"', "utf-8");

    await ledger.recordRetirementLog({
      timestamp: "2026-12-24T12:00:00.000Z",
      skill_id: "fact-1",
      eval_score: -0.4,
      threshold: RECALL_HOLDOUT_RETIRE_THRESHOLD,
      action: "retire",
    });

    const lines = (await readFile(logPath, "utf-8")).split("\n");
    assert.equal(lines.length, 3, "torn tail on its own line, new row after it, trailing newline");
    const torn = lines[0];
    assert.ok(torn, "the torn row is kept");
    assert.match(torn, /^\{"skill_id":"torn"/);
    const row = retirementRowSchema.parse(JSON.parse(lines[1]));
    assert.equal(row.skill_id, "fact-1");
    assert.equal(lines[2], "", "the file ends with a newline");
  });
});

test("a failed history flush still attempts the retirement log append", async () => {
  await withMemoryDir(async (dir) => {
    // The demotion-history flush is the write whose content carries a lift.
    const ledger = new RecallHoldoutLedger(dir, {
      writeStateFile: async (_filePath, content) => {
        if (content.includes('"lift"')) throw new Error("flush failed");
      },
    });
    const storage = fakeStorage({ "fact-1": { category: "fact", lifecycleState: "active" } });
    const memory = fact("fact-1");
    const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;

    // Seed the regression through the failing writer: assignments flush fine,
    // the demotion-history flush at the verdict does not.
    await runSessions({ ledger, storage, memory, arm: "injected", outcome: "failure", sessions: n });
    await runSessions({ ledger, storage, memory, arm: "withheld", outcome: "success", sessions: n - 1 });
    const sessionKey = sessionInArm(memory, "withheld", n - 1);
    const plan = planRecallHoldout([memory], { sessionKey, rate: RATE, isInjectable: () => true });
    await ledger.recordAssignment({ sessionKey, injected: plan.injected, withheld: plan.withheld });
    const settlement = settleRecallHoldoutOutcome({
      ledger,
      sessionKey,
      outcome: "success",
      namespace: "default",
      storage,
      now: () => new Date("2026-12-24T12:00:00.000Z"),
    });
    await assert.rejects(settlement, /flush failed/, "the history-flush failure still propagates");

    assert.deepEqual(storage.writes, [
      { id: "fact-1", patch: { lifecycleState: "stale", updated: "2026-12-24T12:00:00.000Z" } },
    ]);
    const logPath = path.join(dir, "state", "recall_holdout_retirements.jsonl");
    const rows = (await readFile(logPath, "utf-8"))
      .trim()
      .split("\n")
      .map((line) => retirementRowSchema.parse(JSON.parse(line)));
    assert.equal(rows.length, 1, "the committed retirement still gets its audit row");
    const row = rows[0];
    assert.ok(row, "the audit row exists");
    assert.equal(row.skill_id, "fact-1");
  });
});

test("a fact that helps is left alone", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    const storage = fakeStorage({ "fact-1": { category: "fact", lifecycleState: "active" } });
    const memory = fact("fact-1");
    const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;
    await runSessions({ ledger, storage, memory, arm: "injected", outcome: "success", sessions: n });
    await runSessions({ ledger, storage, memory, arm: "withheld", outcome: "failure", sessions: n + 2 });
    assert.deepEqual(storage.writes, []);
    assert.deepEqual(storage.reads, [], "a memory with no verdict against it is not even read");
    assert.deepEqual(await ledger.demotionRecords(), []);
  });
});

test("protected, confirmed, missing and other-namespace memories are never written", async () => {
  const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;
  const cases: Array<{ name: string; view?: RecallHoldoutMemoryView; memory: RecallHoldoutCandidate }> = [
    { name: "protected", view: { category: "fact", policyClass: "protected" }, memory: fact("fact-1") },
    { name: "user confirmed", view: { category: "fact", verificationState: "user_confirmed" }, memory: fact("fact-1") },
    { name: "recategorised", view: { category: "decision" }, memory: fact("fact-1") },
    { name: "missing", memory: fact("fact-1") },
    // Recorded under a namespace the outcome call was not authorized to write.
    { name: "other namespace", view: { category: "fact" }, memory: fact("fact-1", "project-other") },
  ];
  for (const { name, view, memory } of cases) {
    await withMemoryDir(async (dir) => {
      const ledger = new RecallHoldoutLedger(dir);
      const storage = fakeStorage(view ? { "fact-1": view } : {});
      await runSessions({ ledger, storage, memory, arm: "injected", outcome: "failure", sessions: n });
      const demoted = await runSessions({ ledger, storage, memory, arm: "withheld", outcome: "success", sessions: n });
      assert.deepEqual(demoted, [], name);
      assert.deepEqual(storage.writes, [], name);
      assert.deepEqual(await ledger.demotionRecords(), [], name);
      const stats = await ledger.statsFor(memory.id, memory.namespace);
      assert.ok(stats, name);
      assert.equal(
        evaluateRecallHoldout(stats).status,
        "non_positive",
        `${name}: the verdict stands, only the write is refused`
      );
    });
  }
});

test("an outcome with no session, or for a session with no holdout, changes nothing", async () => {
  await withMemoryDir(async (dir) => {
    const ledger = new RecallHoldoutLedger(dir);
    const storage = fakeStorage({ "fact-1": { category: "fact" } });
    for (const sessionKey of [undefined, "", "  ", "session-without-holdout"]) {
      assert.deepEqual(
        await settleRecallHoldoutOutcome({ ledger, sessionKey, outcome: "failure", namespace: "default", storage }),
        { settled: 0, demoted: [] }
      );
    }
    assert.deepEqual(storage.writes, []);
    await assert.rejects(readFile(path.join(dir, "state", "recall_holdout.json"), "utf-8"), { code: "ENOENT" });
  });
});

// ---------------------------------------------------------------------------
// Both, end to end through the access service
// ---------------------------------------------------------------------------

/** Run the registered `recall` operation, the entry MCP and HTTP share. */
async function recallThroughOperation(
  service: EngramAccessService,
  input: RecallRequest,
  authenticatedPrincipal?: string
): Promise<EngramAccessRecallResponse & { watercooler?: WatercoolerDiscovery }> {
  const operation = getOperation("recall");
  assert.ok(operation, "the recall operation is registered");
  const outcome = await operation.run(input, { service, authenticatedPrincipal });
  // SAFETY: the recall operation resolves to `{ result }` holding the recall response, plus `watercooler` when asked.
  const payload = outcome as { result: EngramAccessRecallResponse & { watercooler?: WatercoolerDiscovery } };
  return payload.result;
}

test("an opted-in recall is never served from the HTTP response cache", () => {
  // That cache is keyed without the session and without the caller's token.
  for (const namespacesEnabled of [false, true]) {
    const plain: RecallRequest = { query: "q", namespace: "default" };
    assert.equal(recallRequestAllowsFastPath(plain, namespacesEnabled), true);
    assert.equal(recallRequestAllowsFastPath({ ...plain, watercooler: false }, namespacesEnabled), true);
    assert.equal(recallRequestAllowsFastPath({ ...plain, holdoutRate: 0.1 }, namespacesEnabled), false);
    assert.equal(recallRequestAllowsFastPath({ ...plain, watercooler: true }, namespacesEnabled), false);
    // G19: a deployment that wires the watercooler into every recall never
    // serves one from the shared cache either — the field is per caller.
    assert.equal(recallRequestAllowsFastPath(plain, namespacesEnabled, true), false);
    assert.equal(recallRequestAllowsFastPath(plain, namespacesEnabled, false), true);
  }
});

test("the config-enabled watercooler runs on a plain agent recall (G19)", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-watercooler-config-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: memoryDir,
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      recallBudgetChars: 4000,
      watercoolerRecallEnabled: true,
      // The all-readable search behind the watercooler needs namespace support.
      namespacesEnabled: true,
      namespacePolicies: [{ name: "default", readPrincipals: ["alice"], writePrincipals: ["alice"] }],
    })
  );
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  await orchestrator.storage.writeMemory(
    "fact",
    "Retry the webhook delivery with exponential backoff; the scheduler caps attempts at five.",
    { tags: ["lessons"] }
  );
  const service = new EngramAccessService(orchestrator);

  // No per-call flag: the deployment's config runs the discovery anyway.
  const wired = await recallThroughOperation(
    service,
    { query: "webhook delivery retries", sessionKey: "g19-config", mode: "full" },
    "alice"
  );
  assert.equal(Object.hasOwn(wired, "watercooler"), true);
  assert.equal(wired.watercooler?.unavailable, undefined);
  assert.deepEqual(wired.watercooler?.patterns, []);

  // The live operation returns the adjacent projects the merged discovery
  // primitive finds, each with its source project slug.
  service.memorySearch = async (request) => ({
    query: request.query,
    results: [
      {
        path: "/memories/alpha.md",
        namespace: "project-alpha",
        score: 0.9,
        snippet: "Retry the webhook delivery with exponential backoff and a jitter cap",
      },
      {
        path: "/memories/beta.md",
        namespace: "project-beta",
        score: 0.8,
        snippet: "Webhook delivery retries use exponential backoff with jitter",
      },
    ],
    count: 2,
    scope: "all",
    inventoryComplete: true,
  });
  const adjacent = await recallThroughOperation(
    service,
    { query: "webhook delivery retries", sessionKey: "g19-config-adjacent", mode: "full" },
    "alice"
  );
  const [pattern] = adjacent.watercooler?.patterns ?? [];
  assert.ok(pattern);
  assert.deepEqual(pattern.projects, ["project-alpha", "project-beta"]);
  assert.deepEqual(
    pattern.members.map((member) => member.project),
    ["project-alpha", "project-beta"]
  );
  assert.deepEqual(
    pattern.members.map((member) => member.namespace),
    ["project-alpha", "project-beta"]
  );

  // An operator who never set the key keeps the opt-in contract (G27).
  assert.equal(parseConfig({ memoryDir: ".", workspaceDir: "." }).watercoolerRecallEnabled, false);
});

test("the wired watercooler stays inside the caller's recall deadline (G19)", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-watercooler-deadline-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: memoryDir,
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      recallBudgetChars: 4000,
      watercoolerRecallEnabled: true,
      namespacesEnabled: true,
      namespacePolicies: [{ name: "default", readPrincipals: ["alice"], writePrincipals: ["alice"] }],
    })
  );
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const service = new EngramAccessService(orchestrator);
  // The recall itself answers instantly; the discovery search hangs, so only
  // the caller's deadline timer can settle it.
  service.recall = async (request) => ({
    query: request.query,
    namespace: "default",
    context: "",
    count: 0,
    memoryIds: [],
    results: [],
    fallbackUsed: false,
    sourcesUsed: [],
    disclosure: "chunk",
  });
  const hanging = Promise.withResolvers<Awaited<ReturnType<typeof service.memorySearch>>>();
  let searches = 0;
  service.memorySearch = async () => {
    searches += 1;
    return hanging.promise;
  };

  // An expired caller deadline returns the degraded recall as-is: no search, no field.
  const expired = await recallThroughOperation(
    service,
    { query: "webhook delivery retries", sessionKey: "g19-deadline-expired", deadlineMs: 0 },
    "alice"
  );
  assert.equal(Object.hasOwn(expired, "watercooler"), false);
  assert.equal(searches, 0);

  // A live deadline bounds the discovery search to the remaining budget, not
  // its own 3,000 ms default: the timer fires one ms before 120 is still short.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const pending = recallThroughOperation(
      service,
      { query: "webhook delivery retries", sessionKey: "g19-deadline-tight", deadlineMs: 120 },
      "alice"
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(searches, 1, "the discovery search started inside the remaining budget");
    t.mock.timers.tick(119);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "still waiting one ms before the deadline");
    t.mock.timers.tick(1);
    const tight = await pending;
    assert.match(tight.watercooler?.unavailable ?? "", /took longer than 120 ms/);
  } finally {
    t.mock.timers.reset();
  }
});

test("recall and memory_outcome carry the holdout and the watercooler through the real service", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-holdout-e2e-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: memoryDir,
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      recallBudgetChars: 4000,
    })
  );
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const subjects = ["brass telescope", "cobalt awning", "copper heliostat", "granite pier", "walnut logbook"];
  for (const subject of subjects) {
    await orchestrator.storage.writeMemory("fact", `The solar observatory has a ${subject}.`, { tags: ["equipment"] });
  }
  const service = new EngramAccessService(orchestrator);
  const query = "solar observatory equipment";
  const subjectOf = (text: string) => subjects.find((subject) => text.includes(subject));

  const base = await service.recall({ query, sessionKey: "baseline", mode: "full" });
  assert.equal(base.results.length, subjects.length);
  assert.equal(Object.hasOwn(base, "watercooler"), false);
  for (const subject of subjects) assert.ok(base.context.includes(subject), subject);

  // A session in which some, but not all, of those memories are withheld.
  const isWithheld = (sessionKey: string, result: { id: string; namespace?: string }) =>
    recallHoldoutBucket(sessionKey, result.id, result.namespace) < RATE;
  const sessionKey = Array.from({ length: 2000 }, (_, i) => `mixed-${i}`).find((candidate) => {
    const withheld = base.results.filter((result) => isWithheld(candidate, result)).length;
    return withheld > 0 && withheld < base.results.length;
  });
  assert.ok(sessionKey);
  const expectWithheld = base.results.filter((result) => isWithheld(sessionKey, result));
  const expectKept = base.results.filter((result) => !isWithheld(sessionKey, result));

  const held = await service.recall({ query, sessionKey, mode: "full", holdoutRate: RATE });
  assert.deepEqual(
    held.results.map(({ id }) => id),
    expectKept.map(({ id }) => id)
  );
  assert.deepEqual(
    held.memoryIds,
    held.results.map(({ id }) => id)
  );
  assert.equal(held.count, expectKept.length);
  for (const result of expectKept) assert.ok(held.context.includes(subjectOf(result.preview) ?? "?"), result.preview);
  for (const result of expectWithheld) {
    const subject = subjectOf(result.preview);
    assert.ok(subject, result.preview);
    assert.ok(!held.context.includes(subject), `${subject} is withheld but still in the context`);
  }

  // The same recall without the field withholds nothing, and an out-of-range rate is refused.
  const plain = await service.recall({ query, sessionKey: `${sessionKey}-plain`, mode: "full" });
  assert.deepEqual(
    plain.results.map(({ id }) => id),
    base.results.map(({ id }) => id)
  );
  await assert.rejects(
    service.recall({ query, sessionKey: "bad-rate", mode: "full", holdoutRate: 0.5 }),
    /holdoutRate/
  );

  // The session's outcome is credited to both arms, once.
  const ledger = recallHoldoutLedgerFor(memoryDir);
  await service.memoryOutcome({ memoryId: "", outcome: "success", sessionKey });
  await service.memoryOutcome({ memoryId: "", outcome: "failure", sessionKey });
  for (const result of expectWithheld) {
    const stats = await ledger.statsFor(result.id, result.namespace);
    assert.deepEqual(stats?.withheld, { success: 1, failure: 0 });
    assert.deepEqual(stats?.injected, { success: 0, failure: 0 });
  }
  for (const result of expectKept) {
    assert.deepEqual((await ledger.statsFor(result.id, result.namespace))?.injected, { success: 1, failure: 0 });
  }

  // A memory whose sessions fail with it and succeed without it ends up stale.
  const [target] = base.results;
  assert.ok(target);
  const targetSubject = subjectOf(target.preview);
  assert.ok(targetSubject);
  const n = RECALL_HOLDOUT_MIN_SAMPLES_PER_ARM;
  for (const [arm, outcome] of [
    ["injected", "failure"],
    ["withheld", "success"],
  ] as const) {
    for (let i = 0; i < n; i += 1) {
      const armSession = sessionInArm(target, arm, i);
      const recalled = await service.recall({ query, sessionKey: armSession, mode: "full", holdoutRate: RATE });
      assert.equal(recalled.context.includes(targetSubject), arm === "injected", `${armSession}: ${arm}`);
      await service.memoryOutcome({ memoryId: "", outcome, sessionKey: armSession });
    }
  }
  const stored = await orchestrator.storage.getMemoryById(target.id);
  assert.equal(stored?.frontmatter.lifecycleState, "stale");
  // Memory ids are minted per run, so the arms of the other memories vary; only the target's fate is fixed.
  assert.ok((await ledger.demotionRecords()).some(({ memoryId }) => memoryId === target.id));

  // Watercooler, through the operation MCP and HTTP share: the field appears
  // only when asked, and never changes the recall itself.
  const cooler = await recallThroughOperation(
    service,
    { query, sessionKey: "cooler", mode: "full", watercooler: true },
    "alice"
  );
  assert.deepEqual(cooler.watercooler?.patterns, []);
  // Namespaces are off in this store, so the caller's own all-readable search refuses.
  assert.match(cooler.watercooler?.unavailable ?? "", /scope=all/);
  const withoutCooler = await recallThroughOperation(
    service,
    { query, sessionKey: "no-cooler", mode: "full" },
    "alice"
  );
  assert.equal(Object.hasOwn(withoutCooler, "watercooler"), false);
  assert.deepEqual(
    cooler.results.map(({ id }) => id),
    withoutCooler.results.map(({ id }) => id)
  );
  assert.equal(cooler.context, withoutCooler.context);

  // A token allowed recall but not memory_search gains nothing through the flag.
  const gated = await tokenCapabilityStore.run({ version: TOKEN_CAPABILITIES_VERSION, ops: ["recall"] }, () =>
    recallThroughOperation(service, { query, sessionKey: "gated", mode: "full", watercooler: true }, "alice")
  );
  assert.equal(gated.watercooler?.unavailable, "token is not permitted to call operation: memory_search");
  const anonymous = await recallThroughOperation(service, {
    query,
    sessionKey: "anonymous",
    mode: "full",
    watercooler: true,
  });
  assert.equal(anonymous.watercooler?.unavailable, "an authenticated principal is required");

  // The operation validates the rate at the boundary, and carries the holdout as the service does.
  await assert.rejects(recallThroughOperation(service, { query, sessionKey: "bad-rate-op", holdoutRate: 0.5 }));
  // The target is stale by now and may rank differently, so it is left out of the comparison.
  const others = base.results.filter(({ id }) => id !== target.id);
  const opSession = Array.from({ length: 2000 }, (_, i) => `operation-${i}`).find((candidate) => {
    const withheld = others.filter((result) => isWithheld(candidate, result)).length;
    return withheld > 0 && withheld < others.length;
  });
  assert.ok(opSession);
  const heldByOperation = await recallThroughOperation(service, {
    query,
    sessionKey: opSession,
    mode: "full",
    holdoutRate: RATE,
  });
  assert.deepEqual(
    heldByOperation.results
      .map(({ id }) => id)
      .filter((id) => id !== target.id)
      .sort(),
    others
      .filter((result) => !isWithheld(opSession, result))
      .map(({ id }) => id)
      .sort()
  );
});

// ---------------------------------------------------------------------------
// G27: project identity and terms
// ---------------------------------------------------------------------------

test("a namespace maps to its project, whatever the principal or branch", () => {
  assert.equal(watercoolerProjectKey("project-origin-ab12"), "project-origin-ab12");
  assert.equal(watercoolerProjectKey("alice-project-origin-ab12"), "project-origin-ab12");
  assert.equal(watercoolerProjectKey("project-origin-ab12-branch-feat-x"), "project-origin-ab12");
  assert.equal(watercoolerProjectKey("bob-project-origin-ab12-branch-main-9f"), "project-origin-ab12");
  for (const notProject of [undefined, "", "default", "shared", "alice", "project-", "myproject-x", "alice-project-"]) {
    assert.equal(watercoolerProjectKey(notProject), null, String(notProject));
  }
});

test("terms drop stopwords and short words, fold common endings, and keep prototype names", () => {
  assert.deepEqual(
    [...watercoolerTerms("The cache was cached; caching caches with the retries, and a retry.")].sort(),
    ["cach", "cache", "retri", "retry"]
  );
  assert.ok(watercoolerTerms("the constructor and toString of __proto__").has("constructor"));
  assert.ok(watercoolerTerms("naïve Zürich résumé").has("zürich"));
  assert.equal(watercoolerTerms("a an of to is it").size, 0);
});

// ---------------------------------------------------------------------------
// G27: discovery
// ---------------------------------------------------------------------------

const RETRY = "Retry the webhook delivery with exponential backoff and a jitter cap";
function hit(namespace: string | undefined, file: string, snippet: string, score = 0.5): WatercoolerHit {
  const found: WatercoolerHit = { path: `/memories/${file}.md`, score, snippet };
  if (namespace) found.namespace = namespace;
  return found;
}

test("a pattern is the same thing said in two other projects", () => {
  const found = discoverWatercoolerPatterns({
    hits: [
      hit("project-alpha", "a1", RETRY, 0.9),
      hit("alice-project-beta", "b1", "Webhook delivery retries use exponential backoff with jitter", 0.7),
      hit("project-gamma", "g1", "The billing export runs nightly at two in the morning", 0.6),
    ],
    homeNamespaces: ["project-home"],
    homePaths: [],
    homeTexts: [],
  });
  assert.equal(found.projectsSeen, 3);
  assert.equal(found.patterns.length, 1);
  const [pattern] = found.patterns;
  assert.deepEqual(pattern?.projects, ["project-alpha", "project-beta"]);
  assert.equal(pattern?.touchesThisRecall, false);
  assert.deepEqual(
    pattern?.members.map((m) => m.path),
    ["/memories/a1.md", "/memories/b1.md"]
  );
  assert.deepEqual(
    pattern?.members.map((m) => m.namespace),
    ["project-alpha", "alice-project-beta"]
  );
  for (const term of ["webhook", "backoff", "exponential", "jitter", "delivery"]) {
    assert.ok(pattern?.sharedTerms.includes(term), term);
  }
});

test("this recall's own project, its branches and non-project namespaces are never read as discoveries", () => {
  const found = discoverWatercoolerPatterns({
    hits: [
      hit("project-home", "h1", RETRY),
      hit("project-home-branch-feat-x", "h2", RETRY),
      hit("bob-project-home", "h3", RETRY),
      hit("default", "d1", RETRY),
      hit("shared", "s1", RETRY),
      hit(undefined, "n1", RETRY),
      hit("project-alpha", "a1", RETRY),
    ],
    homeNamespaces: ["alice-project-home-branch-main", undefined, "default"],
    homePaths: [],
    homeTexts: [],
  });
  // One other project alone, touching nothing here, is not a pattern.
  assert.deepEqual(found, { patterns: [], projectsSeen: 1 });
});

test("one other project is a pattern when it matches what this recall returned", () => {
  const input = {
    hits: [hit("project-alpha", "a1", RETRY), hit("project-alpha", "a2", RETRY, 0.4)],
    homeNamespaces: ["project-home"],
    homePaths: [],
  };
  assert.deepEqual(
    discoverWatercoolerPatterns({ ...input, homeTexts: ["Nightly billing export schedule"] }).patterns,
    []
  );
  const found = discoverWatercoolerPatterns({
    ...input,
    homeTexts: ["We retry webhook delivery using exponential backoff"],
  });
  assert.equal(found.patterns.length, 1);
  assert.equal(found.patterns[0]?.touchesThisRecall, true);
  assert.deepEqual(found.patterns[0]?.projects, ["project-alpha"]);
  assert.equal(found.patterns[0]?.members.length, 2);
});

test("a memory this recall already returned is not reported back to it", () => {
  const found = discoverWatercoolerPatterns({
    hits: [hit("project-alpha", "a1", RETRY), hit("project-beta", "b1", RETRY)],
    homeNamespaces: [],
    homePaths: ["/memories/b1.md"],
    homeTexts: [],
  });
  assert.deepEqual(found, { patterns: [], projectsSeen: 1 });
});

test("the output is bounded and does not depend on the order of the hits", () => {
  const topics = [
    "postgres connection pool exhaustion under burst traffic",
    "feature flag rollout percentage ramp schedule",
    "docker layer cache invalidation after lockfile change",
    "oauth refresh token rotation race condition",
    "kafka consumer rebalance storm during deploy",
    "terraform state lock contention between pipelines",
    "sentry alert fatigue from duplicate fingerprints",
  ];
  const hits: WatercoolerHit[] = [];
  topics.forEach((topic, t) => {
    for (const project of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
      hits.push(hit(`project-${project}`, `${project}-${t}`, `${topic} ${"x".repeat(400)}`, 1 - t / 10));
    }
  });
  const input = { homeNamespaces: ["project-home"], homePaths: [], homeTexts: [] };
  const found = discoverWatercoolerPatterns({ ...input, hits });
  assert.equal(found.patterns.length, 5);
  assert.equal(found.projectsSeen, 6);
  for (const pattern of found.patterns) {
    assert.equal(pattern.members.length, 4);
    assert.equal(pattern.projects.length, 6);
    assert.ok(pattern.sharedTerms.length > 0 && pattern.sharedTerms.length <= 8);
    for (const member of pattern.members) assert.ok(member.snippet.length <= 280);
  }
  // Highest-scored topics first.
  assert.ok(found.patterns[0]?.sharedTerms.includes("connection"));
  assert.deepEqual(discoverWatercoolerPatterns({ ...input, hits: [...hits].reverse() }), found);
});

// ---------------------------------------------------------------------------
// G27: the per-call mode
// ---------------------------------------------------------------------------

test("without the flag no other project is read and the recall carries no watercooler field", async () => {
  let searches = 0;
  for (const requested of [undefined, false]) {
    const discovery = await runWatercoolerDiscovery({
      requested,
      query: "webhook retries",
      authenticatedPrincipal: "alice",
      searchAllowed: true,
      homeNamespaces: ["project-home"],
      homePaths: [],
      homeTexts: [],
      search: async () => {
        searches += 1;
        return { results: [] };
      },
    });
    assert.equal(discovery, undefined);
  }
  assert.equal(searches, 0);
});

test("with the flag the search is the caller's own all-readable search", async () => {
  const requests: unknown[] = [];
  const discovery = await runWatercoolerDiscovery({
    requested: true,
    query: "webhook retries",
    authenticatedPrincipal: " alice ",
    searchAllowed: true,
    homeNamespaces: ["project-home"],
    homePaths: [],
    homeTexts: [],
    search: async (request) => {
      requests.push(request);
      return {
        results: [hit("project-alpha", "a1", RETRY), hit("project-beta", "b1", RETRY)],
        inventoryComplete: true,
      };
    },
  });
  assert.deepEqual(requests, [
    { query: "webhook retries", scope: "all", principal: "alice", maxResults: WATERCOOLER_SEARCH_LIMIT },
  ]);
  assert.equal(discovery?.patterns.length, 1);
  assert.equal(discovery?.projectsSeen, 2);
  assert.equal(discovery?.inventoryComplete, true);
  assert.equal(discovery?.unavailable, undefined);
});

test("the mode never fails the recall: it reports why it is empty", async () => {
  let searches = 0;
  const base = {
    requested: true,
    query: "webhook retries",
    searchAllowed: true,
    homeNamespaces: ["project-home"],
    homePaths: [],
    homeTexts: [],
  };
  const search = async () => {
    searches += 1;
    return { results: [] };
  };
  for (const authenticatedPrincipal of [undefined, "", "   "]) {
    const discovery = await runWatercoolerDiscovery({ ...base, authenticatedPrincipal, search });
    assert.deepEqual(discovery, {
      patterns: [],
      projectsSeen: 0,
      inventoryComplete: false,
      unavailable: "an authenticated principal is required",
    });
  }
  assert.equal(
    (await runWatercoolerDiscovery({ ...base, query: "  ", authenticatedPrincipal: "alice", search }))?.unavailable,
    "the recall has no query"
  );
  // A token that may call recall but not memory_search gains nothing through the flag.
  assert.equal(
    (await runWatercoolerDiscovery({ ...base, searchAllowed: false, authenticatedPrincipal: "alice", search }))
      ?.unavailable,
    "token is not permitted to call operation: memory_search"
  );
  assert.equal(searches, 0, "no search without a principal, the search permission, or a query");

  const refused = await runWatercoolerDiscovery({
    ...base,
    authenticatedPrincipal: "alice",
    search: async () => {
      throw new Error("scope=all requires namespace support");
    },
  });
  assert.deepEqual(refused, {
    patterns: [],
    projectsSeen: 0,
    inventoryComplete: false,
    unavailable: "scope=all requires namespace support",
  });

  const thrown = await runWatercoolerDiscovery({
    ...base,
    authenticatedPrincipal: "alice",
    search: () => {
      throw new Error("thrown before any promise");
    },
  });
  assert.equal(thrown?.unavailable, "thrown before any promise");

  // A search that never answers holds the recall no longer than the limit.
  const slow = await runWatercoolerDiscovery({
    ...base,
    authenticatedPrincipal: "alice",
    timeoutMs: 20,
    search: () => new Promise(() => undefined),
  });
  assert.deepEqual(slow, {
    patterns: [],
    projectsSeen: 0,
    inventoryComplete: false,
    unavailable: "the search took longer than 20 ms",
  });

  // An incomplete inventory is passed on, not rounded up to complete.
  const partial = await runWatercoolerDiscovery({ ...base, authenticatedPrincipal: "alice", search });
  assert.equal(partial?.inventoryComplete, false);
  assert.equal(partial?.unavailable, undefined);
});
