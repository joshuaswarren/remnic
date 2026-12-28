/**
 * Training-free TTC scoring for deep recall (workbook #81 / #14223).
 */
import { compareDeterministicStrings } from "./deterministic-order.js";
import type { DeepRecallEntry } from "./deep-recall.js";

export const DEFAULT_TTC_TAU = 0.05;
const RRF_K = 60;

export function termFreq(text: string): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token.length === 0) continue;
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

function dot(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let sum = 0;
  for (const [term, weight] of a) sum += weight * (b.get(term) ?? 0);
  return sum;
}

function vectorNorm(tf: ReadonlyMap<string, number>): number {
  return Math.sqrt(dot(tf, tf));
}

export function snapshotWorkingSetScores(
  workingSet: ReadonlyMap<string, { score: number }>,
): Map<string, number> {
  const level = new Map<string, number>();
  for (const [memoryId, entry] of workingSet) level.set(memoryId, entry.score);
  return level;
}

export function sparseSoftmaxWeights(scores: ReadonlyMap<string, number>, tau: number): Map<string, number> {
  const ids = [...scores.keys()];
  if (ids.length === 0) return new Map();
  const tauSafe = tau > 0 ? tau : DEFAULT_TTC_TAU;
  let max = -Infinity;
  for (const id of ids) max = Math.max(max, scores.get(id) ?? 0);
  const weights = new Map<string, number>();
  let sum = 0;
  for (const id of ids) {
    const w = Math.exp(((scores.get(id) ?? 0) - max) / tauSafe);
    weights.set(id, w);
    sum += w;
  }
  const sparse = new Map<string, number>();
  const floor = sum > 0 ? 1 / (ids.length * ids.length) : 0;
  let sparseSum = 0;
  for (const id of ids) {
    const normalized = sum > 0 ? (weights.get(id) ?? 0) / sum : 0;
    const kept = normalized >= floor ? normalized : 0;
    sparse.set(id, kept);
    sparseSum += kept;
  }
  if (sparseSum > 0) {
    for (const id of ids) sparse.set(id, (sparse.get(id) ?? 0) / sparseSum);
  }
  return sparse;
}

export function rdrGlobalReadout(
  levels: ReadonlyArray<ReadonlyMap<string, number>>,
  tau = DEFAULT_TTC_TAU,
): Map<string, number> {
  const fused = new Map<string, number>();
  if (levels.length === 0) return fused;
  for (const level of levels) {
    for (const [id, weight] of sparseSoftmaxWeights(level, tau)) {
      fused.set(id, (fused.get(id) ?? 0) + weight);
    }
  }
  for (const id of fused.keys()) fused.set(id, (fused.get(id) ?? 0) / levels.length);
  return fused;
}

export function rocchioPrfScores(
  query: string,
  contents: ReadonlyMap<string, string>,
  seedScores: ReadonlyMap<string, number>,
  docTermFreqs?: ReadonlyMap<string, ReadonlyMap<string, number>>,
): Map<string, number> {
  const tfOf = (id: string): ReadonlyMap<string, number> =>
    docTermFreqs?.get(id) ?? termFreq(contents.get(id) ?? "");
  const queryVec = termFreq(query);
  const ids = [...contents.keys()].sort(
    (a, b) => (seedScores.get(b) ?? 0) - (seedScores.get(a) ?? 0) || compareDeterministicStrings(a, b),
  );
  const relevant = ids.slice(0, Math.min(3, ids.length));
  const expanded = new Map(queryVec);
  const beta = 0.75;
  for (const id of relevant) {
    for (const [term, count] of tfOf(id)) {
      expanded.set(term, (expanded.get(term) ?? 0) + (beta * count) / relevant.length);
    }
  }
  // `expanded` is fixed across the scan: keep its norm out of the per-doc loop.
  const expandedNorm = vectorNorm(expanded);
  const scores = new Map<string, number>();
  for (const id of ids) {
    const doc = tfOf(id);
    const denom = expandedNorm * vectorNorm(doc);
    scores.set(id, denom > 0 ? dot(expanded, doc) / denom : 0);
  }
  return scores;
}

function meanTermFreq(
  docIds: readonly string[],
  tfOf: (id: string) => ReadonlyMap<string, number>,
): Map<string, number> {
  const mean = new Map<string, number>();
  if (docIds.length === 0) return mean;
  for (const id of docIds) {
    for (const [term, count] of tfOf(id)) {
      mean.set(term, (mean.get(term) ?? 0) + count / docIds.length);
    }
  }
  return mean;
}

export function fisherLdaScores(
  contents: ReadonlyMap<string, string>,
  seedScores: ReadonlyMap<string, number>,
  docTermFreqs?: ReadonlyMap<string, ReadonlyMap<string, number>>,
): Map<string, number> {
  const tfOf = (id: string): ReadonlyMap<string, number> =>
    docTermFreqs?.get(id) ?? termFreq(contents.get(id) ?? "");
  const ids = [...contents.keys()].sort(
    (a, b) => (seedScores.get(b) ?? 0) - (seedScores.get(a) ?? 0) || compareDeterministicStrings(a, b),
  );
  const top = ids.slice(0, Math.min(3, ids.length));
  const muPos = meanTermFreq(top, tfOf);
  const muAll = meanTermFreq(ids, tfOf);
  const direction = new Map<string, number>();
  for (const term of new Set([...muPos.keys(), ...muAll.keys()])) {
    direction.set(term, (muPos.get(term) ?? 0) - (muAll.get(term) ?? 0));
  }
  const scores = new Map<string, number>();
  for (const id of ids) scores.set(id, dot(direction, tfOf(id)));
  return scores;
}

export function rankIdsByScore(scores: ReadonlyMap<string, number>): string[] {
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || compareDeterministicStrings(a[0], b[0]))
    .map(([id]) => id);
}

export function reciprocalRankFusion(rankLists: readonly string[][], k = RRF_K): Map<string, number> {
  const fused = new Map<string, number>();
  for (const list of rankLists) {
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i];
      if (id === undefined) continue;
      fused.set(id, (fused.get(id) ?? 0) + 1 / (k + i + 1));
    }
  }
  return fused;
}

function isInformativeScores(scores: ReadonlyMap<string, number>): boolean {
  if (scores.size === 0) return false;
  if (scores.size === 1) return ([...scores.values()][0] ?? 0) > 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const score of scores.values()) {
    if (score < min) min = score;
    if (score > max) max = score;
  }
  return max - min > 1e-12;
}

export function applyTtcScoring(options: {
  query: string;
  entries: readonly DeepRecallEntry[];
  levelSnapshots: readonly ReadonlyMap<string, number>[];
  tau?: number;
}): DeepRecallEntry[] {
  const baseline = new Map(options.entries.map((entry) => [entry.memoryId, entry.score]));
  const contents = new Map(options.entries.map((entry) => [entry.memoryId, entry.content]));
  // One tokenization per entry, shared by the Rocchio and LDA passes below.
  const docTermFreqs = new Map<string, ReadonlyMap<string, number>>();
  for (const [memoryId, content] of contents) docTermFreqs.set(memoryId, termFreq(content));
  const rdr = rdrGlobalReadout(options.levelSnapshots, options.tau ?? DEFAULT_TTC_TAU);
  const rocchio = rocchioPrfScores(options.query, contents, baseline, docTermFreqs);
  const lda = fisherLdaScores(contents, baseline, docTermFreqs);
  const rankLists: string[][] = [];
  if (isInformativeScores(rdr)) rankLists.push(rankIdsByScore(rdr));
  if (isInformativeScores(rocchio)) {
    const positiveRocchio = new Map<string, number>();
    for (const [id, score] of rocchio) {
      if (score > 0) positiveRocchio.set(id, score);
    }
    rankLists.push(rankIdsByScore(positiveRocchio));
  }
  if (isInformativeScores(lda)) rankLists.push(rankIdsByScore(lda));
  const fused = reciprocalRankFusion(rankLists);
  return [...options.entries]
    .map((entry) => ({ ...entry, score: fused.get(entry.memoryId) ?? 0 }))
    .sort((a, b) => b.score - a.score || compareDeterministicStrings(a.memoryId, b.memoryId));
}

export function recallAtK(rankedIds: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  if (relevant.size === 0) return 0;
  let hits = 0;
  for (const id of rankedIds.slice(0, k)) if (relevant.has(id)) hits += 1;
  return hits / relevant.size;
}

export function ndcgAtK(rankedIds: readonly string[], relevant: ReadonlySet<string>, k: number): number {
  const dcg = rankedIds
    .slice(0, k)
    .reduce((sum, id, index) => sum + (relevant.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  const idealCount = Math.min(k, relevant.size);
  let idcg = 0;
  for (let i = 0; i < idealCount; i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg > 0 ? dcg / idcg : 0;
}
