import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "@remnic/core/config";
import { calibratedConfidence } from "@remnic/core/memory-worth";
import { entityMentionEpoch } from "../packages/remnic-core/src/entity-mention-epoch.js";
import { settleEntityMentionIndex } from "../packages/remnic-core/src/entity-mention-index-cache.js";
import { Orchestrator } from "@remnic/core/orchestrator";

const ABSTENTION = /none is reliable enough/i;

type Claim = { text: string; confidence: number; mw_success?: number; mw_fail?: number };

async function recallWith(claims: Claim[], options: { gate: boolean; interactive?: boolean }) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-confidence-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      chunkingEnabled: false,
      initGateTimeoutMs: 1_000,
      entityRetrievalEnabled: true,
      knowledgeIndexEnabled: false,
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
  return orchestrator.recall("What does Project Orion ship?", "confidence", {
    ...(options.interactive ? { interactiveRecall: true } : { mode: "full" as const }),
  });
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

test("only a confidence-tier change moves the entity mention epoch", () => {
  const base = { entityRef: "project-orion", origin: "extraction", confidence: 0.9 };
  // Same tier (implied, 0.9 -> 0.825): outcome bookkeeping must not force a mention rescan.
  assert.equal(entityMentionEpoch.neutral(base, { ...base, mw_success: 1, mw_fail: 1 }), true);
  // implied -> speculative (0.225), and back up again.
  assert.equal(entityMentionEpoch.neutral(base, { ...base, mw_success: 0, mw_fail: 6 }), false);
  assert.equal(entityMentionEpoch.neutral({ ...base, confidence: 0.2 }, { ...base, confidence: 0.2, mw_success: 6 }), false);
  assert.equal(entityMentionEpoch.neutral(base, { ...base, confidence: 0.3 }), false);
});

test("an outcome write after the entity index is warm reaches the entity hints", async () => {
  // Index built while the claim reads at 0.9; six failures then move it to the speculative tier.
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-confidence-warm-"));
  const orchestrator = new Orchestrator(
    parseConfig({
      openaiApiKey: "sk-test",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      chunkingEnabled: false,
      initGateTimeoutMs: 1_000,
      entityRetrievalEnabled: true,
      knowledgeIndexEnabled: false,
      recallConfidenceGateEnabled: true,
      recallConfidenceGateThreshold: 0,
    }),
  );
  const { storage } = orchestrator;
  const entityRef = await storage.writeEntity("Project Orion", "project", ["Project Orion ships entityclaim."]);
  const { id } = await storage.writeMemory("fact", REFUTED.text, { confidence: REFUTED.confidence, entityRef, tags: ["orion"] });
  const ask = () => orchestrator.recall("What does Project Orion ship?", "confidence", { mode: "full" });
  assert.match(await ask(), /refutedclaim/, "a 0.9 claim is stated while the index is warm");
  const memory = (await storage.readAllMemories()).find((m) => m.frontmatter.id === id);
  assert.ok(memory);
  await storage.writeMemoryFrontmatter(memory, { mw_success: 0, mw_fail: 6 });
  // The warm index may serve one recall while it rebuilds, as for any mention change; it must then catch up.
  await ask();
  await settleEntityMentionIndex();
  const after = await ask();
  assert.match(after, ABSTENTION);
  assert.doesNotMatch(after, /refutedclaim|entityclaim/, "the entity hints must not keep stating the refuted claim");
});

test("with the gate off, recall is unchanged", async () => {
  const context = await recallWith([WEAK, REFUTED], { gate: false });
  assert.match(context, /weakclaim/);
  assert.match(context, /entityclaim/);
  assert.doesNotMatch(context, ABSTENTION);
});
