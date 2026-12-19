/**
 * Deep-recall loop regression (issue #2332).
 *
 * The acceptance-criterion scenario: memory A and memory B share a cue
 * anchor, only A matches the query text, and B is retrieved via EXPAND.
 * The graph fixture is written through the REAL store writers
 * (recordAbstractionNode / recordCueAnchor) and read back through the
 * same readers the access service uses — no fabricated store shapes.
 * All paths are synthetic temp dirs; no operator data.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { recordAbstractionNode } from "./abstraction-nodes.js";
import { recordCueAnchor } from "./cue-anchors.js";
import { readAbstractionNodes, readCueAnchors } from "./harmonic-retrieval.js";
import {
  runBudgetedDeepRecall,
  type DeepRecallConfig,
  type DeepRecallDeps,
  type DeepRecallGraphSnapshot,
  type DeepRecallMemoryView,
} from "./deep-recall.js";
import { DEEP_RECALL_CONFIG_DEFAULTS } from "./deep-recall-config.js";

function makeConfig(overrides: Partial<DeepRecallConfig> = {}): DeepRecallConfig {
  return { ...DEEP_RECALL_CONFIG_DEFAULTS, enabled: true, ...overrides };
}

async function writeAnchorGraphFixture(memoryDir: string): Promise<void> {
  const recordedAt = "2026-08-01T00:00:00.000Z";
  await recordAbstractionNode({
    memoryDir,
    node: {
      schemaVersion: 1,
      nodeId: "node-alpha",
      recordedAt,
      sessionKey: "test-session",
      kind: "topic",
      abstractionLevel: "meso",
      title: "Alpha topic seeded by query",
      summary: "Synthetic alpha summary",
      sourceMemoryIds: ["mem-alpha"],
    },
  });
  await recordAbstractionNode({
    memoryDir,
    node: {
      schemaVersion: 1,
      nodeId: "node-beta",
      recordedAt,
      sessionKey: "test-session",
      kind: "topic",
      abstractionLevel: "meso",
      title: "Beta topic linked only by anchor",
      summary: "Synthetic beta summary",
      sourceMemoryIds: ["mem-beta"],
    },
  });
  await recordCueAnchor({
    memoryDir,
    anchor: {
      schemaVersion: 1,
      anchorId: "anchor-shared",
      anchorType: "entity",
      anchorValue: "acme+payments",
      normalizedCue: "acme payments",
      recordedAt,
      sessionKey: "test-session",
      nodeRefs: ["node-alpha", "node-beta"],
    },
  });
}

const MEMORY_STORE: DeepRecallMemoryView[] = [
  { memoryId: "mem-alpha", content: "Alpha holds the payments routing decision.", active: true },
  { memoryId: "mem-beta", content: "Beta holds the fallback processor contract.", active: true },
];

function makeDeps(options: {
  config?: Partial<DeepRecallConfig>;
  graph?: DeepRecallGraphSnapshot;
  seedHits?: Array<{ memoryId: string; score: number }>;
  script: string[];
  seedThrows?: boolean;
}): DeepRecallDeps {
  const graph = options.graph ?? { nodes: [], anchors: [] };
  return {
    config: makeConfig(options.config),
    searchSeed: async () => {
      if (options.seedThrows) throw new Error("qmd unavailable");
      return options.seedHits ?? [];
    },
    loadGraph: async () => graph,
    loadMemory: async (memoryId) =>
      MEMORY_STORE.find((memory) => memory.memoryId === memoryId) ?? null,
    callPolicy: async () => options.script.shift() ?? null,
  };
}

test("deep recall retrieves an anchor-linked memory via EXPAND when only the seed matches the query", async () => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-deep-recall-"));
  await writeAnchorGraphFixture(memoryDir);
  const graph: DeepRecallGraphSnapshot = {
    nodes: await readAbstractionNodes({ memoryDir }),
    anchors: await readCueAnchors({ memoryDir }),
  };
  assert.equal(graph.nodes.length, 2, "fixture nodes written and read through the real store");
  assert.equal(graph.anchors.length, 1, "fixture anchor written and read through the real store");

  const result = await runBudgetedDeepRecall(
    makeDeps({
      graph,
      seedHits: [{ memoryId: "mem-alpha", score: 0.9 }],
      script: [
        JSON.stringify({ action: "EXPAND", expandNodeIds: ["node-beta"], reason: "follow the shared anchor" }),
        JSON.stringify({ action: "STOP", reason: "sufficient" }),
      ],
    }),
    "acme payments routing",
  );

  assert.equal(result.ok, true, "successful invocation is ok even though it is multi-hop");
  const beta = result.entries.find((entry) => entry.memoryId === "mem-beta");
  assert.ok(beta, "anchor-linked mem-beta is retrieved even though it never matched the query text");
  assert.equal(beta?.origin, "expand");
  assert.equal(beta?.viaAnchor, "acme+payments");
  assert.ok(Math.abs((beta?.score ?? 0) - 0.9 * 0.8) < 1e-9, "expansion inherits parent score * 0.8");
  const alpha = result.entries.find((entry) => entry.memoryId === "mem-alpha");
  assert.ok(alpha, "seeded mem-alpha stays in the working set");
  assert.equal(alpha?.origin, "seed");
  assert.equal(result.trace[0]?.action, "EXPAND");
  assert.equal(result.trace[result.trace.length - 1]?.action, "STOP");
  assert.ok(result.trace.every((step) => step.durationMs >= 0), "every trace step records telemetry");
});

test("deep recall distinguishes a seed backend failure from an empty store", async () => {
  const failure = await runBudgetedDeepRecall(
    makeDeps({ script: [], seedThrows: true }),
    "anything",
  );
  assert.equal(failure.ok, false, "backend failure is ok:false");
  assert.equal(failure.error, "backend_unavailable");

  const empty = await runBudgetedDeepRecall(makeDeps({ script: [] }), "anything");
  assert.equal(empty.ok, true, "empty stores are ok:true with empty entries");
  assert.deepEqual(empty.entries, []);
});

test("deep recall enforces the total timeout on pre-policy work, not only before policy calls", async () => {
  // A seed search that never settles used to block the loop forever: the
  // deadline was merely CHECKED before the first policy call, so the check
  // never ran. The invocation must end inside totalTimeoutMs with the partial
  // (here empty) working set and a BUDGET_EXHAUSTED tail.
  const startedMs = Date.now();
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ totalTimeoutMs: 25 }),
      searchSeed: () => Promise.withResolvers<never>().promise,
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async () => null,
      callPolicy: async () => {
        throw new Error("the policy must never be called after the deadline expires");
      },
    },
    "a query whose seed search stalls",
  );
  assert.equal(result.ok, true, "a timeout is partial, not a backend failure");
  assert.deepEqual(result.entries, []);
  assert.equal(result.trace.at(-1)?.action, "BUDGET_EXHAUSTED");
  assert.ok(
    Date.now() - startedMs < 5000,
    "the invocation returns on the deadline instead of awaiting a stalled dependency",
  );
});

test("deep recall keeps the overall deadline when the per-step timeout is disabled", async () => {
  // stepTimeoutMs: 0 disables only its own axis (§33). A finite totalTimeoutMs
  // must still reach the policy call, otherwise a slow call runs unbounded.
  const budgets: number[] = [];
  const withTotalOnly = await runBudgetedDeepRecall(
    {
      config: makeConfig({ maxSteps: 1, stepTimeoutMs: 0, totalTimeoutMs: 5000 }),
      searchSeed: async () => [],
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async () => null,
      callPolicy: async (_prompt, timeoutMs) => {
        budgets.push(timeoutMs);
        return JSON.stringify({ action: "STOP", reason: "done" });
      },
    },
    "a query with only a total budget",
  );
  assert.equal(withTotalOnly.ok, true);
  assert.equal(budgets.length, 1);
  assert.ok(
    (budgets[0] ?? 0) > 0 && (budgets[0] ?? 0) <= 5000,
    `the remaining total budget must reach the policy call, got ${budgets[0]}`,
  );

  // Both axes disabled is the only "no timeout" case.
  budgets.length = 0;
  await runBudgetedDeepRecall(
    {
      config: makeConfig({ maxSteps: 1, stepTimeoutMs: 0, totalTimeoutMs: 0 }),
      searchSeed: async () => [],
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async () => null,
      callPolicy: async (_prompt, timeoutMs) => {
        budgets.push(timeoutMs);
        return JSON.stringify({ action: "STOP", reason: "done" });
      },
    },
    "a query with no budget at all",
  );
  assert.equal(budgets[0], 0, "both axes disabled means no timeout");
});

test("deep recall drops a seed whose memory is missing or no longer active", async () => {
  // QMD keeps indexing a memory whose governance status left the ACTIVE set
  // (pending_review, rejected, quarantined, …). `loadMemory` reports
  // `active: false`; hydration used to keep the entry and only overwrite its
  // content, so the final result surfaced memory governance had excluded.
  const loaded: string[] = [];
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ maxSteps: 0 }),
      searchSeed: async () => [
        { memoryId: "mem-active", score: 0.9 },
        { memoryId: "mem-quarantined", score: 0.8 },
        { memoryId: "mem-deleted", score: 0.7 },
      ],
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async (memoryId) => {
        loaded.push(memoryId);
        if (memoryId === "mem-active") {
          return { memoryId, content: "Active payments routing decision.", active: true };
        }
        if (memoryId === "mem-quarantined") {
          return { memoryId, content: "Quarantined content that must never surface.", active: false };
        }
        return null;
      },
      callPolicy: async () => {
        throw new Error("maxSteps 0 must not call the policy");
      },
    },
    "payments routing",
  );

  assert.equal(result.ok, true, "governance pruning is not a backend failure");
  assert.deepEqual(loaded.sort(), ["mem-active", "mem-deleted", "mem-quarantined"]);
  assert.deepEqual(
    result.entries.map((entry) => entry.memoryId),
    ["mem-active"],
    "only the active seed survives hydration",
  );
  assert.ok(
    !JSON.stringify(result.entries).includes("Quarantined content"),
    "excluded content must not reach the caller",
  );
  assert.equal(
    result.trace[0]?.workingSetSize,
    1,
    "the trace reports the pruned working set, not the raw QMD hit count",
  );
});

test("deep recall retires an expanded node from the frontier", async () => {
  // EXPAND skips source memories that are inactive or unreadable, so
  // `nodeAddsNothing` never became true for node-beta and the refreshed
  // frontier re-offered it through the same shared anchor: the policy could
  // spend every remaining step re-expanding a node that adds nothing.
  const graph: DeepRecallGraphSnapshot = {
    nodes: [
      {
        schemaVersion: 1,
        nodeId: "node-alpha",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        kind: "topic",
        abstractionLevel: "meso",
        title: "Alpha topic seeded by query",
        summary: "Synthetic alpha summary",
        sourceMemoryIds: ["mem-alpha"],
      },
      {
        schemaVersion: 1,
        nodeId: "node-beta",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        kind: "topic",
        abstractionLevel: "meso",
        title: "Beta topic whose only source memory is inactive",
        summary: "Synthetic beta summary",
        sourceMemoryIds: ["mem-beta-inactive"],
      },
    ],
    anchors: [
      {
        schemaVersion: 1,
        anchorId: "anchor-shared",
        anchorType: "entity",
        anchorValue: "acme+payments",
        normalizedCue: "acme payments",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        nodeRefs: ["node-alpha", "node-beta"],
      },
    ],
  };
  const expand = JSON.stringify({
    action: "EXPAND",
    expandNodeIds: ["node-beta"],
    reason: "follow the shared anchor",
  });
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ maxSteps: 4 }),
      searchSeed: async () => [{ memoryId: "mem-alpha", score: 0.9 }],
      loadGraph: async () => graph,
      loadMemory: async (memoryId) =>
        memoryId === "mem-alpha"
          ? { memoryId, content: "Alpha holds the payments routing decision.", active: true }
          : { memoryId, content: "Beta is quarantined.", active: false },
      callPolicy: async () => expand,
    },
    "acme payments routing",
  );

  assert.equal(result.ok, true);
  assert.equal(result.trace[0]?.action, "EXPAND", "the first EXPAND is honored");
  assert.equal(
    result.trace[0]?.frontierSize,
    0,
    "an expanded node leaves the frontier even when it contributed nothing",
  );
  assert.equal(
    result.trace[1]?.detail,
    "invalid_policy_output",
    "re-expanding a retired node is refused instead of burning every step",
  );
  assert.equal(result.trace.length, 2, "the loop stops rather than looping on the same node");
});

test("deep recall ranks by distinct shared anchors, not working-set memory count (issue #2915)", async () => {
  // "node-candidate-c" shares ONE anchor with a node holding TWO working-set
  // memories; "node-candidate-d" shares TWO distinct anchors with one
  // working-set memory. Counting per memory (the old bug) scored both 2 and
  // the nodeId tiebreak expanded C first; distinct anchors must rank D first.
  const node = (nodeId: string, ...sourceMemoryIds: string[]): DeepRecallGraphSnapshot["nodes"][number] => ({
    schemaVersion: 1,
    nodeId,
    recordedAt: "2026-08-01T00:00:00.000Z",
    sessionKey: "test-session",
    kind: "topic",
    abstractionLevel: "meso",
    title: `Synthetic ${nodeId}`,
    summary: `Synthetic ${nodeId} summary`,
    sourceMemoryIds,
  });
  const anchor = (anchorId: string, anchorValue: string, ...nodeRefs: string[]): DeepRecallGraphSnapshot["anchors"][number] => ({
    schemaVersion: 1,
    anchorId,
    anchorType: "entity",
    anchorValue,
    normalizedCue: anchorValue,
    recordedAt: "2026-08-01T00:00:00.000Z",
    sessionKey: "test-session",
    nodeRefs,
  });
  const graph: DeepRecallGraphSnapshot = {
    nodes: [
      node("node-holder", "mem-w1", "mem-w2"),
      node("node-holder2", "mem-w3"),
      node("node-candidate-c", "mem-c1"),
      node("node-candidate-d", "mem-d1"),
    ],
    anchors: [
      anchor("anchor-one", "shared+one", "node-holder", "node-candidate-c"),
      anchor("anchor-two", "shared+two", "node-holder2", "node-candidate-d"),
      anchor("anchor-three", "shared+three", "node-holder2", "node-candidate-d"),
    ],
  };
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ maxSteps: 3 }),
      searchSeed: async () => [
        { memoryId: "mem-w1", score: 0.9 },
        { memoryId: "mem-w2", score: 0.8 },
        { memoryId: "mem-w3", score: 0.7 },
      ],
      loadGraph: async () => graph,
      loadMemory: async (memoryId) => ({ memoryId, content: `Content of ${memoryId}.`, active: true }),
      callPolicy: async (statePrompt) => {
        const first = /FRONTIER \(anchor-linked candidates not yet retrieved\):\n- ([^:]+):/.exec(statePrompt)?.[1];
        return first
          ? JSON.stringify({ action: "EXPAND", expandNodeIds: [first], reason: "follow the top candidate" })
          : JSON.stringify({ action: "STOP", reason: "frontier empty" });
      },
    },
    "shared anchors",
  );
  assert.equal(result.trace[0]?.action, "EXPAND");
  assert.equal(
    result.trace[0]?.detail,
    "node-candidate-d",
    "two distinct shared anchors outrank one anchor reached through two memories",
  );
  assert.ok(result.entries.some((entry) => entry.memoryId === "mem-d1"), "the top-ranked candidate was expanded");
});

test("deep recall aborts before any dependency call when the signal is already aborted (issue #2915)", async () => {
  const controller = new AbortController();
  controller.abort();
  let seedCalls = 0;
  await assert.rejects(
    runBudgetedDeepRecall(
      {
        config: makeConfig(),
        searchSeed: async () => {
          seedCalls += 1;
          return [];
        },
        loadGraph: async () => {
          throw new Error("must not load the graph after abort");
        },
        loadMemory: async () => null,
        callPolicy: async () => {
          throw new Error("must not call the policy after abort");
        },
        signal: controller.signal,
      },
      "anything",
    ),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
    "cancellation must surface as a standard AbortError",
  );
  assert.equal(seedCalls, 0, "no seed search runs after cancellation");
});

test("deep recall propagates cancellation from a stalled policy call instead of waiting for the deadline (issue #2915)", async () => {
  const controller = new AbortController();
  // The policy leg aborts the transport mid-call and then never settles:
  // without signal racing the invocation would hang until totalTimeoutMs.
  const resultPromise = runBudgetedDeepRecall(
    {
      config: makeConfig({ totalTimeoutMs: 10_000 }),
      searchSeed: async () => [{ memoryId: "mem-1", score: 0.9 }],
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async (memoryId) => ({ memoryId, content: "one", active: true }),
      callPolicy: () => {
        controller.abort();
        return new Promise<string | null>(() => {});
      },
      signal: controller.signal,
    },
    "stalled policy",
  );
  await assert.rejects(
    resultPromise,
    (err: unknown) => err instanceof Error && err.name === "AbortError",
    "a cancelled call must stop at cancellation time, not at totalTimeoutMs",
  );
});

test("deep recall in TTC mode preserves readout ranking and drops stale seeds when hydration times out", async () => {
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ scoringMode: "ttc", totalTimeoutMs: 40, maxSteps: 1 }),
      searchSeed: async () => [
        { memoryId: "mem-z", score: 0.9 },
        { memoryId: "mem-stale", score: 0.95 },
        { memoryId: "mem-a", score: 0.72 },
        { memoryId: "mem-b", score: 0.8 },
      ],
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async (memoryId) => {
        if (memoryId === "mem-z") return { memoryId, content: "zeta", active: true };
        if (memoryId === "mem-stale") return { memoryId, content: "stale", active: false };
        if (memoryId === "mem-a") return { memoryId, content: "alpha", active: true };
        return Promise.withResolvers<never>().promise;
      },
      callPolicy: async () => {
        throw new Error("policy must not run after hydration timeout");
      },
    },
    "!!!",
  );

  assert.equal(result.ok, true);
  assert.equal(result.trace.at(-1)?.action, "BUDGET_EXHAUSTED");
  assert.ok(
    !result.entries.some((entry) => entry.memoryId === "mem-stale"),
    "stale seeds dropped before the timeout stay excluded",
  );
  assert.ok(
    !result.entries.some((entry) => entry.memoryId === "mem-b"),
    "unhydrated seeds whose active state was never checked are dropped on timeout",
  );
  assert.equal(
    result.entries[0]?.memoryId,
    "mem-z",
    "readout snapshot recorded on hydration timeout keeps higher-scored mem-z ahead of mem-a",
  );
});

test("deep recall in TTC mode captures retained EXPAND entries when a step times out", async () => {
  const graph: DeepRecallGraphSnapshot = {
    nodes: [
      {
        schemaVersion: 1,
        nodeId: "node-seed",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        kind: "topic",
        abstractionLevel: "meso",
        title: "Seed topic",
        summary: "Synthetic seed summary",
        sourceMemoryIds: ["mem-seed"],
      },
      {
        schemaVersion: 1,
        nodeId: "node-expand",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        kind: "topic",
        abstractionLevel: "meso",
        title: "Expand topic",
        summary: "Synthetic expand summary",
        sourceMemoryIds: ["mem-z", "mem-inactive", "mem-slow"],
      },
    ],
    anchors: [
      {
        schemaVersion: 1,
        anchorId: "anchor-shared",
        anchorType: "entity",
        anchorValue: "shared+anchor",
        normalizedCue: "shared anchor",
        recordedAt: "2026-08-01T00:00:00.000Z",
        sessionKey: "test-session",
        nodeRefs: ["node-seed", "node-expand"],
      },
    ],
  };

  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ scoringMode: "ttc", ttcTau: 0.2, totalTimeoutMs: 40, maxSteps: 2, maxResults: 2 }),
      searchSeed: async () => [
        { memoryId: "mem-seed", score: 0.9 },
        { memoryId: "mem-a", score: 0.3 },
      ],
      loadGraph: async () => graph,
      loadMemory: async (memoryId) => {
        if (memoryId === "mem-seed") return { memoryId, content: "seed", active: true };
        if (memoryId === "mem-a") return { memoryId, content: "alpha", active: true };
        if (memoryId === "mem-z") return { memoryId, content: "zeta", active: true };
        if (memoryId === "mem-inactive") return { memoryId, content: "inactive", active: false };
        return Promise.withResolvers<never>().promise;
      },
      callPolicy: async () =>
        JSON.stringify({ action: "EXPAND", expandNodeIds: ["node-expand"], reason: "follow anchor" }),
    },
    "!!!",
  );

  assert.equal(result.ok, true);
  assert.equal(result.trace.at(-1)?.action, "BUDGET_EXHAUSTED");
  assert.ok(
    !result.entries.some((entry) => entry.memoryId === "mem-inactive"),
    "inactive source memories remain excluded",
  );
  assert.deepEqual(
    result.entries.map((entry) => entry.memoryId),
    ["mem-seed", "mem-z"],
    "interrupted EXPAND snapshot gives retained mem-z readout rank above mem-a",
  );
});

test("deep recall prunes unhydrated REFINE hits when loadMemory fails with a non-deadline error", async () => {
  let searchCount = 0;
  let policyCount = 0;
  const result = await runBudgetedDeepRecall(
    {
      config: makeConfig({ scoringMode: "ttc", maxSteps: 2 }),
      searchSeed: async () => {
        searchCount += 1;
        if (searchCount === 1) return [{ memoryId: "mem-seed", score: 0.9 }];
        return [
          { memoryId: "mem-bad", score: 0.95 },
          { memoryId: "mem-skipped", score: 0.94 },
        ];
      },
      loadGraph: async () => ({ nodes: [], anchors: [] }),
      loadMemory: async (memoryId) => {
        if (memoryId === "mem-seed") return { memoryId, content: "seed active", active: true };
        throw new Error("transient load failure");
      },
      callPolicy: async () => {
        policyCount += 1;
        if (policyCount === 1) {
          return JSON.stringify({ action: "REFINE", refinedQuery: "refined query", reason: "narrow" });
        }
        return JSON.stringify({ action: "STOP", reason: "done" });
      },
    },
    "seed query",
  );

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.entries.map((entry) => entry.memoryId),
    ["mem-seed"],
    "unhydrated REFINE hits from failed or skipped loadMemory calls must not remain in workingSet",
  );
});
