/**
 * Counts the comparison work in Remnic's MMR pass with packed token masks (#4223)
 * and with the token sets they replaced, over snippets that share more or less
 * vocabulary. Run it through run.sh. stdout repeats exactly; timings go to stderr.
 */
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_LAMBDA,
  DEFAULT_TOP_N,
  normalizeTokens,
  reorderRecallResultsWithMmr,
} from "../../../packages/remnic-core/src/recall-mmr.js";

const QUERIES = 20;
/** Snippet lengths from the #4223 benchmark table. */
const WORDS_PER_SNIPPET = [50, 140];
/** The ablation: how many distinct words the snippets draw from. */
const VOCABULARIES = [100, 400, 1600, 6400, 25600];
/** The diversity report averages similarity over this many leading results. */
const HEAD = 10;

type Result = { path: string; snippet: string; score: number };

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

/** Scores sit close together so that similarity, not relevance, decides the order. */
function makeResults(rng: () => number, vocabulary: number, words: number): Result[] {
  return Array.from({ length: DEFAULT_TOP_N }, (_, i) => ({
    path: `m${i}`,
    snippet: Array.from({ length: words }, () => `w${Math.floor(rng() * vocabulary)}`).join(" "),
    score: 1 - i / 1000,
  }));
}

/** MMR as it compared snippets before #4223: one hash probe per token, per pair. */
function setBaseline(results: readonly Result[]) {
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

/**
 * Runs the production pass and counts its reads of the packed arrays, which hold
 * (word index, mask) pairs. Each merge step reads one index from both sides, and
 * each index they share reads both masks.
 */
function countPacked(results: readonly Result[]) {
  let indexReads = 0;
  let maskReads = 0;
  const Original = globalThis.Uint32Array;
  globalThis.Uint32Array = new Proxy(Original, {
    construct: (_target, [length]) =>
      new Proxy(new Original(length), {
        get(array, key) {
          if (key === "length") return array.length;
          const index = Number(key);
          if (index % 2 === 0) indexReads++;
          else maskReads++;
          return array[index];
        },
      }),
  });
  try {
    const { reordered, diversity } = reorderRecallResultsWithMmr(results);
    return {
      order: reordered.map((r) => r.path),
      before: diversity.avgPairwiseSimBefore,
      after: diversity.avgPairwiseSimAfter,
      moved: diversity.headReorderCount,
      steps: indexReads / 2,
      ands: maskReads / 2,
    };
  } finally {
    globalThis.Uint32Array = Original;
  }
}

/** Mean milliseconds per query, after one untimed pass. */
function time(inputs: Result[][], run: (results: Result[]) => void): string {
  for (const results of inputs) run(results);
  const start = performance.now();
  for (const results of inputs) run(results);
  return ((performance.now() - start) / inputs.length).toFixed(3);
}

for (const words of WORDS_PER_SNIPPET) {
  for (const vocabulary of VOCABULARIES) {
    const rng = mulberry32(vocabulary + words);
    const inputs = Array.from({ length: QUERIES }, () => makeResults(rng, vocabulary, words));
    let [probes, steps, ands, identical, moved] = [0, 0, 0, 0, 0];
    for (const results of inputs) {
      const { probes: setProbes, ...expected } = setBaseline(results);
      const packed = countPacked(results);
      const { order, before, after } = packed;
      if (isDeepStrictEqual({ order, before, after }, expected)) identical++;
      probes += setProbes;
      steps += packed.steps;
      ands += packed.ands;
      moved += packed.moved;
    }
    console.log(
      `mmr words=${words} vocabulary=${vocabulary} set-probes=${probes} merge-steps=${steps} ` +
        `mask-ands=${ands} steps-per-probe=${(steps / probes).toFixed(2)} ` +
        `identical=${identical}/${QUERIES} head-moves=${moved}/${QUERIES * HEAD}`,
    );
    console.error(
      `timing words=${words} vocabulary=${vocabulary} set-ms=${time(inputs, setBaseline)} ` +
        `packed-ms=${time(inputs, (results) => reorderRecallResultsWithMmr(results))}`,
    );
  }
}
