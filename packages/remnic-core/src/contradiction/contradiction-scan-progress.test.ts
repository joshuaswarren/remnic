import assert from "node:assert/strict";
import test from "node:test";

import type { PluginConfig } from "../types.js";
import type { MemoryFile } from "../types.js";
import { computePairId } from "./contradiction-review.js";
import type { ContradictionPair } from "./contradiction-review.js";
import { generatePairs } from "./contradiction-scan.js";

function memory(id: string, entityRef: string): MemoryFile {
  return {
    path: `/memories/${id}.md`,
    content: `content for ${id}`,
    frontmatter: {
      id,
      category: "fact",
      created: "2026-05-17T00:00:00.000Z",
      updated: "2026-05-17T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
      entityRef,
    },
  };
}

// SAFETY: literal carries every contradictionScan field; the assertion ties it to PluginConfig so a schema change fails typecheck here.
const scanConfig = {
  enabled: true,
  cooldownDays: 30,
  maxPairsPerRun: 2,
  topicOverlapFloor: 0,
  similarityFloor: 0,
} as PluginConfig["contradictionScan"];

function judgedPair(
  idA: string,
  idB: string,
  hashes: Map<string, string>,
  extra: Partial<ContradictionPair> = {}
): ContradictionPair {
  return {
    pairId: `${idA}:${idB}`,
    memoryIds: [idA, idB],
    verdict: "contradicts",
    rationale: "test",
    confidence: 0.9,
    detectedAt: "2026-12-25T00:00:00.000Z",
    memoryContentHashes: Object.fromEntries([idA, idB].map((id) => [id, hashes.get(id) ?? ""])),
    ...extra,
  };
}

test("generatePairs spends its cap on unseen pairs while judged pairs wait for review (#4084)", async () => {
  const memories = ["m1", "m2", "m3", "m4"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  const stored = new Map<string, ContradictionPair>();
  const getExistingPair = (pairId: string): ContradictionPair | undefined => stored.get(pairId);

  const judged: string[] = [];
  for (let run = 1; run <= 4; run++) {
    const { pairs } = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
    for (const pair of pairs) {
      const [a, b] = [pair.idA, pair.idB].sort();
      stored.set(computePairId(a, b), judgedPair(a, b, hashes));
      judged.push(`${a}:${b}`);
    }
    if (run === 1) assert.deepEqual(judged, ["m1:m2", "m1:m3"]);
    if (run === 2) assert.deepEqual(judged, ["m1:m2", "m1:m3", "m1:m4", "m2:m3"]);
    if (run === 3) assert.deepEqual(judged, ["m1:m2", "m1:m3", "m1:m4", "m2:m3", "m2:m4", "m3:m4"]);
    if (run === 4) {
      assert.equal(pairs.length, 0);
      assert.equal(judged.length, 6);
    }
  }
  // Every pair of the four memories was judged exactly once: the cap made progress instead
  // of re-judging the same queue-bound pairs every run.
  assert.equal(new Set(judged).size, 6);
});

test("a finally resolved pair stays final even when one of its memories changes (#4084)", async () => {
  const memories = ["m1", "m2"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  const stored = new Map<string, ContradictionPair>();
  stored.set(computePairId("m1", "m2"), judgedPair("m1", "m2", hashes, { resolution: "keep-a" }));
  const getExistingPair = (pairId: string): ContradictionPair | undefined => stored.get(pairId);

  const unchanged = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
  assert.equal(unchanged.pairs.length, 0);

  // Deliberate finality (issue #2371): a terminal resolution leaves the unresolved queue
  // for good, so even an edit to one of the memories does not re-propose the pair.
  hashes.set("m1", "hash-after-edit");
  const reopened = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
  assert.equal(reopened.pairs.length, 0);
});

test("an independent verdict still cools down through lastReviewedAt, unchanged (#4084)", async () => {
  const memories = ["m1", "m2"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  const stored = new Map<string, ContradictionPair>();
  stored.set(
    computePairId("m1", "m2"),
    judgedPair("m1", "m2", hashes, { verdict: "contradicts", lastReviewedAt: new Date().toISOString() })
  );
  const getExistingPair = (pairId: string): ContradictionPair | undefined => stored.get(pairId);

  const result = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
  // A pair the user just reviewed keeps its cooldown even though the verdict is actionable.
  assert.equal(result.pairs.length, 0);
});

test("non-finite embedding scores cannot consume the judge budget", async () => {
  const memories = ["m1", "m2", "m3", "m4"].map((id) => memory(id, `entity:${id}`));
  const config = { ...scanConfig, maxPairsPerRun: 1, topicOverlapFloor: 0.5, similarityFloor: 0.8 };
  for (const malformed of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const { pairs } = await generatePairs(memories, () => undefined, config, undefined, new Map(), async (content) =>
      content === memories[0].content
        ? [{ id: "m2", score: malformed }, { id: "m3", score: 0.8 }, { id: "m4", score: 0.79 }]
        : [],
    );
    assert.deepEqual(pairs.map(({ idA, idB }) => [idA, idB]), [["m1", "m3"]]);
  }
});

test("maxPairsPerRun 0 candidates nothing (#4084 edge)", async () => {
  const memories = ["m1", "m2"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  // SAFETY: spread of scanConfig preserves the full config shape; only maxPairsPerRun is overridden for the zero-cap edge.
  const zero = { ...scanConfig, maxPairsPerRun: 0 } as typeof scanConfig;
  const result = await generatePairs(memories, () => undefined, zero, undefined, hashes);
  assert.deepEqual(result.pairs, []);
  assert.equal(result.skipped, 0);
});

test("a waiting verdict stored without hashes cannot show what it covers: it is judged again", async () => {
  // contradiction-review-state: a stand-in for a pair no model classified does not wait
  // on the user, and a waiting verdict stored without hashes cannot show what it covers.
  const memories = ["m1", "m2"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  const stored = new Map<string, ContradictionPair>();
  const legacy = judgedPair("m1", "m2", hashes);
  legacy.memoryContentHashes = undefined; // an entry stored before the queue kept hashes
  stored.set(computePairId("m1", "m2"), legacy);
  const result = await generatePairs(memories, (pairId) => stored.get(pairId), scanConfig, undefined, hashes);
  assert.equal(result.pairs.length, 1);
});

test("a hash change reopens a pair that was held back (#4084 edge)", async () => {
  const memories = ["m1", "m2"].map((id) => memory(id, "entity:shared"));
  const hashes = new Map(memories.map((m) => [m.frontmatter.id ?? "", `hash-${m.frontmatter.id}`]));
  const stored = new Map<string, ContradictionPair>();
  stored.set(computePairId("m1", "m2"), judgedPair("m1", "m2", hashes));
  const getExistingPair = (pairId: string): ContradictionPair | undefined => stored.get(pairId);

  const held = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
  assert.equal(held.pairs.length, 0);

  hashes.set("m2", "hash-after-edit");
  const reopened = await generatePairs(memories, getExistingPair, scanConfig, undefined, hashes);
  assert.equal(reopened.pairs.length, 1);
});
