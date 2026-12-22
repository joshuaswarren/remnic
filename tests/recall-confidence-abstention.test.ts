import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "@remnic/core/config";
import { calibratedConfidence } from "@remnic/core/memory-worth";
import { entityMentionEpoch } from "../packages/remnic-core/src/entity-mention-epoch.js";
import { settleEntityMentionIndex } from "../packages/remnic-core/src/entity-mention-index-cache.js";

// Read once at module load: a generous local budget keeps a loaded runner from aborting the read.
process.env.REMNIC_RECALL_LOCAL_READ_MS = "60000";
const { Orchestrator } = await import("@remnic/core/orchestrator");

const ABSTENTION = /none is reliable enough/i;

type Claim = { text: string; confidence: number; mw_success?: number; mw_fail?: number };
type RecallOptions = { gate: boolean; interactive?: boolean; nativeDoc?: string };

async function seed(claims: Claim[], options: RecallOptions) {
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

test("the next recall after an outcome write judges the entity on that outcome", async () => {
  const orchestrator = await seed([STRONG], { gate: true });
  const { storage } = orchestrator;
  const record = async (outcomes: { mw_success: number; mw_fail: number }) => {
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
});

test("with the gate off, recall is unchanged", async () => {
  const context = await recallWith([WEAK, REFUTED], { gate: false });
  assert.match(context, /weakclaim/);
  assert.match(context, /entityclaim/);
  assert.doesNotMatch(context, ABSTENTION);
});
