import assert from "node:assert/strict";
import { test } from "node:test";
import { buildActivationAdjacency } from "./graph-activation-adjacency.js";
import type { GraphEdge } from "./graph.js";

const edge = (from: string, to: string): GraphEdge => ({
  from,
  to,
  type: "entity",
  weight: 1,
  label: "e",
  ts: "2026-01-01T00:00:00.000Z",
});

test("a deadline that expires after link selection stops adjacency materialization", () => {
  const edges = [edge("A.md", "B.md"), edge("A.md", "C.md")];
  let checks = 0;
  // The selection pass checks once for two rows; every later check is past the deadline.
  const adj = buildActivationAdjacency(edges, 0, () => {
    checks += 1;
    return checks > 1;
  });
  assert.equal(adj, null);
});

test("an unexpired deadline builds both directions of each kept link", () => {
  const adj = buildActivationAdjacency([edge("A.md", "B.md"), edge("B.md", "A.md")], 0, () => false);
  assert.deepEqual(
    [...(adj?.entries() ?? [])].map(([node, list]) => [node, list.map((e) => e.to)]),
    [
      ["A.md", ["B.md"]],
      ["B.md", ["A.md"]],
    ],
  );
});
