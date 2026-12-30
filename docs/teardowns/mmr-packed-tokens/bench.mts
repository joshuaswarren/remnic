/**
 * Splits the work #4223 saved in Remnic's MMR pass into its two changes. run.sh calls
 * it with a directory holding the kernel from both pinned commits:
 *
 *   before.mts  the parent of #4223, which compares token sets
 *   after.mts   #4223, which compares packed token masks
 *
 *   bench.mts <kernels> <snippets>         count the work; stdout repeats exactly
 *   bench.mts <kernels> <snippets> --time  measure CPU time instead
 *
 * Counting replaces built-ins that the timed code needs intact, so one process never
 * does both.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

/** Results per question in the snippet file, and the default MMR window. */
const WINDOW = 40;
/** The ablation on real snippets. Default recall asks search for 20 results. */
const POOLS = [2, 3, 5, 10, 20, 40];
/** The ablation on random snippets: how many distinct words they draw from. */
const VOCABULARIES = [100, 400, 1600, 6400, 25600];
/** Snippet lengths from the #4223 benchmark table. */
const WORDS_PER_SNIPPET = [50, 140];
const SEEDS = 5;
const QUERIES_PER_SEED = 4;
const ROUNDS = 40;

type Result = { path: string; snippet: string; score: number };
type Outcome = { reordered: Result[]; diversity: { headReorderCount: number } };
type Reorder = (results: readonly Result[]) => Outcome;

const [kernels, snippets, mode] = process.argv.slice(2);
if (!kernels || !snippets) throw new Error("usage: bench.mts <kernels> <snippets> [--time]");

const before = readFileSync(path.join(kernels, "before.mts"), "utf8");
const after = readFileSync(path.join(kernels, "after.mts"), "utf8");

/** Replaces text that must occur exactly once, so an ablation cannot silently do nothing. */
function swap(source: string, from: string, to: string): string {
  if (source.split(from).length !== 2) throw new Error(`expected exactly one: ${from}`);
  return source.replace(from, () => to);
}

function functionSource(source: string, name: string): string {
  const [found] = source.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}$`, "m")) ?? [];
  if (!found) throw new Error(`no function ${name}`);
  return found;
}

/** #4223 with its masks taken out: the old set comparison, tokenizing each snippet once. */
function withoutMasks(): string {
  let source = after;
  for (const name of ["createSimilarity", "jaccardSimilarity"]) {
    source = swap(source, functionSource(after, name), functionSource(before, name));
  }
  return source;
}

/** #4223 with one word per mask, so the packed arrays are sorted lists of word numbers. */
function oneWordPerMask(): string {
  return swap(swap(after, "id >>> 5", "id"), "1 << (id & 31)", "1");
}

async function load(name: string, source: string): Promise<Reorder> {
  const file = path.join(kernels!, `${name}.mts`);
  writeFileSync(file, source);
  return (await import(pathToFileURL(file).href)).reorderRecallResultsWithMmr;
}

const versions = {
  before: await load("before", before),
  "no-masks": await load("no-masks", withoutMasks()),
  "one-word-masks": await load("one-word-masks", oneWordPerMask()),
  after: await load("after", after),
};
type Version = keyof typeof versions;
// SAFETY: `versions` is the literal above and nothing adds to it, so its keys are the Versions.
const names = Object.keys(versions) as Version[];

function readSnippets(): Result[][] {
  const lines = readFileSync(snippets!, "utf8").trimEnd().split("\n");
  const queries: Result[][] = [];
  for (let at = 0; at < lines.length; at += WINDOW) {
    queries.push(
      lines.slice(at, at + WINDOW).map((line, i) => {
        const [score, snippet] = line.split("\t");
        return { path: `m${i}`, snippet: snippet!, score: Number(score) };
      }),
    );
  }
  return queries;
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

/** Scores sit close together so that similarity, not relevance, decides the order. */
function randomResults(rng: () => number, vocabulary: number, words: number): Result[] {
  return Array.from({ length: WINDOW }, (_, i) => ({
    path: `m${i}`,
    snippet: Array.from({ length: words }, () => `w${Math.floor(rng() * vocabulary)}`).join(" "),
    score: 1 - i / 1000,
  }));
}

const count = { hashCalls: 0, indexReads: 0, masks: 0 };

/** Counts every Map and Set lookup or insert, and every read of a packed array. */
function instrument(): void {
  const { get: mapGet, set: mapSet, has: mapHas } = Map.prototype;
  Map.prototype.get = function (key) {
    count.hashCalls++;
    return mapGet.call(this, key);
  };
  Map.prototype.set = function (key, value) {
    count.hashCalls++;
    return mapSet.call(this, key, value);
  };
  Map.prototype.has = function (key) {
    count.hashCalls++;
    return mapHas.call(this, key);
  };
  const { add: setAdd, has: setHas } = Set.prototype;
  Set.prototype.add = function (value) {
    count.hashCalls++;
    return setAdd.call(this, value);
  };
  Set.prototype.has = function (value) {
    count.hashCalls++;
    return setHas.call(this, value);
  };

  // Packed arrays hold (word index, mask) pairs. Each merge step reads one index from
  // both sides, so index reads are twice the merge steps.
  const Original = globalThis.Uint32Array;
  globalThis.Uint32Array = new Proxy(Original, {
    construct: (_target, [length]) => {
      count.masks += length / 2;
      return new Proxy(new Original(length), {
        get(array, key) {
          if (key === "length") return array.length;
          const index = Number(key);
          if (index % 2 === 0) count.indexReads++;
          return array[index];
        },
      });
    },
  });
}

type Work = { hash: number; steps: number; masks: number };

type Measured = { outcome: Outcome; work: Work };

function measure(run: Reorder, results: Result[]): Measured {
  Object.assign(count, { hashCalls: 0, indexReads: 0, masks: 0 });
  const outcome = run(results);
  const { hashCalls, indexReads, masks } = count;
  return { outcome, work: { hash: hashCalls, steps: indexReads / 2, masks } };
}

/**
 * Runs each version over the same queries and prints one line per version. `work` and
 * `more-work` compare it with no-masks, which differs from after only in the masks.
 */
function countWork(label: string, queries: Result[][], compared: Version[] = names): void {
  const totals = new Map(
    compared.map((name) => [name, { hash: 0, steps: 0, masks: 0, identical: 0, more: 0 }]),
  );
  let moved = 0;
  let baseline = 0;
  for (const results of queries) {
    const expected = measure(versions.before, results).outcome;
    const { work: unmasked } = measure(versions["no-masks"], results);
    moved += expected.diversity.headReorderCount;
    baseline += unmasked.hash;
    for (const [name, total] of totals) {
      const { outcome, work } = measure(versions[name], results);
      total.hash += work.hash;
      total.steps += work.steps;
      total.masks += work.masks;
      if (isDeepStrictEqual(outcome, expected)) total.identical++;
      if (work.hash + work.steps > unmasked.hash) total.more++;
    }
  }
  for (const [name, { hash, steps, masks, identical, more }] of totals) {
    console.log(
      `${label} version=${name} hash-calls=${hash} merge-steps=${steps} masks=${masks} ` +
        `work=${((hash + steps) / baseline).toFixed(2)} more-work=${more}/${queries.length} ` +
        `identical=${identical}/${queries.length} head-moves=${moved}`,
    );
  }
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(q * (sorted.length - 1))]!;
}

/**
 * CPU time per query. The versions take turns in alternating order, and each speedup is
 * the median of the ratios within a round, so a slow spell hits both sides of a ratio.
 */
function timeVersions(label: string, queries: Result[][]): void {
  const samples = new Map<Version, number[]>(names.map((name) => [name, []]));
  const order = [...names];
  const repeats = Math.ceil(WINDOW / queries[0]!.length);
  for (let round = -ROUNDS / 2; round < ROUNDS; round++) {
    for (const name of order.reverse()) {
      const start = process.cpuUsage();
      for (let i = 0; i < repeats; i++) for (const results of queries) versions[name](results);
      const { user, system } = process.cpuUsage(start);
      if (round >= 0) samples.get(name)!.push((user + system) / 1000 / repeats / queries.length);
    }
  }
  for (const [name, times] of samples) {
    const speedup = (reference: Version): string => {
      const ratios = samples.get(reference)!.map((time, round) => time / times[round]!);
      const [low, middle, high] = [0.25, 0.5, 0.75].map((q) => quantile(ratios, q).toFixed(2));
      return `${middle} (${low}-${high})`;
    };
    console.log(
      `${label} version=${name} cpu-ms=${quantile(times, 0.5).toFixed(4)} ` +
        `speedup-vs-before=${speedup("before")} speedup-vs-no-masks=${speedup("no-masks")}`,
    );
  }
}

const real = readSnippets();
if (mode !== "--time") instrument();
const report = mode === "--time" ? timeVersions : countWork;

for (const pool of POOLS) {
  report(`real pool=${pool}`, real.map((results) => results.slice(0, pool)));
}
if (mode !== "--time") {
  for (const words of WORDS_PER_SNIPPET) {
    for (const vocabulary of VOCABULARIES) {
      const queries = Array.from({ length: SEEDS }, (_, seed) => {
        const rng = mulberry32(seed * 1_000_003 + vocabulary + words);
        return Array.from({ length: QUERIES_PER_SEED }, () => randomResults(rng, vocabulary, words));
      });
      countWork(`random words=${words} vocabulary=${vocabulary}`, queries.flat(), ["no-masks", "after"]);
    }
  }
}
