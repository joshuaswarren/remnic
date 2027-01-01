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

/** The index built from nothing in two passes: pick the strongest row per link, then list both ends. */
function referenceAdjacency(edges: readonly GraphEdge[], floor: number): Map<string, GraphEdge[]> {
  const adj = new Map<string, GraphEdge[]>();
  const add = (node: string, row: GraphEdge) => adj.set(node, [...(adj.get(node) ?? []), row]);
  const kept = new Map<string, GraphEdge>();
  const strength = (row: GraphEdge) => row.weight * (row.confidence ?? 1);
  for (const row of edges) {
    if ((row.confidence ?? 1) < floor) continue;
    if (row.type === "causal") {
      add(row.from, row);
      continue;
    }
    const key = JSON.stringify([row.type, row.label, ...[row.from, row.to].sort()]);
    const previous = kept.get(key);
    if (!previous || strength(row) > strength(previous)) kept.set(key, row);
  }
  for (const row of kept.values()) {
    add(row.from, row);
    add(row.to, { ...row, from: row.to, to: row.from });
  }
  return adj;
}

const byNode = (adj: Map<string, GraphEdge[]> | null) =>
  [...(adj ?? [])].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Few nodes and labels, so mirrored rows, replacements, self-links and hubs all occur. */
function randomEdges(count: number, seed: number): GraphEdge[] {
  let state = seed;
  const below = (limit: number): number => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const types = ["entity", "time", "causal"] as const;
  return Array.from({ length: count }, () => {
    const row: GraphEdge = {
      from: `n${below(12)}.md`,
      to: `n${below(12)}.md`,
      type: types[below(3)],
      weight: (1 + below(4)) / 4,
      label: `l${below(2)}`,
      ts: "2026-01-01T00:00:00.000Z",
    };
    if (below(2)) row.confidence = below(11) / 10;
    return row;
  });
}

test("edges appended between calls give the same index, in the same order, as one full build", () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const all = randomEdges(160, seed);
    for (const floor of [0, 0.2]) {
      const growing: GraphEdge[] = [];
      for (let start = 0; start < all.length; start += 23) {
        growing.push(...all.slice(start, start + 23));
        assert.deepEqual(
          byNode(buildActivationAdjacency(growing, floor, () => false)),
          byNode(referenceAdjacency(growing, floor)),
          `seed ${seed}, floor ${floor}, ${growing.length} edges`,
        );
      }
    }
  }
});

test("a graph too large for one deadline is finished by later calls", () => {
  const edges = Array.from({ length: 5_000 }, (_, i) => edge(`n${i}.md`, `n${i + 1}.md`));
  const callWithRoomForOneSlice = () => {
    let checks = 0;
    return buildActivationAdjacency(edges, 0, () => {
      checks += 1;
      return checks > 1;
    });
  };
  // Each call gets through 1,024 edges or nodes before its deadline, so no single call can finish.
  let adj = callWithRoomForOneSlice();
  assert.equal(adj, null);
  for (let call = 2; call <= 12 && !adj; call += 1) adj = callWithRoomForOneSlice();
  assert.ok(adj, "twelve short calls finish the graph");
  // Compared as text: a failed deepEqual spends minutes printing 5,000 nodes.
  assert.ok(JSON.stringify(byNode(adj)) === JSON.stringify(byNode(referenceAdjacency(edges, 0))));
});

test("a hub's build cost follows its links, not their square", () => {
  const spokes = Array.from({ length: 4_000 }, (_, i) => `s${i}.md`);
  const mirrored = [
    ...spokes.map((spoke) => ({ ...edge("hub.md", spoke), confidence: 0.5 })),
    // Each stronger mirror replaces a row somewhere in the hub's list.
    ...spokes.map((spoke) => edge(spoke, "hub.md")),
    ...spokes.map((spoke): GraphEdge => ({ ...edge("hub.md", spoke), type: "causal" })),
  ];
  let endpointReads = 0;
  const counted = mirrored.map((row) =>
    Object.defineProperty({ ...row }, "to", {
      enumerable: true,
      get: () => {
        endpointReads += 1;
        return row.to;
      },
    }),
  );
  const adj = buildActivationAdjacency(counted, 0, () => false);
  assert.equal(adj?.get("hub.md")?.length, 8_000);
  assert.ok(endpointReads < mirrored.length * 10, `${endpointReads} endpoint reads for ${mirrored.length} rows`);
});

test("dense entity links keep exact row order without rescanning a hub on every insert", (t) => {
  const nodes = Array.from({ length: 129 }, (_, i) => `n${i}.md`);
  // Grow all degrees together, so even the shorter list is long.
  const rows = Array.from({ length: 64 }, (_, offset) =>
    nodes.map((from, i) => edge(from, nodes[(i + offset + 1) % nodes.length]!)),
  ).flat();
  let reads = 0;
  const growing = rows.map((row) => ({
    ...row,
    get to() {
      reads += 1;
      return row.to;
    },
  }));
  const adj = buildActivationAdjacency(growing, 0, () => false);
  t.diagnostic(`${reads} endpoint reads for ${rows.length} dense links`);
  assert.ok(reads < rows.length * 24);
  assert.deepEqual(byNode(adj), byNode(referenceAdjacency(rows, 0)));

  const extra: GraphEdge[] = [
    { ...edge("n1.md", "n0.md"), weight: 2 },
    { ...edge("n0.md", "n1.md"), weight: 0.5 },
    { ...edge("n0.md", "n1.md"), type: "time" },
    { ...edge("n0.md", "n1.md"), label: "another" },
    edge("n0.md", "n0.md"),
    { ...edge("n0.md", "n0.md"), weight: 3 },
  ];
  growing.push(...extra);
  assert.deepEqual(
    byNode(buildActivationAdjacency(growing, 0, () => false)),
    byNode(referenceAdjacency([...rows, ...extra], 0)),
  );
});

test("an unchanged edge list is not walked again", () => {
  let reads = 0;
  const edges = [edge("A.md", "B.md"), edge("B.md", "C.md")].map((row) =>
    Object.defineProperty({ ...row }, "type", {
      enumerable: true,
      get: () => {
        reads += 1;
        return row.type;
      },
    }),
  );
  const first = buildActivationAdjacency(edges, 0, () => false);
  const readsToBuild = reads;
  assert.ok(readsToBuild > 0);
  assert.equal(buildActivationAdjacency(edges, 0, () => false), first);
  assert.equal(reads, readsToBuild);
  // A different floor keeps different edges, so it has its own index.
  assert.notEqual(buildActivationAdjacency(edges, 0.5, () => false), first);
});
