import assert from "node:assert/strict";
import { test } from "node:test";

import type { DeepRecallEntry } from "./deep-recall.js";
import {
  applyTtcScoring,
  fisherLdaScores,
  ndcgAtK,
  rdrGlobalReadout,
  recallAtK,
  reciprocalRankFusion,
  rocchioPrfScores,
  sparseSoftmaxWeights,
  termFreq,
} from "./deep-recall-ttc-scoring.js";

test("sparseSoftmaxWeights concentrates mass on the leader at low tau", () => {
  const weights = sparseSoftmaxWeights(
    new Map([
      ["a", 0.2],
      ["b", 0.9],
    ]),
    0.05,
  );
  assert.ok((weights.get("b") ?? 0) > (weights.get("a") ?? 0));
  const sum = [...weights.values()].reduce((acc, value) => acc + value, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6);
});

test("rdrGlobalReadout averages traversal levels", () => {
  const fused = rdrGlobalReadout([
    new Map([
      ["m1", 0.2],
      ["m2", 0.8],
    ]),
    new Map([
      ["m1", 0.7],
      ["m2", 0.1],
    ]),
  ]);
  assert.ok(fused.has("m1"));
  assert.ok(fused.has("m2"));
});

test("reciprocalRankFusion boosts items ranked highly in multiple lists", () => {
  const fused = reciprocalRankFusion([
    ["a", "b", "c"],
    ["b", "a", "d"],
    ["b", "c", "a"],
  ]);
  assert.ok((fused.get("b") ?? 0) > (fused.get("d") ?? 0));
});

test("TTC scoring improves Recall@5 and nDCG@10 over baseline on synthetic multi-hop set", () => {
  const entries: DeepRecallEntry[] = [
    { memoryId: "noise-1", content: "unrelated kitchen inventory spreadsheet", score: 0.95, origin: "seed" },
    { memoryId: "noise-2", content: "random meeting notes about lunch", score: 0.9, origin: "seed" },
    { memoryId: "noise-3", content: "office plant watering schedule", score: 0.85, origin: "seed" },
    { memoryId: "noise-4", content: "holiday party invitation draft", score: 0.82, origin: "seed" },
    { memoryId: "hop-1", content: "graph traversal anchor quantum battery milestone", score: 0.55, origin: "expand" },
    { memoryId: "hop-2", content: "multi-hop recall scoring workbook quantum battery", score: 0.5, origin: "expand" },
    { memoryId: "hop-3", content: "quantum battery safety validation deep recall", score: 0.45, origin: "expand" },
  ];
  const relevant = new Set(["hop-1", "hop-2", "hop-3"]);
  const baseline = [...entries].sort((a, b) => b.score - a.score).map((entry) => entry.memoryId);
  const ttc = applyTtcScoring({
    query: "quantum battery multi-hop recall scoring",
    entries,
    levelSnapshots: [
      new Map([
        ["noise-1", 0.95],
        ["noise-2", 0.9],
        ["noise-3", 0.85],
        ["noise-4", 0.82],
      ]),
      new Map([
        ["noise-1", 0.95],
        ["noise-2", 0.9],
        ["noise-3", 0.85],
        ["noise-4", 0.82],
        ["hop-1", 0.55],
      ]),
      new Map([
        ["noise-1", 0.95],
        ["noise-2", 0.9],
        ["noise-3", 0.85],
        ["noise-4", 0.82],
        ["hop-1", 0.55],
        ["hop-2", 0.5],
        ["hop-3", 0.45],
      ]),
    ],
  }).map((entry) => entry.memoryId);
  const baselineR5 = recallAtK(baseline, relevant, 5);
  const ttcR5 = recallAtK(ttc, relevant, 5);
  const baselineNdcg = ndcgAtK(baseline, relevant, 10);
  const ttcNdcg = ndcgAtK(ttc, relevant, 10);
  assert.ok(ttcR5 > baselineR5, `Recall@5 ${ttcR5} must beat baseline ${baselineR5}`);
  assert.ok(ttcNdcg > baselineNdcg, `nDCG@10 ${ttcNdcg} must beat baseline ${baselineNdcg}`);
});

test("termFreq preserves non-Latin and accented Latin tokens with term counts", () => {
  const tf = termFreq("Безопасность батареи, безопасность! café cafe\u0301 中文 中文 42");
  assert.equal(tf.get("безопасность"), 2);
  assert.equal(tf.get("батареи"), 1);
  assert.equal(tf.get("café"), 2);
  assert.equal(tf.get("中文"), 2);
  assert.equal(tf.get("42"), 1);
  assert.equal(tf.size, 5);
});

test("TTC scoring ranks matching Cyrillic seed above unrelated expansion", () => {
  const entries: DeepRecallEntry[] = [
    { memoryId: "z", content: "безопасность батареи", score: 0.9, origin: "seed" },
    { memoryId: "a", content: "меню обеда", score: 0.72, origin: "expand" },
  ];
  const ranked = applyTtcScoring({
    query: "безопасность батареи",
    entries,
    levelSnapshots: [
      new Map([
        ["z", 0.9],
        ["a", 0.72],
      ]),
    ],
  });
  assert.equal(ranked.slice(0, 1)[0]?.memoryId, "z");
});

test("empty or uniform lexical signals do not override readout ranking by memoryId", () => {
  const punctuationEntries: DeepRecallEntry[] = [
    { memoryId: "z", content: "!!!", score: 0.9, origin: "seed" },
    { memoryId: "a", content: "???", score: 0.72, origin: "expand" },
  ];
  const punctuationRanked = applyTtcScoring({
    query: "!!!",
    entries: punctuationEntries,
    levelSnapshots: [
      new Map([
        ["z", 0.9],
        ["a", 0.72],
      ]),
    ],
  });
  assert.deepEqual(
    punctuationRanked.map((entry) => entry.memoryId),
    ["z", "a"],
  );

  const tiedLexicalEntries: DeepRecallEntry[] = [
    { memoryId: "z", content: "alpha", score: 0.9, origin: "seed" },
    { memoryId: "a", content: "beta", score: 0.72, origin: "expand" },
  ];
  const tiedLexicalRanked = applyTtcScoring({
    query: "!!!",
    entries: tiedLexicalEntries,
    levelSnapshots: [
      new Map([
        ["z", 0.9],
        ["a", 0.72],
      ]),
    ],
  });
  assert.deepEqual(
    tiedLexicalRanked.map((entry) => entry.memoryId),
    ["z", "a"],
  );

  const partialZeroEntries: DeepRecallEntry[] = [
    { memoryId: "z", content: "alpha", score: 0.9, origin: "seed" },
    { memoryId: "b", content: "!!!", score: 0.8, origin: "seed" },
    { memoryId: "a", content: "???", score: 0.7, origin: "expand" },
  ];
  const partialZeroRanked = applyTtcScoring({
    query: "alpha",
    entries: partialZeroEntries,
    levelSnapshots: [
      new Map([
        ["z", 0.9],
        ["b", 0.8],
        ["a", 0.7],
      ]),
    ],
    tau: 0.2,
  });
  assert.deepEqual(
    partialZeroRanked.map((entry) => entry.memoryId),
    ["z", "b", "a"],
  );
});

test("shared docTermFreqs produce identical Rocchio and LDA scores", () => {
  const contents = new Map([
    ["a", "quantum battery recall scoring quantum quantum"],
    ["b", "battery safety validation notes"],
    ["c", "unrelated lunch menu planning"],
    ["d", "recall scoring workbook deep recall"],
  ]);
  const seed = new Map([
    ["a", 0.9],
    ["b", 0.7],
    ["c", 0.5],
    ["d", 0.3],
  ]);
  const shared = new Map<string, ReadonlyMap<string, number>>();
  for (const [id, content] of contents) shared.set(id, termFreq(content));
  assert.deepEqual(
    rocchioPrfScores("quantum recall", contents, seed, shared),
    rocchioPrfScores("quantum recall", contents, seed),
  );
  assert.deepEqual(
    fisherLdaScores(contents, seed, shared),
    fisherLdaScores(contents, seed),
  );
});
