/**
 * Counts how much of the exact top 20 survives Remnic's HNSW candidate search.
 * run.sh runs it on the pinned corpora. stdout repeats exactly; timings go to stderr.
 *
 * Mirrors EmbeddingFallback.searchAnnIndex: take `ef` candidates from the graph,
 * restore index order, rescore with the production cosine, keep the top `FETCHED`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { prepareEmbeddingCosine } from "../../../packages/remnic-core/src/embedding-cosine.js";
import { HnswIndex } from "../../../packages/remnic-core/src/hnsw-index.js";

/** Recall keeps qmdMaxResults (default 8) and fetches 12 more as headroom. */
const KEPT = 8;
const FETCHED = KEPT + 12;
const QUERIES = 200;
const SEEDS = [1, 2, 3];
const UNIFORM_DIM = 64;
/** searchAnnIndex uses max(64, limit * 8); the other widths are the ablation. */
const DEFAULT_EF = Math.max(64, FETCHED * 8);
const EF_VALUES = [20, 40, 80, DEFAULT_EF, 320, 640];

type Entries = Record<string, { vector: number[] }>;
interface Counter {
  count: number;
}
/** Totals for one `ef` across every seed; `found` has one entry per seed. */
interface Tally {
  ef: number;
  found: number[];
  complete: number;
  kept: number;
  distances: number;
}
/** Returns `count` vectors for one seed: the index entries, then the queries. */
type Sampler = (count: number, rng: () => number) => number[][];

function usage(message: string): never {
  console.error(
    `${message}\nusage: bench.mts uniform <index size>...\n       bench.mts <file.i8> --dim <d> <index size>...`,
  );
  process.exit(2);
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

const uniform: Sampler = (count, rng) =>
  Array.from({ length: count }, () => Array.from({ length: UNIFORM_DIM }, () => rng() * 2 - 1));

/** Draws rows without replacement from a file written by pack-vectors.mjs. */
function fromFile(file: string, dim: number): Sampler {
  const bytes = readFileSync(file);
  const data = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  const rows = data.length / dim;
  if (!Number.isInteger(rows)) usage(`${file} is not a whole number of ${dim}-dimensional rows`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(`vectors ${path.basename(file)} rows=${rows} dim=${dim} sha256=${sha256}`);
  return (count, rng) => {
    if (count > rows) usage(`${file} has ${rows} rows; this size needs ${count}`);
    const order = Uint32Array.from({ length: rows }, (_, row) => row);
    return Array.from({ length: count }, (_, i) => {
      const j = i + Math.floor(rng() * (rows - i));
      [order[i], order[j]] = [order[j]!, order[i]!];
      return Array.from(data.subarray(order[i]! * dim, (order[i]! + 1) * dim));
    });
  };
}

/**
 * Counts distance calculations in `index.search`. Each one reads the `vector` of
 * exactly one graph node, so counting those reads needs no change to the kernel.
 */
function countDistances(index: HnswIndex): Counter {
  const counter: Counter = { count: 0 };
  for (const node of index["nodes"]) {
    const { vector } = node;
    Object.defineProperty(node, "vector", {
      get() {
        counter.count++;
        return vector;
      },
    });
  }
  return counter;
}

const norms: Parameters<typeof prepareEmbeddingCosine>[1] = new WeakMap();

function rescore(entries: Entries, ids: readonly string[], query: number[]): string[] {
  const score = prepareEmbeddingCosine(query, norms);
  return ids
    .map((id) => ({ id, score: score(entries[id]!.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, FETCHED)
    .map((hit) => hit.id);
}

function measure(corpus: string, sampler: Sampler, size: number): void {
  const tallies = EF_VALUES.map((ef): Tally => ({ ef, found: [], complete: 0, kept: 0, distances: 0 }));
  for (const seed of SEEDS) {
    const vectors = sampler(size + QUERIES, mulberry32(seed));
    const queries = vectors.splice(size);
    const entries: Entries = Object.fromEntries(vectors.map((vector, i) => [`v${i}`, { vector }]));
    const ids = Object.keys(entries);

    const buildStart = performance.now();
    const index = HnswIndex.build(entries);
    const buildMs = (performance.now() - buildStart).toFixed(0);
    console.error(`timing ${corpus} n=${size} seed=${seed} build-ms=${buildMs}`);
    const counter = countDistances(index);
    const exact = queries.map((query) => rescore(entries, ids, query));

    for (const tally of tallies) {
      let found = 0;
      counter.count = 0;
      queries.forEach((query, i) => {
        const candidates = index.search(query, Math.min(size, tally.ef), tally.ef);
        candidates.sort((a, b) => a.order - b.order);
        const returned = new Set(rescore(entries, candidates.map((hit) => hit.id), query));
        const matched = exact[i]!.filter((id) => returned.has(id)).length;
        found += matched;
        if (matched === FETCHED) tally.complete++;
        tally.kept += exact[i]!.slice(0, KEPT).filter((id) => returned.has(id)).length;
      });
      tally.found.push(found);
      tally.distances += counter.count;
    }
  }

  const queryCount = QUERIES * SEEDS.length;
  for (const { ef, found, complete, kept, distances } of tallies) {
    const total = found.reduce((sum, value) => sum + value, 0);
    console.log(
      `recall ${corpus} n=${size} ef=${ef} found=${total}/${queryCount * FETCHED} ` +
        `by-seed=${found.join(",")} complete-queries=${complete}/${queryCount} ` +
        `top-${KEPT}=${kept}/${queryCount * KEPT} distances-per-query=${Math.round(distances / queryCount)}` +
        (ef === DEFAULT_EF ? " default" : ""),
    );
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { dim: { type: "string" } },
});
const [source, ...sizeArgs] = positionals;
const sizes = sizeArgs.map(Number);
if (source === undefined || sizes.length === 0 || sizes.some((n) => !Number.isInteger(n) || n < FETCHED)) {
  usage(`index sizes must be integers >= ${FETCHED}`);
}
const dim = Number(values.dim);
if (source !== "uniform" && (!Number.isInteger(dim) || dim < 1)) {
  usage("a vector file needs --dim, a positive integer");
}
const corpus = path.basename(source, ".i8");
const sampler = source === "uniform" ? uniform : fromFile(source, dim);
for (const size of sizes) measure(corpus, sampler, size);
