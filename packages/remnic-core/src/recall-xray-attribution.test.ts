/**
 * Tests for the counterfactual logprob-drop attribution diagnostic
 * (issue #15827, Workbook #231).  Covers:
 *
 *   - `lexicalLogprobScorer()` — smoothed unigram proxy semantics.
 *   - `computeCounterfactualAttribution()` — leave-one-out accounting:
 *     unique-signal attribution, correlated-chunk credit splitting,
 *     harmful chunks, scorer injection, scorer call count.
 *   - Snapshot schema round-trip: the per-result + snapshot-level
 *     `counterfactualAttribution` fields survive `buildXraySnapshot`.
 *   - Renderers emit the attribution line only when the field is present.
 *
 * Fixtures are synthetic; no real recall or storage is exercised.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  computeCounterfactualAttribution,
  lexicalLogprobScorer,
  type RecallAttributionScorer,
} from "./recall-xray-attribution.js";
import { buildXraySnapshot, type RecallXrayResult } from "./recall-xray.js";
import { renderXrayMarkdown, renderXrayText } from "./recall-xray-renderer.js";

const QUERY = "which files hold the rate limiter";

test("lexicalLogprobScorer: empty target scores 0", () => {
  assert.equal(lexicalLogprobScorer({ query: "", memories: ["a b c"] }), 0);
});

test("lexicalLogprobScorer: context covering target tokens scores higher", () => {
  const covered = lexicalLogprobScorer({
    query: QUERY,
    memories: ["the rate limiter lives in middleware.ts", "unrelated note"],
  });
  const uncovered = lexicalLogprobScorer({
    query: QUERY,
    memories: ["unrelated note", "another unrelated note"],
  });
  assert.ok(covered > uncovered, `${covered} should exceed ${uncovered}`);
});

test("lexicalLogprobScorer: more coverage of the same signal scores higher", () => {
  const sparse = lexicalLogprobScorer({
    query: QUERY,
    memories: ["rate limiter"],
  });
  const rich = lexicalLogprobScorer({
    query: QUERY,
    memories: ["rate limiter", "rate limiter sits in middleware"],
  });
  assert.ok(rich > sparse);
});

test("lexicalLogprobScorer: answer target overrides the query", () => {
  const answer = "middleware.ts holds the rate limiter";
  const scored = lexicalLogprobScorer({
    query: "totally different query",
    answer,
    memories: ["middleware.ts holds the rate limiter"],
  });
  // The answer's every token is covered; the query's tokens are ignored.
  const answerOnly = lexicalLogprobScorer({
    query: QUERY,
    answer,
    memories: ["middleware.ts holds the rate limiter"],
  });
  assert.equal(scored, answerOnly);
});

test("lexicalLogprobScorer: disjoint vocabularies score a finite 0", () => {
  const score = lexicalLogprobScorer({
    query: "zzz qqq vvv",
    memories: ["aaa bbb ccc"],
  });
  assert.equal(score, 0);
});

test("lexicalLogprobScorer: noise chunks are dilution-free", () => {
  const signal = "rate limiter sits in middleware";
  const alone = lexicalLogprobScorer({ query: QUERY, memories: [signal] });
  const withNoise = lexicalLogprobScorer({
    query: QUERY,
    memories: [signal, "unrelated filler", "more unrelated filler"],
  });
  assert.equal(withNoise, alone);
});

test("computeCounterfactualAttribution: the chunk carrying unique signal owns the drop", async () => {
  const chunks = [
    { id: "carrier", text: "the rate limiter lives in middleware.ts" },
    { id: "noise-1", text: "the sky is blue and water is wet" },
    { id: "noise-2", text: "meetings run long on fridays" },
  ];
  const out = await computeCounterfactualAttribution(chunks, { query: QUERY });
  assert.equal(out.chunks.length, 3);
  const carrier = out.chunks[0];
  assert.ok(carrier.drop > 0, "removing the carrier must drop support");
  assert.ok(
    carrier.drop > out.chunks[1].drop && carrier.drop > out.chunks[2].drop,
    "unique-signal chunk must own the largest drop",
  );
  assert.ok(carrier.share !== null && carrier.share > 0.5);
  const shareSum = out.chunks.reduce((s, c) => s + (c.share ?? 0), 0);
  assert.ok(Math.abs(shareSum - 1) < 1e-9, `shares must sum to 1, got ${shareSum}`);
});

test("computeCounterfactualAttribution: correlated chunks split credit", async () => {
  const text = "the rate limiter lives in middleware.ts";
  const out = await computeCounterfactualAttribution(
    [
      { id: "a", text },
      { id: "b", text },
      { id: "noise", text: "unrelated filler words" },
    ],
    { query: QUERY },
  );
  const [a, b, noise] = out.chunks;
  // Each duplicate alone carries ~half of the removable signal.
  assert.ok(a.share !== null && b.share !== null);
  assert.ok(Math.abs(a.share - b.share) < 0.05, `correlated chunks should split ~evenly, got ${a.share} vs ${b.share}`);
  assert.ok(noise.share === 0 || (noise.share ?? 0) < 0.2);
});

test("computeCounterfactualAttribution: a chunk that hurts reports negative drop and no share", async () => {
  // A custom scorer that *prefers* fewer memories models a harmful chunk.
  const scorer: RecallAttributionScorer = ({ memories }) => 10 - memories.length;
  const out = await computeCounterfactualAttribution(
    [
      { id: "harmful", text: "x" },
      { id: "also-harmful", text: "y" },
    ],
    { query: "q" },
    scorer,
  );
  assert.equal(out.chunks[0].drop, -1);
  assert.equal(out.chunks[0].share, null, "no positive drops → share is null, not 0");
  assert.equal(out.chunks[1].share, null);
});

test("computeCounterfactualAttribution: injected scorer sees leave-one-out sets", async () => {
  const seen: number[] = [];
  const scorer: RecallAttributionScorer = ({ memories }) => {
    seen.push(memories.length);
    return memories.length;
  };
  const chunks = [
    { id: "a", text: "t" },
    { id: "b", text: "t" },
    { id: "c", text: "t" },
  ];
  const out = await computeCounterfactualAttribution(chunks, { query: "q" }, scorer);
  // 1 baseline + 3 removals = n+1 calls.
  assert.deepEqual(seen.sort((x, y) => x - y), [2, 2, 2, 3]);
  assert.equal(out.baseline, 3);
  for (const chunk of out.chunks) assert.equal(chunk.drop, 1);
});

test("computeCounterfactualAttribution: empty chunk list returns baseline only", async () => {
  const out = await computeCounterfactualAttribution([], { query: QUERY });
  assert.deepEqual(out.chunks, []);
  assert.equal(out.baseline, lexicalLogprobScorer({ query: QUERY, memories: [] }));
});

test("buildXraySnapshot: counterfactualAttribution survives the result clone", () => {
  const result: RecallXrayResult = {
    memoryId: "m1",
    path: "2026-12-21/fact.md",
    servedBy: "hybrid",
    scoreDecomposition: { final: 0.9 },
    admittedBy: [],
    counterfactualAttribution: { scoreDrop: 1.25, share: 0.8 },
  };
  const snapshot = buildXraySnapshot({ query: "q", results: [result] });
  assert.deepEqual(snapshot.results[0]!.counterfactualAttribution, {
    scoreDrop: 1.25,
    share: 0.8,
  });
});

test("buildXraySnapshot: null share is preserved; malformed values are dropped", () => {
  const withNull: RecallXrayResult = {
    memoryId: "m1",
    path: "p",
    servedBy: "hybrid",
    scoreDecomposition: { final: 0.5 },
    admittedBy: [],
    counterfactualAttribution: { scoreDrop: -0.5, share: null },
  };
  const snapshot = buildXraySnapshot({ query: "q", results: [withNull] });
  assert.deepEqual(snapshot.results[0]!.counterfactualAttribution, {
    scoreDrop: -0.5,
    share: null,
  });

  // SAFETY: deliberately malformed counterfactualAttribution (NaN scoreDrop)
  // to prove the clone drops non-finite values a typed caller cannot express.
  const malformed = {
    ...withNull,
    counterfactualAttribution: { scoreDrop: Number.NaN, share: 0.5 },
  } as RecallXrayResult;
  const cleaned = buildXraySnapshot({ query: "q", results: [malformed] });
  assert.equal(cleaned.results[0]!.counterfactualAttribution, undefined);
});

function snapshotWithAttribution() {
  const result: RecallXrayResult = {
    memoryId: "m1",
    path: "p",
    servedBy: "direct-answer",
    scoreDecomposition: { final: 1 },
    admittedBy: ["tier"],
    counterfactualAttribution: { scoreDrop: 2.5, share: 1 },
  };
  return buildXraySnapshot({
    query: "q",
    results: [result],
  });
}

test("renderer: text + markdown emit the per-result attribution line when present", () => {
  const snapshot = {
    ...snapshotWithAttribution(),
    counterfactualAttribution: {
      mode: "leave-one-out" as const,
      scorer: "lexical-logprob-proxy",
      target: "answer" as const,
      baseline: -12.5,
      scored: 3,
      latencyMs: 4,
    },
  };
  const text = renderXrayText(snapshot);
  assert.match(text, /attribution: leave-one-out scorer=lexical-logprob-proxy target=answer/);
  assert.match(text, /attribution: drop=2\.5000 share=1\.0000/);
  const markdown = renderXrayMarkdown(snapshot);
  assert.match(markdown, /\*\*Attribution \(counterfactual\):\*\* drop=2\.5000 share=1\.0000/);
  assert.match(markdown, /\| Attribution \| leave-one-out/);
});

test("renderer: no attribution lines when the fields are absent", () => {
  const snapshot = buildXraySnapshot({
    query: "q",
    results: [{
      memoryId: "m1",
      path: "p",
      servedBy: "hybrid",
      scoreDecomposition: { final: 0.5 },
      admittedBy: [],
    }],
  });
  assert.doesNotMatch(renderXrayText(snapshot), /attribution/);
  assert.doesNotMatch(renderXrayMarkdown(snapshot), /Attribution/);
});
