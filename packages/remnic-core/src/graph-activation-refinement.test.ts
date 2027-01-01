import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  type GraphConfig,
  type GraphEdge,
  type GraphType,
  GraphIndex,
  appendEdges,
  applyLateralInhibition,
  applyPageRankRefinement,
} from "./graph.js";
import {
  buildActivationAdjacency,
  buildIndexedActivationAdjacency,
  internIndexedNode,
  materializeIndexedNode,
} from "./graph-activation-adjacency.js";
import {
  runSpreadingActivationSync,
  type SpreadingActivationResult,
} from "./graph-activation-refinement.js";
import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import {
  ActivationPathTracker,
  compareActivationPathCandidates,
  reconstructActivationPath,
  type ActivationPathCandidate,
} from "./graph-path-reconstruction.js";

/** Verbatim pre-optimization PageRank refinement used as a parity oracle. */
function referencePageRankRefinement(
  scores: Map<string, number>,
  adj: Map<string, GraphEdge[]>,
  opts: { iterations: number; floor: number; damping: number },
): void {
  const { iterations, floor, damping } = opts;
  if (iterations <= 0 || scores.size === 0) return;
  const safeDamping = Math.min(1, Math.max(0, damping));

  const outflow = new Map<string, { total: number; flows: Array<{ neighbor: string; strength: number }> }>();
  for (const node of scores.keys()) {
    const flows: Array<{ neighbor: string; strength: number }> = [];
    let total = 0;
    for (const edge of adj.get(node) ?? []) {
      const confidence = readEdgeConfidence(edge);
      const neighbor = edge.to === node ? edge.from : edge.to;
      if (confidence < floor || !scores.has(neighbor)) continue;
      flows.push({ neighbor, strength: confidence * edge.weight });
      total += confidence * edge.weight;
    }
    if (total > 0) outflow.set(node, { total, flows });
  }

  for (let i = 0; i < iterations; i += 1) {
    const next = new Map<string, number>();
    for (const [node, score] of scores) {
      next.set(node, (1 - safeDamping) * score);
    }
    for (const [node, score] of scores) {
      const outbound = outflow.get(node);
      if (!outbound) {
        next.set(node, (next.get(node) ?? 0) + safeDamping * score);
        continue;
      }
      for (const { neighbor, strength } of outbound.flows) {
        next.set(neighbor, (next.get(neighbor) ?? 0) + safeDamping * score * (strength / outbound.total));
      }
    }
    for (const [node, score] of next) {
      scores.set(node, score);
    }
  }
}

/** Verbatim pre-optimization lateral inhibition used as a parity oracle. */
function referenceLateralInhibition(
  scores: Map<string, number>,
  opts: { beta: number; topM: number },
): Map<string, number> {
  const { beta, topM } = opts;
  if (beta === 0 || topM === 0) return new Map(scores);
  const sorted = Array.from(scores.entries()).sort((a, b) => b[1] - a[1]);
  const topCompetitors = sorted.slice(0, topM);
  const result = new Map<string, number>();
  for (const [node, u] of scores) {
    let inhibition = 0;
    for (const [, uK] of topCompetitors) {
      if (uK > u) inhibition += uK - u;
    }
    result.set(node, Math.max(0, u - beta * inhibition));
  }
  return result;
}

/** Verbatim pre-optimization spreading activation used as a parity oracle. */
function referenceSpreadingActivation(
  adj: Map<string, GraphEdge[]>,
  opts: {
    seeds: readonly string[];
    steps: number;
    decay: number;
    floor: number;
    iterations: number;
    lateralInhibitionEnabled: boolean;
    lateralInhibitionBeta: number;
    lateralInhibitionTopM: number;
    recordPaths: boolean;
  },
): SpreadingActivationResult[] {
  const {
    seeds,
    steps,
    decay,
    floor,
    iterations,
    lateralInhibitionEnabled,
    lateralInhibitionBeta,
    lateralInhibitionTopM,
    recordPaths,
  } = opts;
  const seedSet = new Set(seeds);
  const scores = new Map<string, number>();
  const provenance = new Map<
    string,
    {
      seed: string;
      hopDepth: number;
      decayedWeight: number;
      graphType: GraphType;
      edgeConfidence: number;
      pathKey: string;
    }
  >();
  let frontier = new Map<string, { node: string; seed: string; activation: number }>();
  const reachedBySeed = new Map<string, Set<string>>();
  const pathTracker = recordPaths ? new ActivationPathTracker(seeds) : null;
  const predecessors = pathTracker?.predecessors ?? null;
  for (const seed of seeds) {
    frontier.set(`${seed}\0${seed}`, { node: seed, seed, activation: 1 });
    reachedBySeed.set(seed, new Set([seed]));
  }

  for (let hop = 0; hop < steps && frontier.size > 0; hop += 1) {
    const nextFrontier = new Map<string, { node: string; seed: string; activation: number }>();
    for (const { node, seed: sourceSeed, activation } of frontier.values()) {
      const edges = adj.get(node) ?? [];
      for (let i = 0; i < edges.length; i += 1) {
        const edge = edges[i]!;
        const neighbor = edge.to === node ? edge.from : edge.to;
        const conf = readEdgeConfidence(edge);
        if (conf < floor) continue;
        const score = activation * edge.weight * conf * decay;
        const reachedForSeed = reachedBySeed.get(sourceSeed);
        if (reachedForSeed?.has(neighbor)) continue;
        const candidatePathKey =
          pathTracker && !seedSet.has(neighbor)
            ? pathTracker.consider(sourceSeed, node, neighbor, hop + 1, score, conf, edge.type)
            : "";
        if (!seedSet.has(neighbor)) {
          scores.set(neighbor, (scores.get(neighbor) ?? 0) + score);
          const prev = provenance.get(neighbor);
          const candidateWinner: ActivationPathCandidate = {
            hopDepth: hop + 1,
            landingStrength: score,
            pathKey: candidatePathKey,
          };
          const shouldReplace =
            !prev ||
            (recordPaths
              ? compareActivationPathCandidates(candidateWinner, {
                  hopDepth: prev.hopDepth,
                  landingStrength: prev.decayedWeight,
                  pathKey: prev.pathKey,
                }) > 0
              : hop + 1 < prev.hopDepth || (hop + 1 === prev.hopDepth && score > prev.decayedWeight));
          if (shouldReplace) {
            provenance.set(neighbor, {
              seed: sourceSeed,
              hopDepth: hop + 1,
              decayedWeight: score,
              graphType: edge.type,
              edgeConfidence: conf,
              pathKey: candidatePathKey,
            });
          }
          if (hop + 1 < steps) {
            const frontierKey = `${sourceSeed}\0${neighbor}`;
            const existingFrontier = nextFrontier.get(frontierKey);
            if (existingFrontier) {
              existingFrontier.activation += score;
            } else {
              nextFrontier.set(frontierKey, { node: neighbor, seed: sourceSeed, activation: score });
            }
          }
        }
      }
    }
    for (const { node, seed } of nextFrontier.values()) {
      reachedBySeed.get(seed)?.add(node);
    }
    frontier = nextFrontier;
  }

  if (iterations > 0 && scores.size > 1) {
    referencePageRankRefinement(scores, adj, { iterations, floor, damping: 0.85 });
  }
  if (lateralInhibitionEnabled && scores.size > 1) {
    const inhibited = referenceLateralInhibition(scores, {
      beta: lateralInhibitionBeta,
      topM: lateralInhibitionTopM,
    });
    for (const [k, v] of inhibited) scores.set(k, v);
  }

  const results: SpreadingActivationResult[] = Array.from(scores.entries())
    .map(([p, score]) => ({
      path: p,
      score,
      seed: provenance.get(p)?.seed ?? "",
      hopDepth: provenance.get(p)?.hopDepth ?? 0,
      decayedWeight: provenance.get(p)?.decayedWeight ?? 0,
      graphType: provenance.get(p)?.graphType ?? "entity",
      edgeConfidence: provenance.get(p)?.edgeConfidence ?? 1,
    }))
    .sort((a, b) => {
      const scoreDelta = b.score - a.score;
      if (scoreDelta !== 0 || !recordPaths) return scoreDelta;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  if (!recordPaths || !predecessors) return results;
  return results.map((result) => {
    const seed = provenance.get(result.path)?.seed;
    return {
      ...result,
      activationPath:
        seed === undefined ? null : reconstructActivationPath(seed, result.path, predecessors, steps),
    };
  });
}

function makeSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function buildRandomEdges(nodeCount: number, edgeCount: number, seed: number): GraphEdge[] {
  const rand = makeSeededPrng(seed);
  const types: readonly GraphType[] = ["entity", "time", "causal"];
  const edges: GraphEdge[] = [];
  for (let i = 0; i < edgeCount; i += 1) {
    const from = `n${Math.floor(rand() * nodeCount)}.md`;
    const to = `n${Math.floor(rand() * nodeCount)}.md`;
    const type = types[Math.floor(rand() * types.length)]!;
    const weight = rand() < 0.05 ? 0 : Math.round((0.2 + rand() * 1.8) * 10) / 10;
    const edge: GraphEdge = {
      from,
      to,
      type,
      weight,
      label: `l${Math.floor(rand() * 4)}`,
      ts: "2026-01-01T00:00:00.000Z",
    };
    if (rand() < 0.75) {
      edge.confidence = Math.round(rand() * 10) / 10;
    }
    edges.push(edge);
  }
  return edges;
}

test("applyPageRankRefinement is bit-identical to the reference Map implementation across random graphs", () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const edges = buildRandomEdges(60, 260, seed * 97);
    const floor = seed % 2 === 0 ? 0.2 : 0;
    const adj = buildActivationAdjacency(edges, floor, () => false)!;
    const rand = makeSeededPrng(seed * 313);
    const baseScores = new Map<string, number>();
    for (let i = 0; i < 45; i += 1) {
      baseScores.set(`n${i}.md`, 0.05 + rand() * 2.5);
    }

    for (const iterations of [0, 1, 4, 8]) {
      const actual = new Map(baseScores);
      const expected = new Map(baseScores);
      applyPageRankRefinement(actual, adj, { iterations, floor, damping: 0.85 });
      referencePageRankRefinement(expected, adj, { iterations, floor, damping: 0.85 });
      assert.deepEqual(
        [...actual.entries()],
        [...expected.entries()],
        `seed=${seed} iterations=${iterations} floor=${floor}`,
      );
    }
  }
});

test("applyPageRankRefinement mid-iteration deadline keeps the last completed iteration", (t) => {
  const edges: GraphEdge[] = [
    { from: "a", to: "b", type: "entity", weight: 1, label: "e", ts: "2026-01-01T00:00:00.000Z", confidence: 0.9 },
    { from: "b", to: "c", type: "entity", weight: 1, label: "e", ts: "2026-01-01T00:00:00.000Z", confidence: 0.6 },
    { from: "c", to: "a", type: "entity", weight: 1, label: "e", ts: "2026-01-01T00:00:00.000Z", confidence: 0.3 },
  ];
  const adj = buildActivationAdjacency(edges, 0, () => false)!;
  const base = new Map([
    ["a", 1.0],
    ["b", 0.5],
    ["c", 0.25],
  ]);

  const expectedAfterOne = new Map(base);
  referencePageRankRefinement(expectedAfterOne, adj, { iterations: 1, floor: 0, damping: 0.85 });

  // Expire at the second iteration's header or after its first row.
  let remaining = 0;
  t.mock.method(Date, "now", () => remaining-- > 0 ? 100 : 200);
  for (const checks of [7, 9]) {
    remaining = checks;
    const actual = new Map(base);
    applyPageRankRefinement(actual, adj, { iterations: 5, floor: 0, damping: 0.85, deadlineAtMs: 150 });
    assert.deepEqual([...actual.entries()], [...expectedAfterOne.entries()]);
  }
});

test("applyLateralInhibition matches reference across topM cutoffs, ties, negative values, and NaN", () => {
  const rand = makeSeededPrng(42);
  const scores = new Map<string, number>();
  for (let i = 0; i < 150; i += 1) {
    // Include deliberate ties and a few negative values.
    const val = i % 15 === 0 ? 0.8 : i % 29 === 0 ? -0.2 : Math.round(rand() * 1000) / 1000;
    scores.set(`n${i}`, val);
  }

  for (const topM of [0, 1, 5, 64, 65, 120, 300, -3, Number.POSITIVE_INFINITY, Number.NaN]) {
    for (const beta of [0, 0.15, 0.5]) {
      const actual = applyLateralInhibition(scores, { beta, topM });
      const expected = referenceLateralInhibition(scores, { beta, topM });
      assert.deepEqual(
        [...actual.entries()],
        [...expected.entries()],
        `topM=${topM} beta=${beta}`,
      );
    }
  }

  const withNaN = new Map([
    ["a", 1.0],
    ["b", Number.NaN],
    ["c", 0.4],
  ]);
  const actualNaN = applyLateralInhibition(withNaN, { beta: 0.2, topM: 2 });
  const expectedNaN = referenceLateralInhibition(withNaN, { beta: 0.2, topM: 2 });
  assert.equal(actualNaN.get("a"), expectedNaN.get("a"));
  assert.equal(Number.isNaN(actualNaN.get("b")), true);
  assert.equal(actualNaN.get("c"), expectedNaN.get("c"));
});

test("runSpreadingActivationSync is bit-identical to reference across random graphs, recordPaths, and >31 seeds", () => {
  for (let seed = 1; seed <= 8; seed += 1) {
    // Include a dense graph that promotes both ends of mirrored links to indexed lookup.
    const edges = buildRandomEdges(90, seed === 1 ? 4_200 : 420, seed * 131);
    const floor = seed % 2 === 0 ? 0.2 : 0;
    const adj = buildActivationAdjacency(edges, floor, () => false)!;
    const indexed = buildIndexedActivationAdjacency(edges, floor, () => false)!;

    const seedLists: string[][] = [
      ["n0.md", "n5.md", "n11.md", "n5.md", "missing-seed.md"],
      Array.from({ length: 40 }, (_, i) => `n${i}.md`), // exercises >31 seeds Set<number> path
    ];

    for (const seeds of seedLists) {
      for (const recordPaths of [false, true]) {
        const opts = {
          seeds,
          steps: 3,
          decay: 0.7,
          floor,
          iterations: 8,
          lateralInhibitionEnabled: true,
          lateralInhibitionBeta: 0.15,
          lateralInhibitionTopM: 7,
          recordPaths,
        };
        const actual = runSpreadingActivationSync(indexed, opts);
        const expected = referenceSpreadingActivation(adj, opts);
        assert.deepEqual(
          actual,
          expected,
          `seed=${seed} seedsLen=${seeds.length} recordPaths=${recordPaths}`,
        );
        assert.deepEqual(runSpreadingActivationSync(indexed, opts), expected, "warm traversal");
      }
    }
    // Probing nonexistent seeds must not intern them into nodeToId.
    assert.equal(indexed.nodeToId.has("missing-seed.md"), false);
  }
});

test("empty competitor selection still clamps negative activation unless inhibition is disabled", () => {
  const edges: GraphEdge[] = [
    { from: "s", to: "a", type: "causal", weight: -2, label: "because", ts: "2026-01-01T00:00:00.000Z" },
    { from: "s", to: "b", type: "causal", weight: -1, label: "because", ts: "2026-01-01T00:00:00.000Z" },
  ];
  const adj = buildActivationAdjacency(edges, 0, () => false)!;
  const indexed = buildIndexedActivationAdjacency(edges, 0, () => false)!;
  for (const lateralInhibitionTopM of [Number.NaN, 0.5, -2, 0]) {
    const opts = {
      seeds: ["s"], steps: 1, decay: 0.7, floor: 0, iterations: 0, recordPaths: false,
      lateralInhibitionEnabled: true, lateralInhibitionBeta: 0.15, lateralInhibitionTopM,
    };
    assert.deepEqual(runSpreadingActivationSync(indexed, opts), referenceSpreadingActivation(adj, opts));
  }
});

test("a zero-confidence negative edge preserves positive score zero and negative provenance zero", () => {
  const edges: GraphEdge[] = [
    { from: "s", to: "a", type: "causal", weight: -1, confidence: 0, label: "because", ts: "2026-01-01T00:00:00.000Z" },
  ];
  const indexed = buildIndexedActivationAdjacency(edges, 0, () => false)!;
  for (let call = 0; call < 2; call += 1) {
    const [result] = runSpreadingActivationSync(indexed, {
      seeds: ["s"], steps: 1, decay: 0.7, floor: 0, iterations: 0, recordPaths: false,
      lateralInhibitionEnabled: false, lateralInhibitionBeta: 0, lateralInhibitionTopM: 0,
    });
    assert.equal(result?.score, 0);
    assert.equal(result?.decayedWeight, -0);
  }
});

test("runSpreadingActivationSync excludes out-degree-0 seeds reached via directed causal edges", () => {
  const edges: GraphEdge[] = [
    { from: "seed-a.md", to: "mid.md", type: "causal", weight: 1, label: "because", ts: "2026-01-01T00:00:00.000Z" },
    { from: "mid.md", to: "seed-b.md", type: "causal", weight: 1, label: "therefore", ts: "2026-01-01T00:00:00.000Z" },
  ];
  const indexed = buildIndexedActivationAdjacency(edges, 0, () => false)!;
  const opts = {
    seeds: ["seed-a.md", "seed-b.md"],
    steps: 3,
    decay: 0.7,
    floor: 0,
    iterations: 4,
    lateralInhibitionEnabled: true,
    lateralInhibitionBeta: 0.15,
    lateralInhibitionTopM: 5,
    recordPaths: true,
  };
  // Call twice: first when seed-b is unindexed, second after mid.md interned seed-b.
  for (let call = 0; call < 2; call += 1) {
    const results = runSpreadingActivationSync(indexed, opts);
    assert.deepEqual(
      results.map((r) => r.path),
      ["mid.md"],
      `call ${call} must exclude out-degree-0 causal seed target`,
    );
  }
});

test("materializeIndexedNode aborts cleanly mid-hub on deadline and succeeds on retry", () => {
  const edges: GraphEdge[] = Array.from({ length: 3_000 }, (_, i) => ({
    from: "hub.md",
    to: `s${i}.md`,
    type: "entity",
    weight: 1,
    label: `e${i % 4}`,
    ts: "2026-01-01T00:00:00.000Z",
  }));
  const indexed = buildIndexedActivationAdjacency(edges, 0, () => false)!;
  const hubId = internIndexedNode(indexed, "hub.md");

  let checks = 0;
  const completedFirst = materializeIndexedNode(indexed, hubId, () => {
    checks += 1;
    return checks >= 1;
  });
  assert.equal(completedFirst, false);
  assert.equal(indexed.nodeEdgeStart[hubId], -1);
  assert.equal(indexed.edgeLen, 0);

  const completedRetry = materializeIndexedNode(indexed, hubId, () => false);
  assert.equal(completedRetry, true);
  assert.equal(indexed.nodeEdgeStart[hubId], 0);
  assert.equal(indexed.nodeEdgeEnd[hubId], 3_000);
});

test("GraphIndex scores each completed cold hub block on deadline-limited retries", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-hub-deadline-"));
  try {
    const edges: GraphEdge[] = Array.from({ length: 5_000 }, (_, i) => ({
      from: "hub.md",
      to: `leaf${i}.md`,
      type: "entity",
      weight: 1 - i / 10_000,
      label: "hub",
      ts: "2026-01-01T00:00:00.000Z",
    }));
    await appendEdges(memoryDir, edges);
    const graph = new GraphIndex(memoryDir, {
      multiGraphMemoryEnabled: true,
      entityGraphEnabled: true,
      timeGraphEnabled: false,
      causalGraphEnabled: false,
      maxGraphTraversalSteps: 1,
      graphActivationDecay: 0.7,
      maxEntityGraphEdgesPerMemory: 20,
      graphTraversalConfidenceFloor: 0,
      graphTraversalPageRankIterations: 0,
      graphLateralInhibitionEnabled: true,
      graphLateralInhibitionBeta: 0.15,
      graphLateralInhibitionTopM: Number.NaN,
    });
    // Warm the edge cache and adjacency without touching the hub's flat slice.
    await graph.spreadingActivation(["unrelated.md"]);
    const now = Date.now();
    let remaining = 0;
    t.mock.method(Date, "now", () => remaining-- > 0 ? now : now + 100);
    const expected = referenceSpreadingActivation(buildActivationAdjacency(edges, 0, () => false)!, {
      seeds: ["hub.md"], steps: 1, decay: 0.7, floor: 0, iterations: 0,
      lateralInhibitionEnabled: false, lateralInhibitionBeta: 0, lateralInhibitionTopM: 0,
      recordPaths: true,
    });
    for (const blocks of [1, 1, 2, 3, 4]) {
      // Two load guards, the cache TTL and hop check, then one check per edge block.
      remaining = 4 + blocks;
      const results = await graph.spreadingActivation(["hub.md"], 1, {
        deadlineAtMs: now + 50, recordPaths: true,
      });
      assert.equal(results.length, blocks * 1_024);
      assert.deepEqual(results, expected.slice(0, results.length));
    }
    // An interrupted slice must not look complete. NaN topM selects no competitors.
    assert.deepEqual(await graph.spreadingActivation(["hub.md"], 1, { recordPaths: true }), expected);
    remaining = 5;
    const warm = await graph.spreadingActivation(["hub.md"], 1, { deadlineAtMs: now + 50, recordPaths: true });
    assert.deepEqual(warm, expected.slice(0, 1_024));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("GraphIndex.spreadingActivation stays coherent across incremental onMemoryWritten appends", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-graph-inc-indexed-"));
  try {
    const cfg: GraphConfig = {
      multiGraphMemoryEnabled: true,
      entityGraphEnabled: true,
      timeGraphEnabled: true,
      causalGraphEnabled: true,
      maxGraphTraversalSteps: 3,
      graphActivationDecay: 0.7,
      maxEntityGraphEdgesPerMemory: 20,
      graphLateralInhibitionEnabled: true,
      graphLateralInhibitionBeta: 0.15,
      graphLateralInhibitionTopM: 5,
      graphTraversalConfidenceFloor: 0.2,
      graphTraversalPageRankIterations: 8,
      graphEdgeCacheIncrementalEnabled: true,
    };
    const ts = "2026-01-01T00:00:00.000Z";
    await appendEdges(
      memoryDir,
      Array.from({ length: 12 }, (_, i) => ({
        from: "seed.md",
        to: `m${i}.md`,
        type: "entity" as const,
        weight: 1,
        label: "proj",
        ts,
      })),
    );
    const graph = new GraphIndex(memoryDir, cfg);
    const before = await graph.spreadingActivation(["seed.md"]);
    assert.equal(before.length, 12);
    assert.equal(before.some((r) => r.path === "fresh.md"), false);

    // Incremental write pushes into the warm edge cache and marks seed.md stale in the flat index.
    await graph.onMemoryWritten({
      memoryPath: "fresh.md",
      entityRef: "proj",
      content: "fresh fact",
      created: ts,
      entitySiblings: ["seed.md", "m0.md"],
    });
    const after = await graph.spreadingActivation(["seed.md"]);
    assert.equal(after.some((r) => r.path === "fresh.md"), true);
    assert.equal(after.length, 13);
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
});
