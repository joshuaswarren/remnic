/**
 * TF-IDF topic extraction semantics for the single-pass scorer in topics.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { extractTopics } from "./topics.js";
import type { MemoryFile, MemoryFrontmatter } from "./types.js";

function makeMemory(id: string, content: string): MemoryFile {
  const frontmatter: MemoryFrontmatter = {
    id,
    category: "fact",
    created: "2026-08-17T00:00:00.000Z",
    updated: "2026-08-17T00:00:00.000Z",
    source: "extraction",
    confidence: 0.8,
    confidenceTier: "explicit",
    tags: [],
  };
  return { path: `/memories/facts/2026-08-17/${id}.md`, frontmatter, content };
}

test("extractTopics scores terms as Σ(tf) × idf and orders by score", () => {
  const topics = extractTopics([makeMemory("d1", "alpha beta"), makeMemory("d2", "alpha gamma")], 10);
  // doc1: tf(alpha)=0.5, tf(beta)=0.5 · doc2: tf(alpha)=0.5, tf(gamma)=0.5
  // df(alpha)=2 → idf = ln(2/2) = 0 · df(beta)=df(gamma)=1 → idf = ln(2)
  assert.deepEqual(
    topics.map((topic) => topic.term),
    ["beta", "gamma", "alpha"],
    "equal-score terms keep first-seen order; alpha's IDF is zero"
  );
  const byTerm = new Map(topics.map((topic) => [topic.term, topic]));
  assert.ok(Math.abs((byTerm.get("beta")?.score ?? 0) - 0.5 * Math.log(2)) < 1e-12);
  assert.ok(Math.abs((byTerm.get("gamma")?.score ?? 0) - 0.5 * Math.log(2)) < 1e-12);
  assert.equal(byTerm.get("alpha")?.score, 0);
  assert.equal(byTerm.get("beta")?.count, 1);
  assert.equal(byTerm.get("alpha")?.count, 2);
});

test("extractTopics counts repeated terms with tf = count / total terms", () => {
  const topics = extractTopics([makeMemory("d1", "delta delta epsilon"), makeMemory("d2", "zeta eta theta")], 10);
  const delta = topics.find((topic) => topic.term === "delta");
  assert.ok(delta, "delta is a topic");
  // tf(delta) = 2/3 in doc1, df(delta) = 1 → idf = ln(2)
  assert.ok(Math.abs(delta.score - (2 / 3) * Math.log(2)) < 1e-12);
  assert.equal(delta.count, 2);
});

test("extractTopics drops stop words, short tokens and empty memories", () => {
  assert.deepEqual(extractTopics([], 10), []);
  assert.deepEqual(extractTopics([makeMemory("d1", "the and of a an")], 10), []);
  const topics = extractTopics([makeMemory("d1", "ab abcdef"), makeMemory("d2", "abcdef abcdef")], 10);
  assert.deepEqual(
    topics.map((topic) => topic.term),
    ["abcdef"],
    "two-character tokens are not topics"
  );
});

test("extractTopics caps the result at topN", () => {
  const topics = extractTopics(
    [makeMemory("d1", "alpha beta gamma delta"), makeMemory("d2", "epsilon zeta eta theta")],
    3
  );
  assert.equal(topics.length, 3);
  for (let index = 1; index < topics.length; index += 1) {
    assert.ok(topics[index - 1].score >= topics[index].score, "scores stay sorted descending");
  }
});

test("extractTopics clamps invalid topN values without invalid array lengths", () => {
  const memories = [makeMemory("d1", "alpha beta"), makeMemory("d2", "alpha gamma")];
  assert.deepEqual(extractTopics(memories, -1), []);
  assert.deepEqual(extractTopics(memories, Number.NaN), []);
  assert.equal(extractTopics(memories, Number.POSITIVE_INFINITY).length, 3);
  assert.equal(extractTopics(memories, 1.9).length, 1);
});

test("extractTopics scales to a larger corpus without quadratic blow-up", () => {
  // Correctness + a generous wall-clock ceiling; mcp-tool-search-bench.ts
  // carries the measured lookup latency numbers. 500 memories x 30 tokens is
  // ~15k tokens — the old per-document pipeline took seconds on production
  // corpora, so the ceiling only trips on an algorithmic regression.
  const words = [
    "alpha",
    "beta",
    "gamma",
    "delta",
    "memory",
    "recall",
    "project",
    "deadline",
    "transcript",
    "graph",
    "session",
    "token",
    "index",
    "search",
    "vector",
    "embedding",
  ];
  const memories: MemoryFile[] = [];
  for (let index = 0; index < 500; index += 1) {
    const tokens: string[] = [];
    for (let offset = 0; offset < 30; offset += 1) {
      tokens.push(words[(index * 7 + offset * 13) % words.length] ?? "alpha");
    }
    memories.push(makeMemory(`m${index}`, `memory-${index} ${tokens.join(" ")}`));
  }
  const startedAt = performance.now();
  const topics = extractTopics(memories, 50);
  const elapsedMs = performance.now() - startedAt;
  assert.equal(topics.length, 50);
  assert.ok(elapsedMs < 5000, `extractTopics took ${elapsedMs.toFixed(1)}ms on 500 memories`);
});
