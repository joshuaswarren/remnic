import { readEdgeConfidence } from "./graph-edge-reinforcement.js";
import type { ActivationPath, GraphEdge, GraphType } from "./graph.js";
import {
  ACTIVATION_EDGE_BLOCK_SIZE,
  internIndexedNode,
  materializeIndexedEdgeBlock,
  materializeIndexedNode,
  type ActivationScratchpad,
  type IndexedActivationAdjacency,
} from "./graph-activation-adjacency.js";
import {
  ActivationPathTracker,
  compareActivationPathCandidates,
  reconstructActivationPath,
} from "./graph-path-reconstruction.js";

/** Threshold below which top-M extraction avoids a full sort. */
const LINEAR_TOP_M_CUTOFF = 64;

const GRAPH_TYPES_BY_CODE: readonly GraphType[] = ["entity", "time", "causal"];
const SCRATCH_GENERATION_LIMIT = 0x3fffffff;

export interface SpreadingActivationResult {
  path: string;
  score: number;
  seed: string;
  hopDepth: number;
  decayedWeight: number;
  graphType: GraphType;
  edgeConfidence: number;
  activationPath?: ActivationPath | null;
}

export interface SpreadingActivationSyncOptions {
  seeds: readonly string[];
  steps: number;
  decay: number;
  floor: number;
  iterations: number;
  lateralInhibitionEnabled: boolean;
  lateralInhibitionBeta: number;
  lateralInhibitionTopM: number;
  recordPaths: boolean;
  deadlineAtMs?: number;
}

function nextScratchGeneration(scratch: ActivationScratchpad): number {
  let gen = scratch.generation + 1;
  if (gen >= SCRATCH_GENERATION_LIMIT) {
    scratch.seedGen.fill(0);
    scratch.candGen.fill(0);
    scratch.reachedMaskGen.fill(0);
    gen = 1;
  }
  scratch.generation = gen;
  return gen;
}

function nextFrontierGeneration(scratch: ActivationScratchpad): number {
  let fGen = scratch.frontierGeneration + 1;
  if (fGen >= SCRATCH_GENERATION_LIMIT) {
    scratch.frontierGen.fill(0);
    fGen = 1;
  }
  scratch.frontierGeneration = fGen;
  return fGen;
}

/**
 * Run PageRank refinement directly over dense integer candidate ids `0..candCount-1`
 * using the cached typed-array adjacency. Avoids all string Map lookups during
 * both outflow construction and power iteration while preserving exact IEEE-754
 * accumulation order and deadline-abort semantics.
 */
function refineIndexedCandidateScores(
  indexed: IndexedActivationAdjacency,
  candNodeIds: readonly number[],
  candScores: number[],
  candCount: number,
  gen: number,
  opts: { iterations: number; floor: number; damping: number; deadlineExpired: () => boolean },
): void {
  const { iterations, floor, damping, deadlineExpired } = opts;
  if (iterations <= 0 || candCount <= 1) return;

  const safeDamping = Math.min(1, Math.max(0, damping));

  const rowStart = new Int32Array(candCount + 1);
  let cap = Math.max(64, candCount * 4);
  let dstSlot = new Int32Array(cap);
  let flowRatio = new Float64Array(cap);
  let edgeCount = 0;

  for (let u = 0; u < candCount; u += 1) {
    if (deadlineExpired()) return;
    rowStart[u] = edgeCount;
    const nodeId = candNodeIds[u]!;
    if (indexed.nodeEdgeStart[nodeId] === -1) {
      if (!materializeIndexedNode(indexed, nodeId, deadlineExpired)) return;
    }
    const eStart = indexed.nodeEdgeStart[nodeId]!;
    const eEnd = indexed.nodeEdgeEnd[nodeId]!;
    if (eStart === eEnd) continue;

    const edgeTargets = indexed.edgeTargets;
    const edgeWeights = indexed.edgeWeights;
    const edgeConfs = indexed.edgeConfs;
    const { candGen, candSlot } = indexed.scratch;
    const rowBegin = edgeCount;
    let total = 0;
    for (let pos = eStart, index = 0; pos < eEnd; pos += 1, index += 1) {
      if ((index & 1023) === 1023 && deadlineExpired()) return;
      const conf = edgeConfs[pos]!;
      if (conf < floor) continue;
      const targetNodeId = edgeTargets[pos]!;
      if (candGen[targetNodeId] !== gen) continue;
      const strength = conf * edgeWeights[pos]!;
      if (edgeCount === cap) {
        cap *= 2;
        const grownDst = new Int32Array(cap);
        grownDst.set(dstSlot);
        dstSlot = grownDst;
        const grownRatio = new Float64Array(cap);
        grownRatio.set(flowRatio);
        flowRatio = grownRatio;
      }
      dstSlot[edgeCount] = candSlot[targetNodeId]!;
      flowRatio[edgeCount] = strength;
      edgeCount += 1;
      total += strength;
    }

    if (total > 0) {
      for (let e = rowBegin; e < edgeCount; e += 1) {
        flowRatio[e] = flowRatio[e]! / total;
      }
    } else {
      edgeCount = rowBegin;
    }
  }
  rowStart[candCount] = edgeCount;

  let cur = new Float64Array(candCount);
  for (let u = 0; u < candCount; u += 1) cur[u] = candScores[u]!;
  let next = new Float64Array(candCount);
  const keepFactor = 1 - safeDamping;
  let completedIterations = 0;

  for (let i = 0; i < iterations; i += 1) {
    if (deadlineExpired()) break;
    for (let u = 0; u < candCount; u += 1) {
      next[u] = keepFactor * cur[u]!;
    }
    let aborted = false;
    for (let u = 0; u < candCount; u += 1) {
      if (deadlineExpired()) {
        aborted = true;
        break;
      }
      const score = cur[u]!;
      const start = rowStart[u]!;
      const end = rowStart[u + 1]!;
      if (start === end) {
        next[u] = next[u]! + safeDamping * score;
        continue;
      }
      const dampedScore = safeDamping * score;
      for (let e = start; e < end; e += 1) {
        if (((e - start) & 1023) === 1023 && deadlineExpired()) {
          aborted = true;
          break;
        }
        const dst = dstSlot[e]!;
        next[dst] = next[dst]! + dampedScore * flowRatio[e]!;
      }
      if (aborted) break;
    }
    if (aborted) break;
    const swap = cur;
    cur = next;
    next = swap;
    completedIterations += 1;
  }

  if (completedIterations > 0) {
    for (let u = 0; u < candCount; u += 1) {
      candScores[u] = cur[u]!;
    }
  }
}

interface TopScoreSelection {
  top: number[];
  descending: boolean;
}

function selectTopScores(
  source: Map<string, number> | number[],
  topM: number,
): TopScoreSelection {
  const isArray = Array.isArray(source);
  const n = isArray ? source.length : source.size;
  if (n === 0 || topM === 0) return { top: [], descending: true };

  const allValues = (): number[] => (isArray ? source.slice() : Array.from(source.values()));

  // Preserve exact Array.prototype.slice(0, topM) behavior for negative topM.
  if (topM < 0) {
    return {
      top: allValues()
        .sort((a, b) => b - a)
        .slice(0, topM),
      descending: false,
    };
  }

  // slice(0, NaN) selects nothing, whereas +Infinity includes every score.
  const k = Math.min(n, Math.trunc(topM));
  if (Number.isNaN(k) || k <= 0) return { top: [], descending: true };

  const iter: Iterable<number> = isArray ? source : source.values();
  if (k <= LINEAR_TOP_M_CUTOFF) {
    const top: number[] = [];
    for (const value of iter) {
      if (Number.isNaN(value)) {
        return {
          top: allValues()
            .sort((a, b) => b - a)
            .slice(0, k),
          descending: false,
        };
      }
      if (top.length === k && value <= top[k - 1]!) continue;
      let pos = top.length < k ? top.length : k - 1;
      while (pos > 0 && value > top[pos - 1]!) {
        if (pos < k) top[pos] = top[pos - 1]!;
        pos -= 1;
      }
      top[pos] = value;
    }
    return { top, descending: true };
  }

  const arr = new Float64Array(n);
  let i = 0;
  for (const value of iter) {
    if (Number.isNaN(value)) {
      return {
        top: allValues()
          .sort((a, b) => b - a)
          .slice(0, k),
        descending: false,
      };
    }
    arr[i] = value;
    i += 1;
  }
  arr.sort();
  const top = new Array<number>(k);
  for (let j = 0; j < k; j += 1) {
    top[j] = arr[n - 1 - j]!;
  }
  return { top, descending: true };
}

function applyLateralInhibitionToArray(
  candScores: number[],
  candCount: number,
  beta: number,
  topM: number,
): void {
  if (beta === 0 || topM === 0 || candCount <= 1) return;
  const { top: topScores, descending } = selectTopScores(candScores, topM);
  const topLen = topScores.length;

  for (let idx = 0; idx < candCount; idx += 1) {
    const u = candScores[idx]!;
    let inhibition = 0;
    if (descending) {
      for (let i = 0; i < topLen; i += 1) {
        const uK = topScores[i]!;
        if (uK <= u) break;
        inhibition += uK - u;
      }
    } else {
      for (let i = 0; i < topLen; i += 1) {
        const uK = topScores[i]!;
        if (uK > u) inhibition += uK - u;
      }
    }
    candScores[idx] = Math.max(0, u - beta * inhibition);
  }
}

/**
 * Synchronous spreading-activation BFS + optional PageRank refinement +
 * optional lateral inhibition over an {@link IndexedActivationAdjacency}.
 *
 * Kept strictly synchronous so the reusable generation-stamped scratchpad on
 * `indexed` can never be interleaved across concurrent async callers.
 */
export function runSpreadingActivationSync(
  indexed: IndexedActivationAdjacency,
  opts: SpreadingActivationSyncOptions,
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
    deadlineAtMs,
  } = opts;

  if (steps <= 0 || seeds.length === 0) return [];

  const deadlineExpired = (): boolean =>
    deadlineAtMs !== undefined && Date.now() >= deadlineAtMs;

  const { idToNode, scratch } = indexed;
  const gen = nextScratchGeneration(scratch);

  // Deduplicate seeds in first-seen order. Only intern seeds that already exist
  // in the graph (avoiding unbounded nodeToId growth from nonexistent probe
  // seeds); any remaining seed strings are tracked ephemerally for this call so
  // directed causal edges targeting an out-degree-0 seed still exclude it.
  const activeSeedIds: number[] = [];
  const activeSeedNames: string[] = [];
  let unindexedSeeds: Set<string> | null = null;
  for (let i = 0; i < seeds.length; i += 1) {
    const seed = seeds[i]!;
    let id = indexed.nodeToId.get(seed);
    if (id === undefined) {
      if (indexed.adj.has(seed)) {
        id = internIndexedNode(indexed, seed);
      } else {
        if (unindexedSeeds === null) unindexedSeeds = new Set<string>();
        unindexedSeeds.add(seed);
        continue;
      }
    }
    if (scratch.seedGen[id] === gen) continue;
    scratch.seedGen[id] = gen;
    activeSeedIds.push(id);
    activeSeedNames.push(seed);
  }
  const seedCount = activeSeedIds.length;
  if (seedCount === 0) return [];

  // Bitmask tracking for <=31 seeds (covers normal recall top-K with zero allocations);
  // fallback Set<number> per seed only when >31 unique seeds are supplied.
  const useBitmask = seedCount <= 31;
  const reachedSets: Array<Set<number>> | null = useBitmask ? null : new Array<Set<number>>(seedCount);
  let frontierNodes: number[][] = new Array<number[]>(seedCount);
  let frontierActs: number[][] = new Array<number[]>(seedCount);

  for (let s = 0; s < seedCount; s += 1) {
    const seedId = activeSeedIds[s]!;
    frontierNodes[s] = [seedId];
    frontierActs[s] = [1];
    if (useBitmask) {
      scratch.reachedMaskGen[seedId] = gen;
      scratch.reachedMask[seedId] = 1 << s;
    } else {
      reachedSets![s] = new Set<number>([seedId]);
    }
  }

  const pathTracker = recordPaths ? new ActivationPathTracker(activeSeedNames) : null;
  const predecessors = pathTracker?.predecessors ?? null;

  const candNodeIds: number[] = [];
  const candScores: number[] = [];
  const candProvSeedIdx: number[] = [];
  const candProvHop: number[] = [];
  const candProvWeight: number[] = [];
  const candProvType: number[] = [];
  const candProvConf: number[] = [];
  const candProvPathKey: string[] = [];

  const finalizeScores = (): SpreadingActivationResult[] => {
    const count = candNodeIds.length;
    const results = new Array<SpreadingActivationResult>(count);
    for (let i = 0; i < count; i += 1) {
      results[i] = {
        path: idToNode[candNodeIds[i]!]!,
        score: candScores[i]!,
        seed: activeSeedNames[candProvSeedIdx[i]!]!,
        hopDepth: candProvHop[i]!,
        decayedWeight: candProvWeight[i]!,
        graphType: GRAPH_TYPES_BY_CODE[candProvType[i]!]!,
        edgeConfidence: candProvConf[i]!,
      };
    }
    results.sort((a, b) => {
      const scoreDelta = b.score - a.score;
      if (scoreDelta !== 0 || !recordPaths) return scoreDelta;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    if (!recordPaths || !predecessors) return results;
    for (let i = 0; i < count; i += 1) {
      const result = results[i]!;
      result.activationPath = reconstructActivationPath(result.seed, result.path, predecessors, steps);
    }
    return results;
  };

  let frontierHasNodes = true;
  for (let hop = 0; hop < steps && frontierHasNodes; hop += 1) {
    if (deadlineExpired()) return finalizeScores();
    const nextHop = hop + 1;
    const hasMoreHops = nextHop < steps;
    const nextFrontierNodes: number[][] | null = hasMoreHops ? new Array<number[]>(seedCount) : null;
    const nextFrontierActs: number[][] | null = hasMoreHops ? new Array<number[]>(seedCount) : null;
    frontierHasNodes = false;

    for (let s = 0; s < seedCount; s += 1) {
      const sNodes = frontierNodes[s]!;
      if (sNodes.length === 0) {
        if (hasMoreHops) {
          nextFrontierNodes![s] = [];
          nextFrontierActs![s] = [];
        }
        continue;
      }
      const sActs = frontierActs[s]!;
      const seedBit = useBitmask ? 1 << s : 0;
      const reachedSet = useBitmask ? null : reachedSets![s]!;
      const sourceSeedName = recordPaths ? activeSeedNames[s]! : "";

      let nextNodesForSeed: number[] | null = null;
      let nextActsForSeed: number[] | null = null;
      let fGen = 0;
      if (hasMoreHops) {
        nextNodesForSeed = [];
        nextActsForSeed = [];
        fGen = nextFrontierGeneration(scratch);
      }

      for (let f = 0; f < sNodes.length; f += 1) {
        const nodeId = sNodes[f]!;
        const activation = sActs[f]!;
        const cachedStart = indexed.nodeEdgeStart[nodeId]!;
        const coldEdges = cachedStart === -1 ? indexed.adj.get(idToNode[nodeId]!) : undefined;
        const eStart = coldEdges ? indexed.edgeLen : cachedStart;
        const eEnd = coldEdges ? eStart + coldEdges.length : indexed.nodeEdgeEnd[nodeId]!;
        if (eStart < 0 || eStart === eEnd) continue;
        const nodeName = recordPaths ? idToNode[nodeId]! : "";

        for (let pos = eStart, i = 0; pos < eEnd; pos += 1, i += 1) {
          if (i % ACTIVATION_EDGE_BLOCK_SIZE === 0) {
            if (deadlineExpired()) return finalizeScores();
            if (coldEdges) materializeIndexedEdgeBlock(indexed, nodeId, coldEdges, i);
          }
          // Read through the current buffers: interning a block can grow them.
          const { seedGen, candGen, candSlot, reachedMaskGen, reachedMask, frontierGen, frontierSlot } = scratch;
          const conf = indexed.edgeConfs[pos]!;
          if (conf < floor) continue;
          const neighborId = indexed.edgeTargets[pos]!;
          if (useBitmask) {
            if (reachedMaskGen[neighborId] === gen && (reachedMask[neighborId]! & seedBit) !== 0) {
              continue;
            }
          } else if (reachedSet!.has(neighborId)) {
            continue;
          }
          if (seedGen[neighborId] === gen) continue;
          if (unindexedSeeds !== null && unindexedSeeds.has(idToNode[neighborId]!)) {
            seedGen[neighborId] = gen;
            continue;
          }

          const score = activation * indexed.edgeWeights[pos]! * conf * decay;
          const typeCode = indexed.edgeTypes[pos]!;

          let slot: number;
          if (candGen[neighborId] === gen) {
            slot = candSlot[neighborId]!;
            candScores[slot] = candScores[slot]! + score;
            if (pathTracker !== null) {
              const candidatePathKey = pathTracker.consider(
                sourceSeedName,
                nodeName,
                idToNode[neighborId]!,
                nextHop,
                score,
                conf,
                GRAPH_TYPES_BY_CODE[typeCode]!,
              );
              const shouldReplace =
                compareActivationPathCandidates(
                  { hopDepth: nextHop, landingStrength: score, pathKey: candidatePathKey },
                  {
                    hopDepth: candProvHop[slot]!,
                    landingStrength: candProvWeight[slot]!,
                    pathKey: candProvPathKey[slot]!,
                  },
                ) > 0;
              if (shouldReplace) {
                candProvSeedIdx[slot] = s;
                candProvHop[slot] = nextHop;
                candProvWeight[slot] = score;
                candProvType[slot] = typeCode;
                candProvConf[slot] = conf;
                candProvPathKey[slot] = candidatePathKey;
              }
            } else {
              const prevHop = candProvHop[slot]!;
              if (nextHop < prevHop || (nextHop === prevHop && score > candProvWeight[slot]!)) {
                candProvSeedIdx[slot] = s;
                candProvHop[slot] = nextHop;
                candProvWeight[slot] = score;
                candProvType[slot] = typeCode;
                candProvConf[slot] = conf;
              }
            }
          } else {
            slot = candNodeIds.length;
            candGen[neighborId] = gen;
            candSlot[neighborId] = slot;
            candNodeIds.push(neighborId);
            // Accumulate from +0 as in the Map traversal; provenance retains the raw sign.
            candScores.push(0 + score);
            candProvSeedIdx.push(s);
            candProvHop.push(nextHop);
            candProvWeight.push(score);
            candProvType.push(typeCode);
            candProvConf.push(conf);
            if (pathTracker !== null) {
              const candidatePathKey = pathTracker.consider(
                sourceSeedName,
                nodeName,
                idToNode[neighborId]!,
                nextHop,
                score,
                conf,
                GRAPH_TYPES_BY_CODE[typeCode]!,
              );
              candProvPathKey.push(candidatePathKey);
            }
          }

          if (hasMoreHops) {
            if (frontierGen[neighborId] === fGen) {
              const fSlot = frontierSlot[neighborId]!;
              nextActsForSeed![fSlot] = nextActsForSeed![fSlot]! + score;
            } else {
              const fSlot = nextNodesForSeed!.length;
              frontierGen[neighborId] = fGen;
              frontierSlot[neighborId] = fSlot;
              nextNodesForSeed!.push(neighborId);
              nextActsForSeed!.push(score);
            }
          }
        }
      }

      if (hasMoreHops) {
        nextFrontierNodes![s] = nextNodesForSeed!;
        nextFrontierActs![s] = nextActsForSeed!;
        if (nextNodesForSeed!.length > 0) frontierHasNodes = true;
      }
    }

    if (!hasMoreHops) break;
    const { reachedMaskGen, reachedMask } = scratch;
    for (let s = 0; s < seedCount; s += 1) {
      const nextNodes = nextFrontierNodes![s]!;
      if (nextNodes.length === 0) continue;
      if (useBitmask) {
        const seedBit = 1 << s;
        for (let i = 0; i < nextNodes.length; i += 1) {
          const nid = nextNodes[i]!;
          if (reachedMaskGen[nid] === gen) {
            reachedMask[nid] = reachedMask[nid]! | seedBit;
          } else {
            reachedMaskGen[nid] = gen;
            reachedMask[nid] = seedBit;
          }
        }
      } else {
        const reachedSet = reachedSets![s]!;
        for (let i = 0; i < nextNodes.length; i += 1) {
          reachedSet.add(nextNodes[i]!);
        }
      }
    }
    frontierNodes = nextFrontierNodes!;
    frontierActs = nextFrontierActs!;
  }

  const candCount = candNodeIds.length;

  // Issue #681 PR 3/3 — optional PageRank-style refinement directly over the dense candidate set.
  if (!deadlineExpired() && iterations > 0 && candCount > 1) {
    refineIndexedCandidateScores(indexed, candNodeIds, candScores, candCount, gen, {
      iterations,
      floor,
      damping: 0.85,
      deadlineExpired,
    });
  }

  // Apply lateral inhibition if enabled (Synapse-inspired competitive suppression).
  if (deadlineExpired()) return finalizeScores();
  if (lateralInhibitionEnabled && candCount > 1) {
    applyLateralInhibitionToArray(candScores, candCount, lateralInhibitionBeta, lateralInhibitionTopM);
  }

  return finalizeScores();
}

/**
 * PageRank-style refinement on top of the BFS activation map.
 *
 * Each iteration redistributes a fraction of every node's score along
 * its outgoing edges, scaled by edge confidence. Confidence below
 * `floor` is filtered out before redistribution, mirroring the BFS
 * pruning rule. Mutates `scores` in place.
 *
 * Uses dense 0..N-1 integer node indexing, a CSR outflow buffer with
 * pre-normalized edge ratios, and double-buffered Float64Arrays so the
 * inner power-iteration loop performs zero Map lookups or per-iteration
 * allocations while preserving exact IEEE-754 accumulation order and
 * deadline-abort semantics.
 *
 * Exported for tests; in production, call sites pass the same adjacency
 * map already used by BFS so behavior stays consistent.
 */
export function applyPageRankRefinement(
  scores: Map<string, number>,
  adj: Map<string, GraphEdge[]>,
  opts: { iterations: number; floor: number; damping: number; deadlineAtMs?: number },
): void {
  const { iterations, floor, damping, deadlineAtMs } = opts;
  const n = scores.size;
  if (iterations <= 0 || n === 0) return;

  const safeDamping = Math.min(1, Math.max(0, damping));
  const deadlineExpired = (): boolean =>
    deadlineAtMs !== undefined && Date.now() >= deadlineAtMs;

  const nodes = new Array<string>(n);
  const nodeToIdx = new Map<string, number>();
  let cur = new Float64Array(n);
  let idx = 0;
  for (const [node, score] of scores) {
    nodes[idx] = node;
    nodeToIdx.set(node, idx);
    cur[idx] = score;
    idx += 1;
  }

  // Pre-compute where each candidate node's score flows in CSR layout:
  // rowStart[u]..rowStart[u+1] spans node u's eligible in-scores edges,
  // with flowRatio[e] = (confidence * weight) / total pre-computed once.
  //
  // Codex P1 (#735): the denominator MUST be computed over the same
  // eligible-neighbor set the iteration redistributes into — i.e.
  // edges whose neighbor is in `scores`.
  const rowStart = new Int32Array(n + 1);
  let cap = Math.max(64, n * 4);
  let dstIdx = new Int32Array(cap);
  let flowRatio = new Float64Array(cap);
  let edgeCount = 0;

  for (let u = 0; u < n; u += 1) {
    if (deadlineExpired()) return;
    rowStart[u] = edgeCount;
    const node = nodes[u]!;
    const edges = adj.get(node);
    if (!edges || edges.length === 0) continue;

    const rowBegin = edgeCount;
    let total = 0;
    for (let index = 0; index < edges.length; index += 1) {
      if ((index & 1023) === 1023 && deadlineExpired()) return;
      const edge = edges[index]!;
      const confidence = readEdgeConfidence(edge);
      if (confidence < floor) continue;
      const neighbor = edge.to === node ? edge.from : edge.to;
      const targetIdx = nodeToIdx.get(neighbor);
      if (targetIdx === undefined) continue;
      const strength = confidence * edge.weight;
      if (edgeCount === cap) {
        cap *= 2;
        const grownDst = new Int32Array(cap);
        grownDst.set(dstIdx);
        dstIdx = grownDst;
        const grownRatio = new Float64Array(cap);
        grownRatio.set(flowRatio);
        flowRatio = grownRatio;
      }
      dstIdx[edgeCount] = targetIdx;
      flowRatio[edgeCount] = strength;
      edgeCount += 1;
      total += strength;
    }

    if (total > 0) {
      for (let e = rowBegin; e < edgeCount; e += 1) {
        flowRatio[e] = flowRatio[e]! / total;
      }
    } else {
      // Zero or non-positive total outflow falls back to dangling-node mass retention.
      edgeCount = rowBegin;
    }
  }
  rowStart[n] = edgeCount;

  let next = new Float64Array(n);
  const keepFactor = 1 - safeDamping;
  let completedIterations = 0;

  for (let i = 0; i < iterations; i += 1) {
    if (deadlineExpired()) break;
    for (let u = 0; u < n; u += 1) {
      next[u] = keepFactor * cur[u]!;
    }
    let aborted = false;
    for (let u = 0; u < n; u += 1) {
      if (deadlineExpired()) {
        aborted = true;
        break;
      }
      const score = cur[u]!;
      const start = rowStart[u]!;
      const end = rowStart[u + 1]!;
      if (start === end) {
        next[u] = next[u]! + safeDamping * score;
        continue;
      }
      const dampedScore = safeDamping * score;
      for (let e = start; e < end; e += 1) {
        if (((e - start) & 1023) === 1023 && deadlineExpired()) {
          aborted = true;
          break;
        }
        const dst = dstIdx[e]!;
        next[dst] = next[dst]! + dampedScore * flowRatio[e]!;
      }
      if (aborted) break;
    }
    if (aborted) break;
    const swap = cur;
    cur = next;
    next = swap;
    completedIterations += 1;
  }

  if (completedIterations > 0) {
    for (let u = 0; u < n; u += 1) {
      scores.set(nodes[u]!, cur[u]!);
    }
  }
}

/**
 * Lateral inhibition (Synapse-inspired).
 *
 * For each node, the top-M higher-activation competitors exert inhibition
 * proportional to their activation difference. Output is clamped to [0, ∞).
 *
 * No sigmoid is applied here — downstream `normalizeGraphActivationScore`
 * already applies x/(1+x) soft squash, so adding a sigmoid would double-
 * normalize and cap graph influence at ~50%.
 *
 * Formula: u_hat_i = max(0, u_i - beta * sum_{k in top-M where u_k > u_i}(u_k - u_i))
 *
 * When beta=0 or topM=0, returns original scores unchanged (no-op).
 */
export function applyLateralInhibition(
  scores: Map<string, number>,
  opts: { beta: number; topM: number },
): Map<string, number> {
  const { beta, topM } = opts;
  if (beta === 0 || topM === 0) return new Map(scores);

  const { top: topScores, descending } = selectTopScores(scores, topM);
  const topLen = topScores.length;

  const result = new Map<string, number>();
  for (const [node, u] of scores) {
    let inhibition = 0;
    if (descending) {
      for (let i = 0; i < topLen; i += 1) {
        const uK = topScores[i]!;
        if (uK <= u) break;
        inhibition += uK - u;
      }
    } else {
      for (let i = 0; i < topLen; i += 1) {
        const uK = topScores[i]!;
        if (uK > u) inhibition += uK - u;
      }
    }
    result.set(node, Math.max(0, u - beta * inhibition));
  }

  return result;
}
