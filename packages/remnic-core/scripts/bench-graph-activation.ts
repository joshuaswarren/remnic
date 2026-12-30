/**
 * Graph spreading-activation benchmark — matched ABBA ms/query across:
 *   1. Warm `spreadingActivation` (default config: 3 hops, 8 PageRank iters,
 *      lateral inhibition enabled, 8 seeds) on an entity-hub graph (20k nodes,
 *      ~119k edges, ~2k reached candidates per query).
 *   2. Warm `spreadingActivation` on a sparse graph (20k nodes, ~40k edges,
 *      matching `scripts/bench/graph-recall-latency.ts` topology).
 *   3. Direct `applyPageRankRefinement` (8 iters over ~2k candidates).
 *   4. First-visit (cold lazy materialization) `spreadingActivation` on a fresh
 *      indexed adjacency — proving even the very first query after an edge-cache
 *      load is substantially faster than legacy.
 *
 * Each arm compares verbatim pre-change logic (`legacy`) against the optimized
 * implementation (`fast`) in ABBA order per rep (legacy -> fast -> fast -> legacy)
 * so JIT warmth, GC, and host load hit both sides equally. Every rep runs an
 * exact `deepEqual` parity gate — any divergence fails immediately with exit 1.
 *
 * Before the ABBA arms it prints one receipt line per metric and corpus for the
 * warm default config. budget, map-ops, accuracy and results-sha256 repeat
 * exactly; timing and memory do not. `--variant=legacy|fast` turns the ablation
 * off: that kernel's receipts are printed alone and the ABBA arms are skipped.
 *
 * Usage:
 *   node --conditions=remnic-source --import tsx \
 *     packages/remnic-core/scripts/bench-graph-activation.ts [--nodes=N] [--reps=N] \
 *     [--queriesPerRep=N] [--variant=both|legacy|fast]
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";
import { GCProfiler } from "node:v8";

import type { GraphEdge, GraphType } from "../src/graph.js";
import { buildIndexedActivationAdjacency } from "../src/graph-activation-adjacency.js";
import {
  applyPageRankRefinement,
  runSpreadingActivationSync,
  type SpreadingActivationResult,
} from "../src/graph-activation-refinement.js";
import { readEdgeConfidence } from "../src/graph-edge-reinforcement.js";
import {
  ActivationPathTracker,
  compareActivationPathCandidates,
  reconstructActivationPath,
  type ActivationPathCandidate,
} from "../src/graph-path-reconstruction.js";

interface PerVariant<T> {
  legacy: T;
  fast: T;
}

type Variant = keyof PerVariant<unknown>;

interface Options {
  nodes: number;
  reps: number;
  queriesPerRep: number;
  variants: Variant[];
}

function parseOptions(argv: string[]): Options {
  const opts: Options = { nodes: 20_000, reps: 7, queriesPerRep: 6, variants: ["legacy", "fast"] };
  for (const arg of argv) {
    const match = /^--(\w+)=(.+)$/.exec(arg);
    if (!match) throw new Error(`unrecognized argument "${arg}"`);
    const key = match[1];
    if (key === "variant") {
      if (match[2] === "legacy" || match[2] === "fast") opts.variants = [match[2]];
      else if (match[2] !== "both") throw new Error(`--variant must be both, legacy or fast, got "${match[2]}"`);
      continue;
    }
    const value = Number(match[2]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`--${key} must be a positive integer, got "${match[2]}"`);
    }
    if (key === "nodes") opts.nodes = value;
    else if (key === "reps") opts.reps = value;
    else if (key === "queriesPerRep") opts.queriesPerRep = value;
    else throw new Error(`unrecognized argument "${arg}"`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Legacy arms: verbatim pre-change implementations from graph.ts and
// graph-activation-adjacency.ts.
// ---------------------------------------------------------------------------

interface LegacyLinkList {
  rows: GraphEdge[];
  peerAt: number[];
}

const legacyStrengthOf = (edge: GraphEdge): number => edge.weight * readEdgeConfidence(edge);

function legacyBuildActivationAdjacency(
  allEdges: readonly GraphEdge[],
  floor: number,
): Map<string, GraphEdge[]> {
  const adj = new Map<string, GraphEdge[]>();
  const causal = new Map<string, GraphEdge[]>();
  const undirected = new Map<string, LegacyLinkList>();
  const stale = new Set<string>();

  const linksOf = (node: string): LegacyLinkList => {
    let links = undirected.get(node);
    if (!links) {
      links = { rows: [], peerAt: [] };
      undirected.set(node, links);
    }
    return links;
  };

  for (let i = 0; i < allEdges.length; i += 1) {
    const edge = allEdges[i]!;
    if (readEdgeConfidence(edge) < floor) continue;
    if (edge.type !== "causal") {
      const reversed: GraphEdge = { ...edge, from: edge.to, to: edge.from };
      const near = linksOf(edge.from);
      const far = linksOf(edge.to);
      const [searched, row, other, otherRow] =
        near.rows.length <= far.rows.length ? [near, edge, far, reversed] : [far, reversed, near, edge];
      const at = searched.rows.findIndex(
        (kept) => kept.to === row.to && kept.type === row.type && kept.label === row.label,
      );
      if (at === -1) {
        const nearAt = near.rows.push(edge) - 1;
        const farAt = far.rows.push(reversed) - 1;
        near.peerAt[nearAt] = farAt;
        far.peerAt[farAt] = nearAt;
        stale.add(edge.from).add(edge.to);
      } else if (legacyStrengthOf(row) > legacyStrengthOf(searched.rows[at]!)) {
        searched.rows[at] = row;
        other.rows[searched.peerAt[at]!] = otherRow;
        stale.add(edge.from).add(edge.to);
      }
      continue;
    }
    const list = causal.get(edge.from);
    if (list) list.push(edge);
    else causal.set(edge.from, [edge]);
    stale.add(edge.from);
  }

  for (const node of stale) {
    const causalEdges = causal.get(node);
    const links = undirected.get(node)?.rows ?? [];
    adj.set(node, causalEdges ? [...causalEdges, ...links] : links);
  }
  return adj;
}

function legacyApplyPageRankRefinement(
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
    for (const [, edge] of (adj.get(node) ?? []).entries()) {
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
      for (const [, { neighbor, strength }] of outbound.flows.entries()) {
        next.set(neighbor, (next.get(neighbor) ?? 0) + safeDamping * score * (strength / outbound.total));
      }
    }
    for (const [node, score] of next) {
      scores.set(node, score);
    }
  }
}

function legacyApplyLateralInhibition(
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

function legacySpreadingActivation(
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
          const existing = scores.get(neighbor) ?? 0;
          scores.set(neighbor, existing + score);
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
            if (existingFrontier) existingFrontier.activation += score;
            else nextFrontier.set(frontierKey, { node: neighbor, seed: sourceSeed, activation: score });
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
    legacyApplyPageRankRefinement(scores, adj, { iterations, floor, damping: 0.85 });
  }
  if (lateralInhibitionEnabled && scores.size > 1) {
    const inhibited = legacyApplyLateralInhibition(scores, {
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

// ---------------------------------------------------------------------------
// Synthetic corpora & ABBA harness
// ---------------------------------------------------------------------------

interface SyntheticCorpus {
  edges: GraphEdge[];
  nodeName: (i: number) => string;
}

function makeHubCorpus(nodes: number): SyntheticCorpus {
  const nodeName = (i: number) => `facts/2026-01-01/fact-${String(i).padStart(10, "0")}.md`;
  const edges: GraphEdge[] = [];
  const byEntity = Array.from({ length: 100 }, (): number[] => []);
  const ts = "2026-01-01T00:00:00.000Z";
  for (let i = 0; i < nodes; i += 1) {
    if (i > 0) {
      edges.push({
        from: nodeName(i - 1),
        to: nodeName(i),
        type: "time",
        weight: 1,
        label: `t-${i >> 5}`,
        ts,
      });
    }
    const entity = i % 100;
    const siblings = byEntity[entity]!;
    for (let k = Math.max(0, siblings.length - 4); k < siblings.length; k += 1) {
      edges.push({
        from: nodeName(i),
        to: nodeName(siblings[k]!),
        type: "entity",
        weight: 1,
        label: `ent-${entity}`,
        ts,
        confidence: 0.75 + ((i + k) % 5) * 0.05,
      });
    }
    if (i >= 100) {
      edges.push({
        from: nodeName(i),
        to: nodeName(entity),
        type: "entity",
        weight: 1,
        label: `hub-${entity}`,
        ts,
        confidence: 0.9,
      });
    }
    siblings.push(i);
  }
  return { edges, nodeName };
}

function makeSparseCorpus(nodes: number): SyntheticCorpus {
  const nodeName = (i: number) => `facts/2026-01-01/fact-${String(i).padStart(36, "0")}.md`;
  const edges: GraphEdge[] = [];
  const ts = "2026-01-01T00:00:00.000Z";
  const ENTITIES = 128;
  for (let i = 1; i < nodes; i += 1) {
    edges.push({ from: nodeName(i - 1), to: nodeName(i), type: "time", weight: 1, label: `thread-${i >> 5}`, ts });
    if (i >= ENTITIES) {
      edges.push({
        from: nodeName(i),
        to: nodeName(i - ENTITIES),
        type: "entity",
        weight: 1,
        label: `entity-${i % ENTITIES}`,
        ts,
      });
    }
  }
  return { edges, nodeName };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: readonly number[]): number {
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

interface AbbaReport {
  name: string;
  unit: string;
  legacyMedianMs: number;
  fastMedianMs: number;
  legacyMeanMs: number;
  fastMeanMs: number;
  speedupMedian: number;
  speedupMean: number;
}

/**
 * Run matched ABBA interleaved trials: every rep runs A, B, B, A (so 2 legacy
 * samples and 2 fast samples per rep) and asserts exact parity on each half.
 */
function runAbba<T>(
  name: string,
  unit: string,
  reps: number,
  divisor: number,
  runLegacy: () => T,
  runFast: () => T,
  verify: (legacyOut: T, fastOut: T) => void,
): AbbaReport {
  // One warmup pair outside timing.
  verify(runLegacy(), runFast());

  const legacySamples: number[] = [];
  const fastSamples: number[] = [];
  for (let rep = 0; rep < reps; rep += 1) {
    // First half: A then B
    const tA1 = performance.now();
    const outA1 = runLegacy();
    legacySamples.push((performance.now() - tA1) / divisor);

    const tB1 = performance.now();
    const outB1 = runFast();
    fastSamples.push((performance.now() - tB1) / divisor);
    verify(outA1, outB1);

    // Second half: B then A
    const tB2 = performance.now();
    const outB2 = runFast();
    fastSamples.push((performance.now() - tB2) / divisor);

    const tA2 = performance.now();
    const outA2 = runLegacy();
    legacySamples.push((performance.now() - tA2) / divisor);
    verify(outA2, outB2);
  }

  const legacyMedianMs = median(legacySamples);
  const fastMedianMs = median(fastSamples);
  const legacyMeanMs = mean(legacySamples);
  const fastMeanMs = mean(fastSamples);
  return {
    name,
    unit,
    legacyMedianMs,
    fastMedianMs,
    legacyMeanMs,
    fastMeanMs,
    speedupMedian: legacyMedianMs / fastMedianMs,
    speedupMean: legacyMeanMs / fastMeanMs,
  };
}

function printReport(report: AbbaReport): void {
  console.log(`\n=== ${report.name} ===`);
  console.log(
    `  legacy : ${report.legacyMedianMs.toFixed(2)} ms/${report.unit} median (${report.legacyMeanMs.toFixed(2)} mean)`,
  );
  console.log(
    `  fast   : ${report.fastMedianMs.toFixed(2)} ms/${report.unit} median (${report.fastMeanMs.toFixed(2)} mean)`,
  );
  console.log(
    `  speedup: ${report.speedupMedian.toFixed(2)}x median (${report.speedupMean.toFixed(2)}x mean)`,
  );
}

/** Map get/set/has calls made by `run`. Unlike ms, this repeats exactly on any host. */
function countMapOps(run: () => void): number {
  const { get, set, has } = Map.prototype;
  let ops = 0;
  Map.prototype.get = function (key) {
    ops += 1;
    return get.call(this, key);
  };
  Map.prototype.set = function (key, value) {
    ops += 1;
    return set.call(this, key, value);
  };
  Map.prototype.has = function (key) {
    ops += 1;
    return has.call(this, key);
  };
  try {
    run();
  } finally {
    Object.assign(Map.prototype, { get, set, has });
  }
  return ops;
}

/** Heap bytes allocated by `run`, adding back what each GC freed while it ran. */
function allocatedBytes(run: () => void): number {
  const profiler = new GCProfiler();
  profiler.start();
  const before = process.memoryUsage().heapUsed;
  run();
  const grown = process.memoryUsage().heapUsed - before;
  return profiler
    .stop()
    .statistics.reduce(
      (sum, gc) => sum + gc.beforeGC.heapStatistics.usedHeapSize - gc.afterGC.heapStatistics.usedHeapSize,
      grown,
    );
}

const opts = parseOptions(process.argv.slice(2));
const hub = makeHubCorpus(opts.nodes);
const sparse = makeSparseCorpus(opts.nodes);

const DEFAULT_TRAVERSAL = {
  steps: 3,
  decay: 0.7,
  floor: 0.2,
  iterations: 8,
  lateralInhibitionEnabled: true,
  lateralInhibitionBeta: 0.15,
  lateralInhibitionTopM: 5,
  recordPaths: false,
};

const hubQueries = Array.from({ length: opts.queriesPerRep }, (_, q) =>
  Array.from({ length: 8 }, (_, k) => hub.nodeName((1000 + q * 337 + k * 101) % opts.nodes)),
);
const sparseQueries = Array.from({ length: opts.queriesPerRep * 4 }, (_, q) =>
  Array.from({ length: 8 }, (_, k) => sparse.nodeName(((q + 1) * 7_919 + k * 104_729) % opts.nodes)),
);

const hubAdjLegacy = legacyBuildActivationAdjacency(hub.edges, DEFAULT_TRAVERSAL.floor);
const hubIndexedFast = buildIndexedActivationAdjacency(hub.edges, DEFAULT_TRAVERSAL.floor, () => false)!;

const sparseAdjLegacy = legacyBuildActivationAdjacency(sparse.edges, DEFAULT_TRAVERSAL.floor);
const sparseIndexedFast = buildIndexedActivationAdjacency(sparse.edges, DEFAULT_TRAVERSAL.floor, () => false)!;

console.log(
  `Graph Activation ABBA Benchmark (nodes=${opts.nodes}, hubEdges=${hub.edges.length}, sparseEdges=${sparse.edges.length}, reps=${opts.reps} x ABBA)`,
);

console.log(
  `budget nodes=${opts.nodes} iterations=${DEFAULT_TRAVERSAL.iterations} hops=${DEFAULT_TRAVERSAL.steps} seeds=${hubQueries[0]!.length}`,
);
for (const [corpus, queries, legacyAdj, indexed] of [
  ["hub", hubQueries, hubAdjLegacy, hubIndexedFast],
  ["sparse", sparseQueries, sparseAdjLegacy, sparseIndexedFast],
] as const) {
  const runBatch = (variant: Variant, iterations = DEFAULT_TRAVERSAL.iterations): SpreadingActivationResult[] =>
    queries.flatMap((seeds) => {
      const traversal = { ...DEFAULT_TRAVERSAL, iterations, seeds };
      return variant === "legacy"
        ? legacySpreadingActivation(legacyAdj, traversal)
        : runSpreadingActivationSync(indexed, traversal);
    });
  const label = `corpus=${corpus} nodes=${opts.nodes} queries=${queries.length}`;
  const printReceipt = (metric: string, measure: (variant: Variant) => string | number): void =>
    console.log(`${metric} ${label} ${opts.variants.map((variant) => `${variant}=${measure(variant)}`).join(" ")}`);

  // This first batch also materializes the fast kernel's buffers, so everything below runs warm.
  const results: PerVariant<SpreadingActivationResult[]> = { legacy: [], fast: [] };
  for (const variant of opts.variants) results[variant] = runBatch(variant);

  // Map operations the PageRank pass adds: the same queries at 8 iterations minus at 0.
  printReceipt("map-ops", (variant) => {
    const withPageRank = countMapOps(() => runBatch(variant));
    return withPageRank - countMapOps(() => runBatch(variant, 0));
  });
  if (opts.variants.length === 2) {
    const identical = results.fast.filter((result, i) => isDeepStrictEqual(result, results.legacy[i])).length;
    const total = Math.max(results.legacy.length, results.fast.length);
    console.log(`accuracy ${label} results=${total} identical=${identical}`);
  }
  printReceipt("results-sha256", (variant) =>
    createHash("sha256")
      .update(JSON.stringify(results[variant].map(({ path, score }) => [path, score])))
      .digest("hex"),
  );

  const samples: PerVariant<number[]> = { legacy: [], fast: [] };
  for (let rep = 0; rep < opts.reps; rep += 1) {
    for (const variant of opts.variants) {
      const startedAt = performance.now();
      runBatch(variant);
      samples[variant].push((performance.now() - startedAt) / queries.length);
    }
  }
  printReceipt("timing-ms-per-query", (variant) => median(samples[variant]).toFixed(3));
  printReceipt("memory-bytes-per-query", (variant) =>
    Math.round(allocatedBytes(() => runBatch(variant)) / queries.length),
  );
}
if (opts.variants.length === 1) process.exit(0);

const reports: AbbaReport[] = [];

// 1. Warm spreadingActivation on entity-hub graph (default config)
reports.push(
  runAbba(
    `Warm spreadingActivation (hub graph, ${opts.queriesPerRep} queries/batch, default config)`,
    "query",
    opts.reps,
    hubQueries.length,
    () => hubQueries.map((seeds) => legacySpreadingActivation(hubAdjLegacy, { ...DEFAULT_TRAVERSAL, seeds })),
    () => hubQueries.map((seeds) => runSpreadingActivationSync(hubIndexedFast, { ...DEFAULT_TRAVERSAL, seeds })),
    (a, b) => assert.deepEqual(b, a),
  ),
);

// 2. Warm spreadingActivation on sparse graph (scripts/bench/graph-recall-latency.ts topology)
reports.push(
  runAbba(
    `Warm spreadingActivation (sparse graph, ${sparseQueries.length} queries/batch, default config)`,
    "query",
    opts.reps,
    sparseQueries.length,
    () => sparseQueries.map((seeds) => legacySpreadingActivation(sparseAdjLegacy, { ...DEFAULT_TRAVERSAL, seeds })),
    () => sparseQueries.map((seeds) => runSpreadingActivationSync(sparseIndexedFast, { ...DEFAULT_TRAVERSAL, seeds })),
    (a, b) => assert.deepEqual(b, a),
  ),
);

// 3. Standalone applyPageRankRefinement (exported API over Map<string, number>)
const seedBfsResults = legacySpreadingActivation(hubAdjLegacy, {
  ...DEFAULT_TRAVERSAL,
  iterations: 0,
  lateralInhibitionEnabled: false,
  seeds: hubQueries[0]!,
});
const baseScoreEntries: Array<[string, number]> = seedBfsResults.map((r) => [r.path, r.score]);

reports.push(
  runAbba(
    `applyPageRankRefinement (${baseScoreEntries.length} candidates, 8 iterations)`,
    "call",
    opts.reps,
    1,
    () => {
      const m = new Map(baseScoreEntries);
      legacyApplyPageRankRefinement(m, hubAdjLegacy, { iterations: 8, floor: 0.2, damping: 0.85 });
      return [...m.entries()];
    },
    () => {
      const m = new Map(baseScoreEntries);
      applyPageRankRefinement(m, hubAdjLegacy, { iterations: 8, floor: 0.2, damping: 0.85 });
      return [...m.entries()];
    },
    (a, b) => assert.deepEqual(b, a),
  ),
);

// 4. First-visit spreadingActivation (includes cold lazy flat-buffer materialization)
const freshIndexedFor = (adj: Map<string, GraphEdge[]>): ReturnType<typeof buildIndexedActivationAdjacency> => {
  const initNodeCap = 256;
  const initEdgeCap = 1024;
  const nodeEdgeStart = new Int32Array(initNodeCap);
  nodeEdgeStart.fill(-1);
  return {
    adj,
    nodeToId: new Map<string, number>(),
    idToNode: [],
    nodeEdgeStart,
    nodeEdgeEnd: new Int32Array(initNodeCap),
    edgeTargets: new Int32Array(initEdgeCap),
    edgeWeights: new Float64Array(initEdgeCap),
    edgeConfs: new Float64Array(initEdgeCap),
    edgeTypes: new Uint8Array(initEdgeCap),
    edgeLen: 0,
    deadEdges: 0,
    scratch: {
      generation: 0,
      frontierGeneration: 0,
      seedGen: new Int32Array(initNodeCap),
      candGen: new Int32Array(initNodeCap),
      candSlot: new Int32Array(initNodeCap),
      reachedMaskGen: new Int32Array(initNodeCap),
      reachedMask: new Int32Array(initNodeCap),
      frontierGen: new Int32Array(initNodeCap),
      frontierSlot: new Int32Array(initNodeCap),
    },
  };
};

reports.push(
  runAbba(
    `First-visit spreadingActivation (hub graph, cold lazy materialization, 1 query)`,
    "query",
    opts.reps,
    1,
    () => legacySpreadingActivation(hubAdjLegacy, { ...DEFAULT_TRAVERSAL, seeds: hubQueries[0]! }),
    () => runSpreadingActivationSync(freshIndexedFor(hubAdjLegacy)!, { ...DEFAULT_TRAVERSAL, seeds: hubQueries[0]! }),
    (a, b) => assert.deepEqual(b, a),
  ),
);

for (const report of reports) printReport(report);

console.log("\nALL PARITY GATES PASSED (bit-identical output across every ABBA rep).");
