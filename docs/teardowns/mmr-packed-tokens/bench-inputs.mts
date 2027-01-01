/**
 * Shared inputs for the MMR packed-token benchmark: the real-text corpus, the
 * three snippet sources, and the set baseline MMR replaced in #4223. bench.mts
 * runs the count loop over these rows; check-baseline.mts feeds the same rows
 * to the kernel #4223 replaced. Everything here is deterministic: the same
 * inputs always produce the same counts.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DEFAULT_LAMBDA, normalizeTokens } from "../../../packages/remnic-core/src/recall-mmr.js";

/** Queries per seed; seeds are aggregated into one receipt line per row. */
export const QUERIES = 20;
export const SEEDS = 3;
/** Snippet lengths from the #4223 benchmark table. */
export const WORDS_PER_SNIPPET = [50, 140];
/** The ablation for sample=uniform: distinct words the snippets draw from. */
export const UNIFORM_VOCABULARIES = [100, 400, 1600, 6400, 25600];
/** The same knob for sample=zipf, capped at what the corpus actually has. */
export const ZIPF_VOCABULARIES = [100, 400, 1600, 6400, 16000];
/** The diversity report averages similarity over this many leading results. */
export const HEAD = 10;

export type Result = { path: string; snippet: string; score: number };

const CORPUS_BYTES = readFileSync(new URL("./corpus-words.txt", import.meta.url));
const CORPUS_WORDS = CORPUS_BYTES.toString("utf8").split("\n").filter(Boolean);

/** Word counts in book order, so `windows` snippets keep real text structure. */
const FREQ_BY_RANK = (() => {
  const counts = new Map<string, number>();
  for (const word of CORPUS_WORDS) counts.set(word, (counts.get(word) ?? 0) + 1);
  // Count descending, then lexicographic, so the ranking is fully deterministic.
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
})();

/** The first receipt line: pins the corpus so any drift changes the counts file. */
export function corpusReceipt(): string {
  const sha256 = createHash("sha256").update(CORPUS_BYTES).digest("hex");
  return `mmr corpus words=${CORPUS_WORDS.length} distinct=${FREQ_BY_RANK.length} sha256=${sha256}`;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One rng stream per (source, row, seed); any change to this changes every count. */
export function rowRng(variant: number, vocabulary: number, words: number, seed: number): () => number {
  return mulberry32(variant * 7919 + vocabulary * 29 + words * 524287 + seed * 99991 + 1);
}

/** Scores sit close together so that similarity, not relevance, decides the order. */
export function makeResults(snippets: readonly string[]): Result[] {
  return Array.from(snippets, (snippet, i) => ({
    path: `m${i}`,
    snippet,
    score: 1 - i / 1000,
  }));
}

export interface Row {
  label: string;
  variant: number;
  vocabulary: number;
  snippets: (rng: () => number, words: number, count: number) => string[];
}

/** `vocabulary` distinct names, drawn evenly: vocabulary size is the only variable. */
function uniformSnippets(
  rng: () => number,
  vocabulary: number,
  words: number,
  count: number,
): string[] {
  return Array.from({ length: count }, () =>
    Array.from({ length: words }, () => `w${Math.floor(rng() * vocabulary)}`).join(" "),
  );
}

/** The corpus's most frequent words with their cumulative draw weights. */
interface ZipfTable {
  total: number;
  cumulative: Float64Array;
  words: string[];
}

/**
 * Cumulative counts for the corpus's `vocabulary` most frequent words, so a
 * draw reproduces real word skew while the distinct-word budget stays fixed.
 */
function zipfTable(vocabulary: number): ZipfTable {
  const take = FREQ_BY_RANK.slice(0, Math.min(vocabulary, FREQ_BY_RANK.length));
  const cumulative = new Float64Array(take.length);
  let total = 0;
  for (let i = 0; i < take.length; i++) {
    total += take[i]![1];
    cumulative[i] = total;
  }
  return { total, cumulative, words: take.map(([word]) => word) };
}

function zipfSnippets(rng: () => number, table: ZipfTable, words: number, count: number): string[] {
  const pick = (): string => {
    const u = rng() * table.total;
    let lo = 0;
    let hi = table.cumulative.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (table.cumulative[mid]! > u) hi = mid;
      else lo = mid + 1;
    }
    return table.words[lo]!;
  };
  return Array.from({ length: count }, () => Array.from({ length: words }, pick).join(" "));
}

/** Consecutive corpus windows: real words, real repetition, whole-book vocabulary. */
function windowSnippets(rng: () => number, words: number, count: number): string[] {
  return Array.from({ length: count }, () => {
    const at = Math.floor(rng() * (CORPUS_WORDS.length - words));
    return CORPUS_WORDS.slice(at, at + words).join(" ");
  });
}

/** The rows bench.mts runs, in receipt order: controlled sweep, then real text. */
export function buildRows(): Row[] {
  const rows: Row[] = [];
  for (const vocabulary of UNIFORM_VOCABULARIES) {
    rows.push({
      label: "uniform",
      variant: 1,
      vocabulary,
      snippets: (rng, words, count) => uniformSnippets(rng, vocabulary, words, count),
    });
  }
  for (const vocabulary of ZIPF_VOCABULARIES) {
    const table = zipfTable(vocabulary);
    rows.push({
      label: "zipf",
      variant: 2,
      vocabulary,
      snippets: (rng, words, count) => zipfSnippets(rng, table, words, count),
    });
  }
  rows.push({
    label: "windows",
    variant: 3,
    vocabulary: FREQ_BY_RANK.length,
    snippets: (rng, words, count) => windowSnippets(rng, words, count),
  });
  return rows;
}

/** MMR as it compared snippets before #4223: one hash probe per token, per pair. */
export function setBaseline(results: readonly Result[]) {
  let probes = 0;
  const tokens = results.map((r) => normalizeTokens(r.snippet));
  const similarity = (a: number, b: number): number => {
    let shared = 0;
    for (const token of tokens[a]!) {
      probes++;
      if (tokens[b]!.has(token)) shared++;
    }
    return shared === 0 ? 0 : shared / (tokens[a]!.size + tokens[b]!.size - shared);
  };

  const input = results.map((_, i) => i);
  const remaining = new Set(input);
  const closest = results.map(() => 0);
  const order: number[] = [];
  while (remaining.size > 0) {
    let best = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const i of remaining) {
      const score = DEFAULT_LAMBDA * results[i]!.score - (1 - DEFAULT_LAMBDA) * closest[i]!;
      if (score > bestScore) [best, bestScore] = [i, score];
    }
    order.push(best);
    remaining.delete(best);
    for (const i of remaining) closest[i] = Math.max(closest[i]!, similarity(i, best));
  }

  const headSimilarity = (ids: number[]): number => {
    let sum = 0;
    let pairs = 0;
    for (let i = 0; i < HEAD; i++) {
      for (let j = i + 1; j < HEAD; j++, pairs++) sum += similarity(ids[i]!, ids[j]!);
    }
    return sum / pairs;
  };
  const before = headSimilarity(input);
  const after = headSimilarity(order);
  return { order: order.map((i) => results[i]!.path), before, after, probes };
}

/** Mean milliseconds per query, after one untimed pass. */
export function time(inputs: readonly Result[][], run: (results: Result[]) => void): string {
  for (const results of inputs) run(results);
  const start = performance.now();
  for (const results of inputs) run(results);
  return ((performance.now() - start) / inputs.length).toFixed(3);
}
