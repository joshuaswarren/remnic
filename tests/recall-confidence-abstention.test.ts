import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "@remnic/core/config";
import { buildEntityRecallSection } from "@remnic/core/entity-retrieval";
import { calibratedConfidence } from "@remnic/core/memory-worth";
import type { PluginConfig } from "@remnic/core/types";
import { entityMentionEpoch } from "../packages/remnic-core/src/entity-mention-epoch.js";
import { settleEntityMentionIndex } from "../packages/remnic-core/src/entity-mention-index-cache.js";
import { writePair } from "../packages/remnic-core/src/contradiction/contradiction-review.js";

// Read once at module load: a generous local budget keeps a loaded runner from aborting the read.
process.env.REMNIC_RECALL_LOCAL_READ_MS = "60000";
const { Orchestrator } = await import("@remnic/core/orchestrator");
const { listReliablePairs } = await import("../packages/remnic-core/src/contradiction/reliable-pairs.js");

const ABSTENTION = /none is reliable enough/i;

type Claim = { text: string; confidence: number; mw_success?: number; mw_fail?: number };
type RecallOptions = { gate: boolean; interactive?: boolean; nativeDoc?: string };

async function seed(claims: Claim[], options: RecallOptions, overrides: Partial<PluginConfig> = {}) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-confidence-"));
  const workspaceDir = path.join(memoryDir, "workspace");
  await mkdir(workspaceDir, { recursive: true });
  if (options.nativeDoc) await writeFile(path.join(workspaceDir, "IDENTITY.md"), options.nativeDoc);
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir,
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      chunkingEnabled: false,
      initGateTimeoutMs: 1_000,
      entityRetrievalEnabled: true,
      knowledgeIndexEnabled: false,
      nativeKnowledge: {
        enabled: options.nativeDoc !== undefined,
        includeFiles: ["IDENTITY.md"],
        maxChunkChars: 400,
        maxResults: 5,
        maxChars: 1600,
        stateDir: "state/native-knowledge",
        obsidianVaults: [],
      },
      recallConfidenceGateEnabled: options.gate,
      // Keep the separate search-score check out of the way.
      recallConfidenceGateThreshold: 0,
      ...overrides,
    }),
  );
  const { storage } = orchestrator;
  const entityRef = await storage.writeEntity("Project Orion", "project", ["Project Orion ships entityclaim."]);
  for (const { text, confidence, ...outcomes } of claims) {
    const { id } = await storage.writeMemory("fact", text, { confidence, entityRef, tags: ["orion"] });
    const memory = (await storage.readAllMemories()).find((m) => m.frontmatter.id === id);
    assert.ok(memory);
    await storage.writeMemoryFrontmatter(memory, outcomes);
  }
  return orchestrator;
}

const QUERY = "What does Project Orion ship?";

async function recallWith(claims: Claim[], options: RecallOptions) {
  const orchestrator = await seed(claims, options);
  return orchestrator.recall(QUERY, "confidence", {
    ...(options.interactive ? { interactiveRecall: true } : { mode: "full" as const }),
  });
}

function entityHints(context: string): string {
  return context.split("\n\n---\n\n").find((section) => section.startsWith("## entity_answer_hints")) ?? "";
}

const WEAK: Claim = { text: "Project Orion ships weakclaim.", confidence: 0.2 };
const STRONG: Claim = { text: "Project Orion ships strongclaim.", confidence: 0.9 };
/** Extracted with high confidence, then wrong in practice. */
const REFUTED: Claim = { text: "Project Orion ships refutedclaim.", confidence: 0.9, mw_success: 0, mw_fail: 6 };
/** Extracted with low confidence, then right in practice. */
const PROVEN: Claim = { text: "Project Orion ships provenclaim.", confidence: 0.2, mw_success: 6, mw_fail: 0 };

test("calibratedConfidence starts at the stated confidence and moves with outcomes", () => {
  assert.equal(calibratedConfidence({ confidence: 0.8 }), 0.8);
  assert.equal(calibratedConfidence({ confidence: 0.9, mw_success: 0, mw_fail: 6 }), 0.225);
  assert.equal(calibratedConfidence({ confidence: 0.2, mw_success: 6, mw_fail: 0 }), 0.8);
  assert.equal(calibratedConfidence({ confidence: Number.NaN }), 0.5);
});

test("the gate drops speculative memories and entity evidence, and keeps the rest", async () => {
  const context = await recallWith([WEAK, STRONG, REFUTED, PROVEN], { gate: true });
  assert.match(context, /strongclaim/);
  assert.match(context, /provenclaim/);
  assert.doesNotMatch(context, /weakclaim|refutedclaim/);
  assert.match(context, /entityclaim/, "an entity with reliable support keeps its claims");
  assert.doesNotMatch(context, ABSTENTION);
});

for (const interactive of [false, true]) {
  test(`recall says it abstained when no match is reliable (interactive=${interactive})`, async () => {
    const context = await recallWith([WEAK, REFUTED], { gate: true, interactive });
    assert.match(context, ABSTENTION);
    assert.doesNotMatch(context, /weakclaim|refutedclaim|entityclaim/);
  });
}

test("an abstained entity shows no native answer, and abstention never contradicts other context", async () => {
  const nativeDoc = "# Project Orion\n\nProject Orion ships nativeclaim.\n";
  const abstained = await recallWith([WEAK, REFUTED], { gate: true, nativeDoc });
  assert.match(entityHints(abstained), /not reliable enough/);
  assert.doesNotMatch(entityHints(abstained), /likely answer|nativeclaim/);
  // The document still reaches the model through its own section, so every
  // instruction to say "unknown" must yield to it.
  assert.match(abstained, /nativeclaim/);
  assert.equal(abstained.match(/say the answer is unknown/gi)?.length, 2);
  assert.equal(abstained.match(/Unless other context here answers the question, say the answer is unknown/g)?.length, 2);

  // The check bites: the same entity without abstention does render the native text.
  const reliable = await recallWith([STRONG], { gate: true, nativeDoc });
  assert.match(entityHints(reliable), /nativeclaim/);
});

test("only crossing the reliability line moves the entity mention epoch", () => {
  const base = { entityRef: "project-orion", origin: "extraction", confidence: 0.9 };
  // Same tier (implied, 0.9 -> 0.825): outcome bookkeeping must not force a mention rescan.
  assert.equal(entityMentionEpoch.neutral(base, { ...base, mw_success: 1, mw_fail: 1 }), true);
  // implied -> speculative (0.225), and back up again.
  assert.equal(entityMentionEpoch.neutral(base, { ...base, mw_success: 0, mw_fail: 6 }), false);
  assert.equal(entityMentionEpoch.neutral({ ...base, confidence: 0.2 }, { ...base, confidence: 0.2, mw_success: 6 }), false);
  assert.equal(entityMentionEpoch.neutral(base, { ...base, confidence: 0.3 }), false);
});

test("confidence and outcome writes reach the next entity recall", async () => {
  const orchestrator = await seed([STRONG], { gate: true });
  const { storage } = orchestrator;
  const record = async (outcomes: Pick<Parameters<typeof storage.writeMemoryFrontmatter>[1], "confidence" | "mw_success" | "mw_fail">) => {
    const memory = (await storage.readAllMemories()).find((m) => m.content.includes("strongclaim"));
    assert.ok(memory);
    await storage.writeMemoryFrontmatter(memory, outcomes);
    const next = entityHints(await orchestrator.recall(QUERY, "first-after-write", { mode: "full" }));
    // The served index is rebuilt in the background; the rebuilt one must agree.
    await settleEntityMentionIndex();
    const settled = entityHints(await orchestrator.recall(QUERY, "after-rebuild", { mode: "full" }));
    assert.equal(next, settled);
    return next;
  };
  assert.match(entityHints(await orchestrator.recall(QUERY, "warm", { mode: "full" })), /strongclaim/);
  const refuted = await record({ mw_success: 0, mw_fail: 6 });
  assert.match(refuted, /not reliable enough/);
  assert.doesNotMatch(refuted, /strongclaim|entityclaim/);
  assert.match(await record({ mw_success: 9, mw_fail: 6 }), /strongclaim/);
  assert.match(await record({ confidence: 0.9, mw_success: 0, mw_fail: 0 }), /strongclaim/);
  const downgraded = await record({ confidence: 0.2 });
  assert.match(downgraded, /not reliable enough/);
  assert.doesNotMatch(downgraded, /strongclaim|entityclaim/);
  assert.match(await record({ confidence: 0.9 }), /strongclaim/);
});

test("a rebuild that finishes during a recall does not leave it on the old outcome", async (t) => {
  const orchestrator = await seed([STRONG], { gate: true });
  const { storage, config } = orchestrator;
  const hints = () => buildEntityRecallSection({
    config, storage, query: QUERY, transcriptEntries: [],
    recentTurns: 0, maxHints: 2, maxSupportingFacts: 6, maxRelatedEntities: 3, maxChars: 2400,
  });
  assert.match((await hints()) ?? "", /strongclaim/);
  const memory = (await storage.readAllMemories()).find((m) => m.content.includes("strongclaim"));
  assert.ok(memory);
  await storage.writeMemoryFrontmatter(memory, { mw_success: 0, mw_fail: 6 });

  // Hold the background rebuild at its first read until the recall, which already has the old
  // index, gives up the event loop. Then let the rebuild finish before the recall goes on.
  const recallYielded = Promise.withResolvers<void>();
  let rebuilding = false;
  let held = false;
  const readAllEntityFiles = storage.readAllEntityFiles.bind(storage);
  t.mock.method(storage, "readAllEntityFiles", async (...args: Parameters<typeof readAllEntityFiles>) => {
    rebuilding = true;
    await recallYielded.promise;
    return readAllEntityFiles(...args);
  });
  const { setImmediate: schedule } = globalThis;
  t.mock.method(globalThis, "setImmediate", (callback: () => void) => {
    if (!rebuilding || held) return schedule(callback);
    held = true;
    recallYielded.resolve();
    void settleEntityMentionIndex().then(callback);
    return undefined;
  });
  const section = (await hints()) ?? "";
  assert.ok(held, "the rebuild ran while the recall was waiting");
  assert.match(section, /not reliable enough/);
  assert.doesNotMatch(section, /strongclaim|entityclaim/);
});

for (const reliable of [true, false]) {
  test(`${reliable ? "a reliable" : "a dropped"} memory ${reliable ? "adds" : "does not add"} the entity that it mentions`, async () => {
    const orchestrator = await seed([], { gate: true }, { qmdEnabled: true, memoryReconstructionEnabled: true, entityRetrievalEnabled: false });
    const { storage } = orchestrator;
    const [entity] = await storage.listEntityNames();
    const { id } = await storage.writeMemory("fact", `The ${entity} team ships seedclaim.`, { confidence: reliable ? 0.9 : 0.2 });
    const memory = (await storage.readAllMemories()).find((m) => m.frontmatter.id === id);
    assert.ok(entity && memory);
    const hits = [{ docid: id, path: memory.path, snippet: memory.content, score: 0.9 }];
    Object.assign(orchestrator, { qmd: { isAvailable: () => true, hybridSearch: async () => hits, search: async () => hits } });
    const context = await orchestrator.recall(QUERY, "reconstruction", { mode: "full" });
    assert.equal(context.includes("seedclaim"), reliable, context);
    assert.equal(context.includes("[Entity: "), reliable, context);
    assert.equal(ABSTENTION.test(context), !reliable, context);
  });
}

test("a contradiction alert does not quote a memory that the gate dropped", async () => {
  const opposed: Claim[] = [
    { text: "Always deploy Project Orion on Friday weakalways.", confidence: 0.2 },
    { text: "Never deploy Project Orion on Friday weaknever.", confidence: 0.2 },
  ];
  const [, alerts] = (await recallWith(opposed, { gate: false })).split("## Contradiction Alerts");
  assert.ok(alerts?.includes("weakalways"), "without the gate, the alert quotes both");
  assert.doesNotMatch(await recallWith(opposed, { gate: true }), /weakalways|weaknever/);
});

async function seedSavedPair(gate: boolean, confidences: [number, number]) {
  const orchestrator = await seed([
    { text: "Project Orion ships weakclaim.", confidence: confidences[0] },
    { text: "The Orion release board lists otherclaim as the shipped item.", confidence: confidences[1] },
  ], { gate });
  const { storage } = orchestrator;
  const memories = await storage.readAllMemories();
  const find = (text: string) => memories.find((m) => m.content.includes(text))!;
  const weak = find("weakclaim");
  writePair(storage.dir, {
    memoryIds: [weak.frontmatter.id, find("otherclaim").frontmatter.id],
    verdict: "contradicts",
    confidence: 0.9,
    // Shares words with the query, so the pair matches even when neither memory is recalled.
    rationale: "Project Orion ships savedrationale",
    detectedAt: "2026-12-01T00:00:00.000Z",
    namespace: "default",
  });
  return { orchestrator, storage, weak, recall: () => orchestrator.recall(QUERY, "saved-pair", { mode: "full" }) };
}

test("a saved contradiction pair does not repeat a claim the gate dropped", async () => {
  const recallWithSavedPair = async (gate: boolean, confidences: [number, number]) =>
    (await seedSavedPair(gate, confidences)).recall();
  assert.match(await recallWithSavedPair(false, [0.2, 0.2]), /savedrationale/, "the pair matches this query");
  assert.match(await recallWithSavedPair(true, [0.9, 0.9]), /savedrationale/, "a reliable pair still raises its alert");
  assert.doesNotMatch(await recallWithSavedPair(true, [0.2, 0.2]), /savedrationale|weakclaim/);
  assert.doesNotMatch(await recallWithSavedPair(true, [0.2, 0.9]), /savedrationale|weakclaim/, "one dropped side is enough");
});

test("a saved pair is judged by its cold memories too", async () => {
  const recallWithColdMemory = async (confidence: number) => {
    const { storage, weak, recall } = await seedSavedPair(true, [confidence, 0.9]);
    assert.equal((await storage.migrateMemoryToTier(weak, "cold")).changed, true);
    return recall();
  };
  assert.doesNotMatch(await recallWithColdMemory(0.2), /savedrationale/);
  assert.match(await recallWithColdMemory(0.9), /savedrationale/, "a reliable cold memory keeps the alert");
});

test("a failed reliability read hides saved pairs for that recall only", async () => {
  const { orchestrator, recall } = await seedSavedPair(true, [0.9, 0.9]);
  const storage = await orchestrator.getStorage("default");
  const readCold = storage.readAllColdMemories;
  assert.match(await recall(), /savedrationale/, "the first recall fills the section cache");
  storage.readAllColdMemories = async () => { throw new Error("cold tier unavailable"); };
  assert.doesNotMatch(await recall(), /savedrationale/);
  storage.readAllColdMemories = readCold;
  const proactive = (await recall()).split("## Proactive Signals")[1] ?? "";
  assert.match(proactive.split("\n## ")[0], /savedrationale/, "the partial section was not cached");
});

test("a cached saved pair disappears once an outcome makes its cold memory unreliable", async () => {
  const { orchestrator, weak, recall } = await seedSavedPair(true, [0.9, 0.9]);
  const storage = await orchestrator.getStorage("default");
  await storage.migrateMemoryToTier(weak, "cold");
  assert.match(await recall(), /savedrationale/);
  const cold = (await storage.readAllColdMemories()).find((m) => m.frontmatter.id === weak.frontmatter.id);
  assert.ok(cold);
  await storage.writeMemoryFrontmatter(cold, { mw_success: 0, mw_fail: 9 });
  assert.doesNotMatch(await recall(), /savedrationale/);
});

for (const reader of ["readAllMemories", "readAllColdMemories"] as const) {
  test(`a stalled ${reader} stops when the caller cancels`, { timeout: 30_000 }, async () => {
    const { orchestrator } = await seedSavedPair(true, [0.9, 0.9]);
    const storage = await orchestrator.getStorage("default");
    const caller = new AbortController();
    storage[reader] = () => {
      queueMicrotask(() => caller.abort());
      return new Promise(() => {});
    };
    const { pairs, error } = await listReliablePairs(storage, "default", caller.signal);
    assert.deepEqual(pairs, []);
    assert.ok(error, "a cancelled read is reported, not returned as an empty success");
  });
}

test("an outcome written during the reliability read does not leave a stale pair in the cache", async () => {
  const { orchestrator, weak, recall } = await seedSavedPair(true, [0.9, 0.9]);
  const storage = await orchestrator.getStorage("default");
  const readCold = storage.readAllColdMemories;
  let wrote = false;
  storage.readAllColdMemories = async (options) => {
    storage.readAllColdMemories = readCold;
    wrote = await storage.writeMemoryFrontmatter(weak, { mw_success: 0, mw_fail: 9 });
    return storage.readAllColdMemories(options);
  };
  await recall();
  assert.equal(wrote, true, "the outcome landed during the read");
  assert.doesNotMatch(await recall(), /savedrationale/);
});

for (const [gate, confidence, reconstructs] of [
  [true, 0.2, false], [true, 0.9, true], [true, undefined, true], [false, 0.2, true],
] as const) {
  test(`reconstruction seeds respect confidence: gate=${gate} confidence=${confidence}`, async () => {
    const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-reconstruction-confidence-"));
    const orchestrator = new Orchestrator(parseConfig({
      memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: true,
      memoryReconstructionEnabled: true, entityRetrievalEnabled: false, knowledgeIndexEnabled: false,
      embeddingFallbackEnabled: false, initGateTimeoutMs: 1_000,
      recallConfidenceGateEnabled: gate, recallConfidenceGateThreshold: 0,
    }));
    try {
      const { storage } = orchestrator;
      const entityRef = await storage.writeEntity("Project Orion", "project", ["Project Orion ships entityclaim."]);
      const { id, memory } = await storage.writeMemory("fact", `The ${entityRef} team ships reconstructionseed.`, { confidence });
      const hits = [{ docid: id, path: memory.path, snippet: memory.content, score: 0.9, confidence }];
      const qmd: Pick<typeof orchestrator.qmd, "isAvailable" | "hybridSearch" | "search"> = {
        isAvailable: () => true,
        hybridSearch: async (...args) => { assert.match(args[0], /orion/i); return hits; },
        search: async (...args) => { assert.match(args[0], /orion/i); return hits; },
      };
      Object.assign(orchestrator, { qmd });
      const context = await orchestrator.recall(QUERY, "reconstruction", { mode: "full" });
      assert.equal(context.includes("[Entity: "), reconstructs, context);
      if (reconstructs) assert.match(context, /entityclaim/);
      else {
        assert.match(context, ABSTENTION);
        assert.doesNotMatch(context, /entityclaim|reconstructionseed/);
      }
    } finally {
      await orchestrator.destroy();
    }
  });
}

test("with the gate off, recall is unchanged", async () => {
  const context = await recallWith([WEAK, REFUTED], { gate: false });
  assert.match(context, /weakclaim/);
  assert.match(context, /entityclaim/);
  assert.doesNotMatch(context, ABSTENTION);
});
