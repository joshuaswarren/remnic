/**
 * Fixed-budget ablation of Remnic's HNSW candidate search on real embeddings.
 *
 * Production values are the defaults. Each flag lists the values to compare, and
 * only one departs from production at a time:
 *
 *   --corpus=<file.parquet>        embeddings to index (required)
 *   --label=<name>                 name printed in the receipts (default: 0)
 *   --size=20000                   vectors indexed: the first rows of the file
 *   --ef=160,20,40,80,320          search widths, at any cost
 *   --m=16,8,32                    graph degrees, at the fixed budget
 *   --ef-construction=200,100,400  build widths, at the fixed budget
 *   --rescore=on,off               whether production's exact rescoring runs
 *   --budget=<distances>           fixed budget; default is what production spends
 *
 * A budget is a number of distance calculations over all queries: every vector
 * the graph search compares, plus every candidate rescored. A variant gets an `ef`
 * at the edge of the budget: it fits, and `ef + 1` does not. Counts go to stdout
 * and repeat; CPU times go to stderr.
 */
import { parseArgs } from "node:util";
import { asyncBufferFromFile, parquetReadObjects } from "hyparquet";
import { prepareEmbeddingCosine } from "../../../packages/remnic-core/src/embedding-cosine.js";
import { HnswIndex } from "../../../packages/remnic-core/src/hnsw-index.js";
import { expandTildePath } from "../../../packages/remnic-core/src/utils/path.js";

/** What recall fetches by default: 8 results plus 12 spare (computedFetchLimit). */
const LIMIT = 20;
const QUERIES = 200;
const ROWS = 25_000;
const COLUMN = "text-embedding-3-small-1536-embedding";
const DIM = 1536;
/** EmbeddingFallback.searchAnnIndex and the HnswIndex defaults. */
const PRODUCTION = { m: 16, efConstruction: 200, ef: Math.max(64, LIMIT * 8) };

const { values: flags } = parseArgs({
  options: {
    corpus: { type: "string" },
    label: { type: "string", default: "0" },
    size: { type: "string", default: "20000" },
    ef: { type: "string", default: String(PRODUCTION.ef) },
    m: { type: "string", default: String(PRODUCTION.m) },
    "ef-construction": { type: "string", default: String(PRODUCTION.efConstruction) },
    rescore: { type: "string", default: "on" },
    budget: { type: "string" },
  },
});

function usage(message: string): never {
  console.error(`ablate.mts: ${message}`);
  process.exit(2);
}

function integers(name: string, text: string, min: number): number[] {
  const list = text.split(",").map(Number);
  if (list.some((n) => !Number.isInteger(n) || n < min)) usage(`--${name} needs integers >= ${min}`);
  return list;
}

const corpus = expandTildePath(flags.corpus ?? usage("--corpus is required"));
const size = integers("size", flags.size, LIMIT)[0] ?? usage("--size is empty");
if (size > ROWS - QUERIES) usage(`--size must leave ${QUERIES} of ${ROWS} rows for queries`);
const widths = integers("ef", flags.ef, LIMIT);
const degrees = integers("m", flags.m, 2);
const buildWidths = integers("ef-construction", flags["ef-construction"], 1);
const rescoreModes = flags.rescore.split(",");
if (rescoreModes.some((mode) => mode !== "on" && mode !== "off")) usage("--rescore takes on, off or on,off");
const fixedBudget = flags.budget === undefined ? undefined : integers("budget", flags.budget, 1)[0];

function cpuMs(since: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
}

async function readVectors(rowStart: number, rowEnd: number): Promise<number[][]> {
  const file = await asyncBufferFromFile(corpus);
  const rows = await parquetReadObjects({ file, columns: [COLUMN], rowStart, rowEnd });
  const vectors = rows.map((row) => {
    const cell: unknown = row[COLUMN];
    if (!Array.isArray(cell)) throw new Error(`${COLUMN} is not a list column`);
    return cell.map(Number);
  });
  if (vectors.length !== rowEnd - rowStart || vectors.some((v) => v.length !== DIM)) {
    throw new Error(`expected ${rowEnd - rowStart} rows of ${DIM} dimensions in rows ${rowStart}-${rowEnd}`);
  }
  return vectors;
}

const entries: Record<string, { vector: number[] }> = {};
(await readVectors(0, size)).forEach((vector, i) => {
  entries[`v${i}`] = { vector };
});
// The last rows are never indexed, at any --size, so no query finds itself.
const queries = await readVectors(ROWS - QUERIES, ROWS);
const ids = Object.keys(entries);
const norms: Parameters<typeof prepareEmbeddingCosine>[1] = new WeakMap();

function rescore(candidates: readonly string[], query: number[]): string[] {
  const score = prepareEmbeddingCosine(query, norms);
  return candidates
    .map((id) => ({ id, score: score(entries[id]!.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, LIMIT)
    .map((hit) => hit.id);
}

for (const query of queries.slice(0, 5)) rescore(ids, query); // warm up
const exactStart = process.cpuUsage();
const exact = queries.map((query) => rescore(ids, query));
console.error(
  `timing corpus=${flags.label} n=${size} exact-scan cpu-ms-per-query=${(cpuMs(exactStart) / QUERIES).toFixed(2)}`,
);

let vectorReads = 0;

/** search() reads a node's vector once per distance, so counting reads counts distances. */
function countDistances(index: HnswIndex): void {
  // `nodes` is private; bracket access reaches it and keeps its type.
  const nodes = index["nodes"];
  if (nodes.length !== size) throw new Error("HnswIndex no longer keeps its vectors in `nodes`");
  for (const node of nodes) {
    const { vector } = node;
    Object.defineProperty(node, "vector", {
      get() {
        vectorReads++;
        return vector;
      },
    });
  }
}

interface Outcome {
  found: number;
  complete: number;
  distances: number;
  kept: string[][];
}

function searchAll(index: HnswIndex, ef: number, rescored = true): Outcome {
  vectorReads = 0;
  let distances = 0;
  const kept = queries.map((query) => {
    const candidates = index.search(query, Math.min(size, ef), ef);
    if (!rescored) return candidates.slice(0, LIMIT).map((hit) => hit.id);
    distances += candidates.length;
    candidates.sort((a, b) => a.order - b.order);
    return rescore(
      candidates.map((hit) => hit.id),
      query,
    );
  });
  if (vectorReads === 0) throw new Error("no distances counted; does search() still read node.vector?");
  const matches = kept.map((list, i) => list.filter((id) => exact[i]!.includes(id)).length);
  return {
    found: matches.reduce((sum, n) => sum + n, 0),
    complete: matches.filter((n) => n === LIMIT).length,
    distances: distances + vectorReads,
    kept,
  };
}

/**
 * Bisects for an ef that fits the budget when ef + 1 does not. Cost can dip as ef
 * grows when distances tie, so a wider ef may occasionally fit too.
 */
function fitWidth(index: HnswIndex, budget: number): number {
  if (searchAll(index, LIMIT).distances > budget) throw new Error(`ef=${LIMIT} already exceeds ${budget}`);
  let fits = LIMIT;
  let exceeds = size + 1;
  while (exceeds - fits > 1) {
    const middle = Math.floor((fits + exceeds) / 2);
    if (searchAll(index, middle).distances <= budget) fits = middle;
    else exceeds = middle;
  }
  return fits;
}

function build(m: number, efConstruction: number): HnswIndex {
  const start = process.cpuUsage();
  const index = HnswIndex.build(entries, { m, efConstruction });
  console.error(
    `timing corpus=${flags.label} n=${size} m=${m} ef-construction=${efConstruction} build-cpu-s=${(cpuMs(start) / 1000).toFixed(1)}`,
  );
  return index;
}

const where = `corpus=${flags.label} n=${size}`;
const counts = ({ found, complete, distances }: Outcome) =>
  `found=${found}/${QUERIES * LIMIT} complete-queries=${complete}/${QUERIES} distances=${distances}`;

const production = build(PRODUCTION.m, PRODUCTION.efConstruction);
const annStart = process.cpuUsage();
for (const query of queries) production.search(query, PRODUCTION.ef, PRODUCTION.ef);
console.error(`timing ${where} hnsw ef=${PRODUCTION.ef} cpu-ms-per-query=${(cpuMs(annStart) / QUERIES).toFixed(2)}`);
countDistances(production);

const baseline = searchAll(production, PRODUCTION.ef);
for (const ef of widths) {
  console.log(`width ${where} ef=${ef} ${counts(ef === PRODUCTION.ef ? baseline : searchAll(production, ef))}`);
}
console.log(`exact ${where} distances=${size * QUERIES}`);

if (rescoreModes.includes("off")) {
  const off = searchAll(production, PRODUCTION.ef, false);
  const same = off.kept.filter((list, i) => list.join() === baseline.kept[i]!.join()).length;
  console.log(`rescore-off ${where} ef=${PRODUCTION.ef} ${counts(off)} same-order=${same}/${QUERIES}`);
}

const budget = fixedBudget ?? baseline.distances;
const variants = [
  ...degrees.map((m) => ({ m, efConstruction: PRODUCTION.efConstruction })),
  ...buildWidths
    .filter((efConstruction) => efConstruction !== PRODUCTION.efConstruction)
    .map((efConstruction) => ({ m: PRODUCTION.m, efConstruction })),
];
const isProduction = (variant: { m: number; efConstruction: number }) =>
  variant.m === PRODUCTION.m && variant.efConstruction === PRODUCTION.efConstruction;
if (fixedBudget !== undefined || !variants.every(isProduction)) {
  for (const variant of variants) {
    const { m, efConstruction } = variant;
    const index = isProduction(variant) ? production : build(m, efConstruction);
    if (index !== production) countDistances(index);
    const ef = fitWidth(index, budget);
    console.log(
      `fixed-budget ${where} m=${m} ef-construction=${efConstruction} budget=${budget} fitted-ef=${ef} ${counts(searchAll(index, ef))}`,
    );
  }
}
