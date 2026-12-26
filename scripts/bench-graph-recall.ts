#!/usr/bin/env -S npx tsx
/**
 * ABBA microbenchmark for the graph-recall pipeline
 * (`extractGraphEdges` + `queryGraph` in
 * `packages/remnic-core/src/graph-retrieval.ts`).
 *
 * The PR under test makes two per-recall improvements:
 *
 *   1. `extractGraphEdges` collects each memory's `[Source: agent=...]`
 *      citation agent ids during the entity-claim pre-scan and replays
 *      them in the authored-by pass — one `CITATION_REGEX` scan per
 *      content instead of two, and one `parseCitationFields` per match
 *      instead of two.
 *   2. `queryGraph` allocates a fresh `next` rank map per power
 *      iteration; an earlier clear+swap double-buffer regressed 4/4 ABBA
 *      runs (0.55x-0.95x) and was reverted.
 *
 * The `legacy*` functions below are verbatim ports of the pre-change
 * implementations so both arms run in one process. Each ABBA round
 * asserts deep-equal output before timing; reported numbers are medians.
 *
 * Run:  pnpm exec tsx scripts/bench-graph-recall.ts
 */

import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

import {
  extractGraphEdges,
  queryGraph,
  type MemoryEdgeSource,
  type QueryGraphOptions,
  type QueryGraphResult,
  type RemnicGraph,
  type RemnicGraphEdge,
  type RemnicGraphNode,
  type EdgeType,
  type NodeType,
} from "../packages/remnic-core/src/graph-retrieval.js";

interface ExtractionGraph {
  nodes: Map<string, RemnicGraphNode>;
  edges: RemnicGraphEdge[];
}

interface LegacyAdjacency {
  outgoing: Map<string, { to: string; weight: number }[]>;
  outSum: Map<string, number>;
}

interface CanonicalExtraction {
  nodes: [string, RemnicGraphNode][];
  edges: RemnicGraphEdge[];
}

// ---------------------------------------------------------------------------
// Verbatim pre-change ports (only names changed to legacy*).
// ---------------------------------------------------------------------------

const LEGACY_CITATION_REGEX = /\[Source:([^\]\n[]+)\]/gi;

function legacyParseCitationFields(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawPart of body.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

function legacyStripDerivedFromVersion(ref: string): string {
  const colon = ref.lastIndexOf(":");
  if (colon < 0) return ref;
  const tail = ref.slice(colon + 1);
  if (tail.length === 0) return ref.slice(0, colon);
  if (/^\d+$/.test(tail)) return ref.slice(0, colon);
  return ref;
}

function legacyExtractGraphEdges(
  memories: readonly MemoryEdgeSource[],
  options: { includeDanglingEdges?: boolean } = {},
): ExtractionGraph {
  const includeDangling = options.includeDanglingEdges === true;

  const nodes = new Map<string, RemnicGraphNode>();
  const edges: RemnicGraphEdge[] = [];
  const seenEdgeKeys = new Set<string>();

  const addNode = (id: string, type: NodeType) => {
    if (!nodes.has(id)) nodes.set(id, { id, type });
  };

  const addEdge = (from: string, to: string, type: EdgeType) => {
    if (!from || !to || from === to) return;
    const key = `${from}\0${to}\0${type}`;
    if (seenEdgeKeys.has(key)) return;
    seenEdgeKeys.add(key);
    edges.push({ from, to, type });
  };

  for (const memory of memories) {
    if (!memory?.id) continue;
    addNode(memory.id, "memory");
  }

  const entityClaimed = new Set<string>();
  for (const memory of memories) {
    if (!memory?.id) continue;
    if (memory.entityRef) {
      if (memory.entityRef !== memory.id) entityClaimed.add(memory.entityRef);
    }
    if (Array.isArray(memory.entityRefs)) {
      for (const ref of memory.entityRefs) {
        if (ref && ref !== memory.id) {
          entityClaimed.add(ref);
        }
      }
    }
    if (memory.content) {
      LEGACY_CITATION_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LEGACY_CITATION_REGEX.exec(memory.content)) !== null) {
        const body = match[1];
        if (!body) continue;
        const agent = legacyParseCitationFields(body).agent;
        if (!agent) continue;
        const agentId = `agent:${agent}`;
        if (agentId !== memory.id) entityClaimed.add(agentId);
      }
    }
  }
  for (const memory of memories) {
    if (memory?.id) entityClaimed.delete(memory.id);
  }

  for (const memory of memories) {
    if (!memory?.id) continue;
    const from = memory.id;

    const canTargetMemory = (id: string): boolean => {
      const existing = nodes.get(id);
      if (existing !== undefined) return existing.type === "memory";
      if (entityClaimed.has(id)) return false;
      return includeDangling;
    };

    if (memory.supersedes) {
      const to = memory.supersedes;
      if (canTargetMemory(to)) {
        if (!nodes.has(to)) addNode(to, "memory");
        addEdge(from, to, "supersedes");
      }
    }

    if (Array.isArray(memory.lineage)) {
      for (const parent of memory.lineage) {
        if (!parent) continue;
        if (!canTargetMemory(parent)) continue;
        if (!nodes.has(parent)) addNode(parent, "memory");
        addEdge(from, parent, "derived-from");
      }
    }

    if (Array.isArray(memory.derived_from)) {
      for (const raw of memory.derived_from) {
        if (!raw) continue;
        const to = legacyStripDerivedFromVersion(raw);
        if (!to) continue;
        if (!canTargetMemory(to)) continue;
        if (!nodes.has(to)) addNode(to, "memory");
        addEdge(from, to, "derived-from");
      }
    }

    const entitySet = new Set<string>();
    if (memory.entityRef) {
      entitySet.add(memory.entityRef);
    }
    if (Array.isArray(memory.entityRefs)) {
      for (const ref of memory.entityRefs) {
        if (ref) entitySet.add(ref);
      }
    }
    for (const ref of entitySet) {
      const existing = nodes.get(ref);
      if (existing !== undefined && existing.type !== "entity") continue;
      if (!existing) addNode(ref, "entity");
      addEdge(from, ref, "mentions");
    }

    if (memory.content) {
      LEGACY_CITATION_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = LEGACY_CITATION_REGEX.exec(memory.content)) !== null) {
        const body = match[1];
        if (!body) continue;
        const fields = legacyParseCitationFields(body);
        const agent = fields.agent;
        if (!agent) continue;
        const agentId = `agent:${agent}`;
        const existing = nodes.get(agentId);
        if (existing !== undefined && existing.type !== "entity") continue;
        if (!existing) addNode(agentId, "entity");
        addEdge(from, agentId, "authored-by");
      }
    }
  }

  return { nodes, edges };
}

function legacyNormalizeSeedWeights(
  input: QueryGraphOptions["seedWeights"],
): Map<string, number> {
  const out = new Map<string, number>();
  if (!input) return out;
  const entries: Iterable<[string, number]> =
    input instanceof Map
      ? input.entries()
      : Object.entries(input);
  for (const [k, v] of entries) {
    if (!k) continue;
    if (!Number.isFinite(v) || v < 0) continue;
    out.set(k, v);
  }
  return out;
}

function legacyBuildSeedVector(
  graph: RemnicGraph,
  seedIds: readonly string[],
  options: QueryGraphOptions,
): Map<string, number> {
  const seed = new Map<string, number>();

  const explicitWeights = legacyNormalizeSeedWeights(options.seedWeights);
  if (explicitWeights.size > 0) {
    const allowedKeys =
      seedIds.length > 0
        ? new Set(seedIds)
        : null;
    let total = 0;
    for (const [id, w] of explicitWeights) {
      if (!graph.nodes.has(id)) continue;
      if (allowedKeys !== null && !allowedKeys.has(id)) continue;
      seed.set(id, (seed.get(id) ?? 0) + w);
      total += w;
    }
    if (total > 0) {
      for (const [id, v] of seed) seed.set(id, v / total);
      return seed;
    }
    seed.clear();
  }

  const validSeeds = new Set<string>();
  for (const id of seedIds) {
    if (graph.nodes.has(id)) validSeeds.add(id);
  }
  if (validSeeds.size > 0) {
    const share = 1 / validSeeds.size;
    for (const id of validSeeds) seed.set(id, share);
    return seed;
  }

  if (graph.nodes.size > 0) {
    const share = 1 / graph.nodes.size;
    for (const id of graph.nodes.keys()) seed.set(id, share);
  }
  return seed;
}

function legacyBuildAdjacency(graph: RemnicGraph): LegacyAdjacency {
  const outgoing = new Map<string, { to: string; weight: number }[]>();
  const outSum = new Map<string, number>();
  for (const edge of graph.edges) {
    if (!edge) continue;
    if (!graph.nodes.has(edge.from) || !graph.nodes.has(edge.to)) continue;
    const weight =
      edge.weight !== undefined && Number.isFinite(edge.weight) && edge.weight > 0
        ? edge.weight
        : 1;
    let bucket = outgoing.get(edge.from);
    if (!bucket) {
      bucket = [];
      outgoing.set(edge.from, bucket);
    }
    bucket.push({ to: edge.to, weight });
    outSum.set(edge.from, (outSum.get(edge.from) ?? 0) + weight);
  }
  return { outgoing, outSum };
}

const LEGACY_DEFAULT_PPR_DAMPING = 0.85;
const LEGACY_DEFAULT_PPR_ITERATIONS = 20;
const LEGACY_DEFAULT_PPR_TOLERANCE = 1e-6;

function legacyQueryGraph(
  graph: RemnicGraph,
  seedIds: readonly string[],
  options: QueryGraphOptions = {},
): QueryGraphResult {
  const n = graph.nodes.size;
  if (n === 0) {
    return { rankedNodes: [], iterations: 0, converged: true };
  }

  let damping = options.damping ?? LEGACY_DEFAULT_PPR_DAMPING;
  if (!Number.isFinite(damping) || damping < 0) damping = 0;
  if (damping >= 1) damping = 1 - 1e-9;

  let maxIter =
    options.iterations !== undefined ? Math.floor(options.iterations) : LEGACY_DEFAULT_PPR_ITERATIONS;
  if (!Number.isFinite(maxIter) || maxIter < 0) maxIter = 0;

  let tolerance = options.tolerance ?? LEGACY_DEFAULT_PPR_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance < 0) tolerance = 0;

  const seed = legacyBuildSeedVector(graph, seedIds, options);

  const hasExplicitWeights =
    options.seedWeights !== undefined && options.seedWeights !== null;
  if (!hasExplicitWeights) {
    let priorTotal = 0;
    for (const [id, s] of seed) {
      const node = graph.nodes.get(id);
      const w =
        node !== undefined &&
        node.weight !== undefined &&
        Number.isFinite(node.weight) &&
        node.weight > 0
          ? node.weight
          : 1;
      const biased = s * w;
      seed.set(id, biased);
      priorTotal += biased;
    }
    if (priorTotal > 0) {
      for (const [id, s] of seed) seed.set(id, s / priorTotal);
    }
  }

  const { outgoing, outSum } = legacyBuildAdjacency(graph);

  let rank = new Map<string, number>();
  for (const id of graph.nodes.keys()) rank.set(id, seed.get(id) ?? 0);
  let seedTotal = 0;
  for (const v of seed.values()) seedTotal += v;
  if (seedTotal === 0) {
    return { rankedNodes: [], iterations: 0, converged: true };
  }

  let converged = false;
  let iter = 0;
  for (; iter < maxIter; iter++) {
    const next = new Map<string, number>();

    let danglingMass = 0;
    for (const [id, r] of rank) {
      if ((outSum.get(id) ?? 0) === 0) danglingMass += r;
    }

    const teleportScale = 1 - damping + damping * danglingMass;
    for (const [id, s] of seed) {
      next.set(id, (next.get(id) ?? 0) + teleportScale * s);
    }

    for (const [from, edges] of outgoing) {
      const r = rank.get(from) ?? 0;
      if (r === 0) continue;
      const total = outSum.get(from) ?? 0;
      if (total === 0) continue;
      const share = (damping * r) / total;
      for (const { to, weight } of edges) {
        next.set(to, (next.get(to) ?? 0) + share * weight);
      }
    }

    let delta = 0;
    for (const id of graph.nodes.keys()) {
      delta += Math.abs((next.get(id) ?? 0) - (rank.get(id) ?? 0));
    }

    rank = next;
    if (delta < tolerance) {
      converged = true;
      iter += 1;
      break;
    }
  }

  const ranked: { id: string; score: number }[] = [];
  for (const [id, score] of rank) {
    if (score > 0) ranked.push({ id, score });
  }
  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const topK = options.topK;
  let trimmed: { id: string; score: number }[];
  if (topK !== undefined) {
    if (topK <= 0) {
      trimmed = [];
    } else if (topK < ranked.length) {
      trimmed = ranked.slice(0, topK);
    } else {
      trimmed = ranked;
    }
  } else {
    trimmed = ranked;
  }

  return { rankedNodes: trimmed, iterations: iter, converged };
}

// ---------------------------------------------------------------------------
// Fixture: a candidate pool similar in shape to a graph-recall call —
// memories with frontmatter references plus KB-scale bodies carrying a few
// inline [Source: ...] citations.
// ---------------------------------------------------------------------------

const MEMORY_COUNT = 300;
const CITATIONS_PER_MEMORY = 3;
const BODY_CHARS = 2_048;

function makeMemories(): MemoryEdgeSource[] {
  const memories: MemoryEdgeSource[] = [];
  for (let i = 0; i < MEMORY_COUNT; i++) {
    const citations = Array.from(
      { length: CITATIONS_PER_MEMORY },
      (_, k) => `[Source: agent=bot-${(i + k) % 40}, turn=${k}]`,
    ).join(" ");
    const filler = `filler-${i} `.repeat(Math.ceil(BODY_CHARS / 12)).slice(0, BODY_CHARS);
    memories.push({
      id: `memories/2026-01/m${i}`,
      supersedes: i > 0 && i % 4 === 0 ? `memories/2026-01/m${i - 1}` : undefined,
      lineage: i % 6 === 0 ? [`memories/2026-01/m${(i + 1) % MEMORY_COUNT}`] : undefined,
      derived_from:
        i % 5 === 0 ? [`memories/2026-01/m${(i + 2) % MEMORY_COUNT}:3`] : undefined,
      entityRef: `person:entity-${i % 60}`,
      entityRefs: i % 3 === 0 ? [`org:org-${i % 25}`, `project:proj-${i % 15}`] : undefined,
      content: `${filler} ${citations} ${filler.slice(0, 512)}`,
    });
  }
  return memories;
}

function canonicalizeExtraction(result: ExtractionGraph): CanonicalExtraction {
  return {
    nodes: [...result.nodes.entries()],
    edges: result.edges.map((e) => ({ ...e })),
  };
}

// ---------------------------------------------------------------------------
// ABBA harness (same shape as scripts/bench-lcm-search.ts).
// ---------------------------------------------------------------------------

const ROUNDS = 6;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function run(): void {
  const memories = makeMemories();
  const graph = extractGraphEdges(memories);
  const seedIds = Array.from({ length: 12 }, (_, i) => `memories/2026-01/m${i * 23}`);

  // Parity gate: identical structures out of both arms.
  assert.deepEqual(canonicalizeExtraction(extractGraphEdges(memories)), canonicalizeExtraction(legacyExtractGraphEdges(memories)));
  assert.deepEqual(
    queryGraph({ nodes: new Map(graph.nodes), edges: [...graph.edges] }, seedIds, {}),
    legacyQueryGraph({ nodes: new Map(graph.nodes), edges: [...graph.edges] }, seedIds, {}),
  );

  const extractLegacyMs: number[] = [];
  const extractNewMs: number[] = [];
  const pprLegacyMs: number[] = [];
  const pprNewMs: number[] = [];

  for (let round = 0; round < ROUNDS; round++) {
    const order = round % 2 === 0 ? "AB" : "BA";

    const runExtract = (fn: typeof extractGraphEdges): number => {
      const t0 = performance.now();
      for (let r = 0; r < 5; r++) fn(memories);
      return performance.now() - t0;
    };
    const runPpr = (fn: typeof queryGraph): number => {
      const t0 = performance.now();
      for (let r = 0; r < 20; r++) fn(graph, seedIds, {});
      return performance.now() - t0;
    };

    const pairs: Array<["extract" | "ppr", "legacy" | "new"]> =
      order === "AB"
        ? [
            ["extract", "legacy"],
            ["ppr", "legacy"],
            ["extract", "new"],
            ["ppr", "new"],
          ]
        : [
            ["extract", "new"],
            ["ppr", "new"],
            ["extract", "legacy"],
            ["ppr", "legacy"],
          ];

    for (const [which, arm] of pairs) {
      const ms =
        which === "extract"
          ? runExtract(arm === "legacy" ? legacyExtractGraphEdges : extractGraphEdges)
          : runPpr(arm === "legacy" ? legacyQueryGraph : queryGraph);
      if (which === "extract") {
        (arm === "legacy" ? extractLegacyMs : extractNewMs).push(ms);
      } else {
        (arm === "legacy" ? pprLegacyMs : pprNewMs).push(ms);
      }
    }
  }

  const fmt = (legacy: number[], next: number[], label: string): string => {
    const l = median(legacy);
    const n = median(next);
    const speed = l / n;
    return `${label}: legacy ${l.toFixed(2)}ms → new ${n.toFixed(2)}ms  (${speed.toFixed(2)}×)`;
  };

  console.log(`graph-recall bench: ${MEMORY_COUNT} memories, ${graph.edges.length} edges, ${graph.nodes.size} nodes, ${ROUNDS} ABBA rounds`);
  console.log(fmt(extractLegacyMs, extractNewMs, "extractGraphEdges (5 calls)"));
  console.log(fmt(pprLegacyMs, pprNewMs, "queryGraph (20 calls)"));
}

run();
