import assert from "node:assert/strict";
import test from "node:test";
import type { AbstractionNode } from "./abstraction-nodes.js";
import type { CueAnchor } from "./cue-anchors.js";
import { harmonicSearchIndex, harmonicSearchIndexStats, matchingPositions } from "./harmonic-search-index.js";
import { normalizeRecallTokenSet } from "./recall-tokenization.js";

const WORDS = "kestrel marble lantern orbit velvet quartz harbor ember 東京都 タワー the and".split(" ");
let seed = 11;
const random = (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed >> 8) % n;
};
const text = (count: number) => Array.from({ length: count }, () => WORDS[random(WORDS.length)]).join(" ");

function randomGraph(nodeCount: number, anchorCount: number) {
  const nodes = Array.from({ length: nodeCount }, (_, i): AbstractionNode => ({
    schemaVersion: 1,
    // Ids repeat across record days in real stores.
    nodeId: `n${i % (nodeCount - 1)}`,
    recordedAt: "2026-01-01T00:00:00.000Z",
    sessionKey: "s",
    kind: "topic",
    abstractionLevel: "meso",
    title: text(2),
    summary: text(5),
    tags: text(2).split(" "),
    entityRefs: random(2) ? [text(1)] : undefined,
  }));
  const anchors = Array.from({ length: anchorCount }, (_, i): CueAnchor => ({
    schemaVersion: 1,
    anchorId: `a${i}`,
    anchorType: "topic",
    anchorValue: text(2),
    normalizedCue: text(2),
    recordedAt: "2026-01-01T00:00:00.000Z",
    sessionKey: "s",
    nodeRefs: [`n${random(nodeCount - 1)}`],
    tags: text(2).split(" "),
  }));
  return { nodes, anchors };
}

test("the word lookup finds exactly the entries that share a token with the query, in graph order", async () => {
  for (let round = 0; round < 40; round++) {
    const graph = randomGraph(12, 20);
    const index = await harmonicSearchIndex(graph);
    const query = normalizeRecallTokenSet(text(1 + random(3)));
    const overlaps = (fields: object) => Object.values(fields).some((tokens: Set<string>) => [...query].some((token) => tokens.has(token)));
    const bruteForce = (entries: readonly object[]) => entries.flatMap((fields, position) => (overlaps(fields) ? [position] : []));
    assert.deepEqual(matchingPositions(index.nodePostings, query), bruteForce(index.nodeTokens));
    assert.deepEqual(matchingPositions(index.anchorPostings, query), bruteForce(index.anchorTokens));
  }
});

test("an index built from the previous graph equals a fresh one and tokenizes only changed text", async () => {
  const first = randomGraph(30, 40);
  await harmonicSearchIndex(first);
  const changed = {
    nodes: first.nodes.map((node, i) => (i === 3 ? { ...node, title: "a brand new heading" } : { ...node })),
    anchors: first.anchors.map((anchor) => ({ ...anchor })),
  };
  const before = harmonicSearchIndexStats.tokenized;
  const reused = await harmonicSearchIndex(changed, first);
  assert.equal(harmonicSearchIndexStats.tokenized - before, 1, "only the changed title is tokenized again");
  const fresh = await harmonicSearchIndex({ nodes: [...changed.nodes], anchors: [...changed.anchors] });
  assert.deepEqual(reused, fresh);
});

test("overlapping searches share one index build", async () => {
  const graph = randomGraph(10, 10);
  const before = harmonicSearchIndexStats.builds;
  const [left, right] = await Promise.all([harmonicSearchIndex(graph), harmonicSearchIndex(graph)]);
  assert.equal(left, right);
  assert.equal(harmonicSearchIndexStats.builds - before, 1);
});
