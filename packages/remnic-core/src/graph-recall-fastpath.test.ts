import assert from "node:assert/strict";
import test from "node:test";

import {
  extractGraphEdges,
  queryGraph,
  type MemoryEdgeSource,
  type RemnicGraph,
  type RemnicGraphNode,
} from "./graph-retrieval.js";

/**
 * Parity + edge-case coverage for the graph-recall fast path:
 *
 *   - `extractGraphEdges` collects each memory's `[Source: agent=...]`
 *     citations during the entity-claim pre-scan and replays them in the
 *     authored-by pass (one regex scan per content instead of two). These
 *     tests pin the observable output for the cases a shared scan could
 *     break: per-record isolation, match ordering, agent-less citations,
 *     and self-agent citations.
 *   - `queryGraph` iterates rank maps with a fresh `next` per round.
 *     Sequential calls must be byte-identical.
 */

function sortedEdges(result: ReturnType<typeof extractGraphEdges>) {
  return result.edges.map((e) => `${e.from}->${e.to}:${e.type}`).sort();
}

function sortedNodes(result: ReturnType<typeof extractGraphEdges>) {
  return [...result.nodes.values()].map((n) => `${n.id}:${n.type}`).sort();
}

test("extractGraphEdges replays per-record citations — shared memory ids stay isolated", () => {
  // Two records with the SAME id but different citation content. The
  // citation replay is indexed by input position, not by memory id, so
  // each record must contribute exactly its own authored-by edges.
  const memories: MemoryEdgeSource[] = [
    { id: "mem/dup", content: "first [Source: agent=writer-a]" },
    { id: "mem/dup", content: "second [Source: agent=writer-b]" },
    { id: "mem/other", content: "plain" },
  ];
  const result = extractGraphEdges(memories);
  const edges = result.edges.filter((e) => e.type === "authored-by");
  assert.equal(edges.length, 2);
  assert.deepEqual(
    edges.map((e) => e.to),
    ["agent:writer-a", "agent:writer-b"],
  );
  assert.ok(edges.every((e) => e.from === "mem/dup"));
});

test("extractGraphEdges preserves citation match order across a single content", () => {
  const memories: MemoryEdgeSource[] = [
    {
      id: "mem/multi",
      content:
        "lead [Source: agent=alpha, turn=1] mid [Source: agent=beta] tail [Source: agent=alpha]",
    },
  ];
  const result = extractGraphEdges(memories);
  const edges = result.edges.filter((e) => e.type === "authored-by");
  // addEdge dedupes exact duplicates: alpha appears twice in the content
  // but yields one edge; insertion order follows first occurrence.
  assert.deepEqual(
    edges.map((e) => e.to),
    ["agent:alpha", "agent:beta"],
  );
});

test("extractGraphEdges reads the body once and uses the last nonempty agent field", () => {
  let reads = 0;
  const result = extractGraphEdges([
    {
      id: "mem/source",
      get content() {
        reads += 1;
        return "[Source: agent=old, Agent = current=writer, agent= , turn=8, note] [Source: Agent=other]";
      },
    },
  ]);
  assert.deepEqual(
    result.edges.map((edge) => edge.to),
    ["agent:current=writer", "agent:other"],
  );
  assert.equal(reads, 1);
});

test("extractGraphEdges ignores citations without an agent field", () => {
  const memories: MemoryEdgeSource[] = [
    { id: "mem/no-agent", content: "body [Source:,turn=3, model=x,]" },
  ];
  const result = extractGraphEdges(memories);
  assert.deepEqual(sortedEdges(result), []);
  assert.deepEqual(sortedNodes(result), ["mem/no-agent:memory"]);
});

test("extractGraphEdges drops self-agent citations without creating a node", () => {
  const memories: MemoryEdgeSource[] = [
    { id: "agent:me", content: "self [Source: agent=me]" },
  ];
  const result = extractGraphEdges(memories);
  assert.deepEqual(sortedEdges(result), []);
  // The memory node wins; no `agent:me` entity node may be materialized.
  assert.deepEqual(sortedNodes(result), ["agent:me:memory"]);
});

test("extractGraphEdges keeps entityClaimed behavior: agent id blocks a memory target", () => {
  // `mem/b` cites `agent=shared`, claiming the `agent:shared` id;
  // `mem/a` tries to supersede that same id. The claim set is built
  // before any edge is emitted, so the rejection holds in both orders.
  const forward: MemoryEdgeSource[] = [
    { id: "mem/a", supersedes: "agent:shared" },
    { id: "mem/b", content: "[Source: agent=shared]" },
  ];
  const backward = [...forward].reverse();
  for (const memories of [forward, backward]) {
    const result = extractGraphEdges(memories, { includeDanglingEdges: true });
    assert.deepEqual(
      sortedEdges(result),
      ["mem/b->agent:shared:authored-by"],
      `supersedes into an agent-claimed id must be rejected (order-independent)`,
    );
  }
});

test("extractGraphEdges citation replay matches all-stopword and mixed fields", () => {
  const memories: MemoryEdgeSource[] = [
    {
      id: "mem/rich",
      entityRef: "person:jane",
      supersedes: "mem/old",
      content: "note [Source: agent=bot, turn=9, model=m] end",
    },
    { id: "mem/old" },
  ];
  const result = extractGraphEdges(memories);
  assert.deepEqual(
    sortedEdges(result),
    [
      "mem/rich->agent:bot:authored-by",
      "mem/rich->mem/old:supersedes",
      "mem/rich->person:jane:mentions",
    ],
  );
  assert.deepEqual(
    sortedNodes(result),
    ["agent:bot:entity", "mem/old:memory", "mem/rich:memory", "person:jane:entity"],
  );
});

// ---------------------------------------------------------------------------
// queryGraph — independent reference PPR used for numerical parity checks.
// Deliberately uses plain-object vectors and different iteration structure
// than the implementation so agreement is meaningful.
// ---------------------------------------------------------------------------

interface NaivePprResult {
  ranks: Record<string, number>;
  iterations: number;
  converged: boolean;
}

function naivePpr(
  graph: RemnicGraph,
  seedIds: readonly string[],
  opts: { damping: number; iterations: number; tolerance: number },
): NaivePprResult {
  const seed: Record<string, number> = {};
  const valid = seedIds.filter((id) => graph.nodes.has(id));
  if (valid.length === 0) return { ranks: {}, iterations: 0, converged: true };
  for (const id of valid) seed[id] = 1 / valid.length;

  const out: Record<string, { to: string; w: number }[]> = {};
  const outSum: Record<string, number> = {};
  for (const e of graph.edges) {
    if (!graph.nodes.has(e.from) || !graph.nodes.has(e.to)) continue;
    const w = e.weight !== undefined && Number.isFinite(e.weight) && e.weight > 0 ? e.weight : 1;
    (out[e.from] ??= []).push({ to: e.to, w });
    outSum[e.from] = (outSum[e.from] ?? 0) + w;
  }

  let rank: Record<string, number> = {};
  for (const id of graph.nodes.keys()) rank[id] = seed[id] ?? 0;
  let converged = false;
  let it = 0;
  for (; it < opts.iterations; it++) {
    const next: Record<string, number> = {};
    for (const id of graph.nodes.keys()) next[id] = 0;
    let dangling = 0;
    for (const id of graph.nodes.keys()) {
      if (!(outSum[id] > 0)) dangling += rank[id] ?? 0;
    }
    const teleport = 1 - opts.damping + opts.damping * dangling;
    for (const id of Object.keys(seed)) next[id] += teleport * seed[id];
    for (const [from, edges] of Object.entries(out)) {
      const r = rank[from] ?? 0;
      if (r === 0 || !(outSum[from] > 0)) continue;
      const share = (opts.damping * r) / outSum[from];
      for (const { to, w } of edges) next[to] += share * w;
    }
    let delta = 0;
    for (const id of graph.nodes.keys()) delta += Math.abs(next[id] - rank[id]);
    rank = next;
    if (delta < opts.tolerance) {
      converged = true;
      it += 1;
      break;
    }
  }
  return { ranks: rank, iterations: it, converged };
}

function benchGraph(memoryCount: number, edgeCount: number): RemnicGraph {
  const nodes = new Map<string, RemnicGraphNode>();
  const edges = [];
  for (let i = 0; i < memoryCount; i++) nodes.set(`m${i}`, { id: `m${i}`, type: "memory" });
  for (let i = 0; i < edgeCount; i++) {
    edges.push({
      from: `m${(i * 7) % memoryCount}`,
      to: `m${(i * 11 + 3) % memoryCount}`,
      type: "related-to" as const,
      weight: 0.5 + ((i % 5) * 0.1),
    });
  }
  // Deliberately leave node m{memoryCount-1} with no outgoing edges to
  // exercise the dangling-mass path.
  return { nodes, edges };
}

test("queryGraph matches an independent PPR implementation on a mixed graph", () => {
  const graph = benchGraph(120, 400);
  const seeds = ["m0", "m7", "m42"];
  const got = queryGraph(graph, seeds, { damping: 0.85, iterations: 20, tolerance: 1e-6 });
  const ref = naivePpr(graph, seeds, { damping: 0.85, iterations: 20, tolerance: 1e-6 });

  assert.equal(got.iterations, ref.iterations);
  assert.equal(got.converged, ref.converged);
  const refById = new Map(Object.entries(ref.ranks));
  for (const node of got.rankedNodes) {
    const expected = refById.get(node.id);
    assert.ok(expected !== undefined, `unexpected ranked node ${node.id}`);
    assert.ok(
      Math.abs(node.score - expected) < 1e-12,
      `score drift on ${node.id}: ${node.score} vs ${expected}`,
    );
  }
  // Every positive reference rank must appear in the ranked output.
  const gotIds = new Set(got.rankedNodes.map((n) => n.id));
  for (const [id, score] of refById) {
    if (score > 0) assert.ok(gotIds.has(id), `missing ranked node ${id}`);
  }
});

test("queryGraph is identical across sequential calls (no buffer state leaks)", () => {
  const graph = benchGraph(60, 200);
  const seeds = ["m1", "m2"];
  const first = queryGraph(graph, seeds, { iterations: 20 });
  const second = queryGraph(graph, seeds, { iterations: 20 });
  assert.deepEqual(second, first);
  // Non-converged path: force max iterations so the buffer swap runs the
  // full loop without an early break.
  const bounded = queryGraph(graph, seeds, { iterations: 5, tolerance: 0 });
  assert.equal(bounded.iterations, 5);
  assert.equal(bounded.converged, false);
});

test("queryGraph dangling-node mass is conserved (uniform fallback seeds)", () => {
  const nodes = new Map<string, RemnicGraphNode>([
    ["a", { id: "a", type: "memory" }],
    ["b", { id: "b", type: "memory" }],
    ["leaf", { id: "leaf", type: "memory" }],
  ]);
  const graph: RemnicGraph = {
    nodes,
    edges: [
      { from: "a", to: "b", type: "related-to", weight: 1 },
      { from: "b", to: "a", type: "related-to", weight: 1 },
      // `leaf` has no outgoing edges — its mass must flow back through the
      // teleport term, not vanish.
    ],
  };
  const got = queryGraph(graph, [], { iterations: 30, tolerance: 1e-9 });
  const total = got.rankedNodes.reduce((acc, n) => acc + n.score, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `rank mass leaked: total=${total}`);
  assert.ok(
    (got.rankedNodes.find((n) => n.id === "leaf")?.score ?? 0) > 0,
    "dangling leaf must retain positive rank",
  );
});
