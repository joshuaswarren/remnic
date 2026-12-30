/**
 * Counts how much of the exact top 10 survives Remnic's HNSW candidate search.
 * Run it through run.sh. stdout repeats exactly; timings go to stderr.
 *
 * Mirrors EmbeddingFallback.searchAnnIndex: take `ef` candidates from the graph,
 * restore index order, rescore with the production cosine, keep the top `LIMIT`.
 */
import { prepareEmbeddingCosine } from "../../../packages/remnic-core/src/embedding-cosine.js";
import { HnswIndex } from "../../../packages/remnic-core/src/hnsw-index.js";

const LIMIT = 10;
const DIM = 64;
const QUERIES = 50;
const CLUSTERS = 32;
const CLUSTER_NOISE = 0.5;
/** Production asks for max(64, limit * 8); the other widths are the ablation. */
const PRODUCTION_EF = Math.max(64, LIMIT * 8);
const EF_VALUES = [10, 20, 40, PRODUCTION_EF, 160];

const sizes = process.argv.slice(2).map(Number);
if (sizes.length === 0 || sizes.some((n) => !Number.isInteger(n) || n < LIMIT)) {
  console.error(`usage: bench.mts <vectors>... (integers >= ${LIMIT})`);
  process.exit(2);
}

type Entries = Record<string, { vector: number[] }>;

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

function randomVector(rng: () => number): number[] {
  return Array.from({ length: DIM }, () => rng() * 2 - 1);
}

/** Returns a sampler. Vectors and queries come from the same distribution. */
function makeSampler(corpus: string, rng: () => number): () => number[] {
  if (corpus === "uniform") return () => randomVector(rng);
  const centers = Array.from({ length: CLUSTERS }, () => randomVector(rng));
  return () => {
    const center = centers[Math.floor(rng() * CLUSTERS)]!;
    return center.map((value) => value + CLUSTER_NOISE * (rng() * 2 - 1));
  };
}

const norms: Parameters<typeof prepareEmbeddingCosine>[1] = new WeakMap();

function rescore(entries: Entries, ids: readonly string[], query: number[]): string[] {
  const score = prepareEmbeddingCosine(query, norms);
  return ids
    .map((id) => ({ id, score: score(entries[id]!.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, LIMIT)
    .map((hit) => hit.id);
}

for (const corpus of ["uniform", "clustered"]) {
  for (const size of sizes) {
    const sample = makeSampler(corpus, mulberry32(size));
    const entries: Entries = {};
    for (let i = 0; i < size; i++) entries[`v${i}`] = { vector: sample() };
    const queries = Array.from({ length: QUERIES }, sample);
    const ids = Object.keys(entries);

    const buildStart = performance.now();
    const index = HnswIndex.build(entries);
    console.error(`timing ${corpus} n=${size} build-ms=${(performance.now() - buildStart).toFixed(1)}`);

    const exact = queries.map((query) => new Set(rescore(entries, ids, query)));
    for (const ef of EF_VALUES) {
      let found = 0;
      let complete = 0;
      queries.forEach((query, i) => {
        const candidates = index.search(query, Math.min(size, ef), ef);
        candidates.sort((a, b) => a.order - b.order);
        const kept = rescore(entries, candidates.map((hit) => hit.id), query);
        const matched = kept.filter((id) => exact[i]!.has(id)).length;
        found += matched;
        if (matched === LIMIT) complete++;
      });
      const label = ef === PRODUCTION_EF ? " production" : "";
      console.log(
        `recall ${corpus} n=${size} ef=${ef} found=${found}/${QUERIES * LIMIT} ` +
          `complete-queries=${complete}/${QUERIES}${label}`,
      );
    }
  }
}
