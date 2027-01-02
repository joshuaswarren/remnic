/**
 * Counts tokenization and map-lookup work in TTC deep-recall scoring on either
 * side of #4205 (pinned commit fcaf6a1d58277e8b347e16acc79ec630093bd723) and
 * prints a canonical measured receipt (schema v1, validate-receipt.mjs).
 *
 * The workload generator mirrors packages/remnic-core/scripts/bench-ttc-scoring.ts
 * across three working-set sizes (200, 800, 1600) and two vocabulary sizes
 * (400 from #4205, plus 2000 for a more diverse corpus). Nothing here is timed.
 *
 * Usage: node --import tsx docs/teardowns/ttc-scoring-termfreq/bench.mts
 */
import assert from "node:assert/strict";
import process from "node:process";
import type { DeepRecallEntry } from "../../../packages/remnic-core/src/deep-recall.js";
import {
  applyTtcScoring,
  DEFAULT_TTC_TAU,
  fisherLdaScores,
  rdrGlobalReadout,
  reciprocalRankFusion,
  rankIdsByScore,
  rocchioPrfScores,
  termFreq,
} from "../../../packages/remnic-core/src/deep-recall-ttc-scoring.js";
import { compareDeterministicStrings } from "../../../packages/remnic-core/src/deterministic-order.js";
import {
  expectedRows,
  PINNED_COMMIT,
  RECEIPT_SCHEMA_VERSION,
  receiptProblems,
  REQUIRED_DEPENDENCIES,
  REQUIRED_FIXED_INPUTS,
  REQUIRED_PAPER_DOIS,
  TEARDOWN_SLUG,
  verdictFor,
} from "./validate-receipt.mjs";

/* --- deterministic workload (matches packages/remnic-core/scripts/bench-ttc-scoring.ts) --- */

function makeEntries(count: number, vocab: number): DeepRecallEntry[] {
  const wordsPerEntry = REQUIRED_FIXED_INPUTS.wordsPerEntry;
  const entries: DeepRecallEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const words: string[] = [];
    for (let w = 0; w < wordsPerEntry; w += 1) {
      words.push(`t${(i * 31 + w * 7 + ((w * w) % 13)) % vocab}`);
    }
    entries.push({
      memoryId: `mem-${i}`,
      content: words.join(" "),
      score: 1 - i / count,
      origin: "seed",
    });
  }
  return entries;
}

function makeLevelSnapshots(entries: readonly DeepRecallEntry[]): Array<Map<string, number>> {
  const levels: Array<Map<string, number>> = [];
  for (let level = 0; level < REQUIRED_FIXED_INPUTS.levels; level += 1) {
    const snap = new Map<string, number>();
    for (const entry of entries) {
      snap.set(entry.memoryId, entry.score * (1 - level * 0.2));
    }
    levels.push(snap);
  }
  return levels;
}

/* --- pre-#4205 baseline (verbatim from fcaf6a1d5~1 / bench-ttc-scoring.ts) --- */

interface LegacyCounters {
  termFreqCalls: number;
  expandedNormOps: number;
}

function legacyDot(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let sum = 0;
  for (const [term, weight] of a) sum += weight * (b.get(term) ?? 0);
  return sum;
}

function legacyVectorNorm(tf: ReadonlyMap<string, number>): number {
  return Math.sqrt(legacyDot(tf, tf));
}

function legacyIsInformative(scores: ReadonlyMap<string, number>): boolean {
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

function runLegacyTtcScoring(
  query: string,
  entries: readonly DeepRecallEntry[],
  levelSnapshots: readonly ReadonlyMap<string, number>[],
) {
  const counters: LegacyCounters = { termFreqCalls: 0, expandedNormOps: 0 };
  const countedTf = (text: string): Map<string, number> => {
    counters.termFreqCalls += 1;
    return termFreq(text);
  };

  const baseline = new Map(entries.map((entry) => [entry.memoryId, entry.score]));
  const contents = new Map(entries.map((entry) => [entry.memoryId, entry.content]));
  const rdr = rdrGlobalReadout(levelSnapshots, REQUIRED_FIXED_INPUTS.tau);

  // Pre-#4205 Rocchio: re-tokenizes top-3 + all N docs and computes vectorNorm(expanded) per doc.
  const queryVec = countedTf(query);
  const ids = [...contents.keys()].sort(
    (a, b) => (baseline.get(b) ?? 0) - (baseline.get(a) ?? 0) || compareDeterministicStrings(a, b),
  );
  const topK = Math.min(REQUIRED_FIXED_INPUTS.topRelevant, ids.length);
  const relevant = ids.slice(0, topK);
  const expanded = new Map(queryVec);
  const beta = 0.75;
  for (const id of relevant) {
    for (const [term, count] of countedTf(contents.get(id) ?? "")) {
      expanded.set(term, (expanded.get(term) ?? 0) + (beta * count) / relevant.length);
    }
  }
  const rocchio = new Map<string, number>();
  for (const id of ids) {
    const doc = countedTf(contents.get(id) ?? "");
    counters.expandedNormOps += expanded.size;
    const denom = legacyVectorNorm(expanded) * legacyVectorNorm(doc);
    rocchio.set(id, denom > 0 ? legacyDot(expanded, doc) / denom : 0);
  }

  // Pre-#4205 Fisher LDA: re-tokenizes top-3, all N for muAll, and all N again for dot(direction, doc).
  const meanTf = (docIds: readonly string[]): Map<string, number> => {
    const mean = new Map<string, number>();
    if (docIds.length === 0) return mean;
    for (const id of docIds) {
      for (const [term, count] of countedTf(contents.get(id) ?? "")) {
        mean.set(term, (mean.get(term) ?? 0) + count / docIds.length);
      }
    }
    return mean;
  };
  const muPos = meanTf(relevant);
  const muAll = meanTf(ids);
  const direction = new Map<string, number>();
  for (const term of new Set([...muPos.keys(), ...muAll.keys()])) {
    direction.set(term, (muPos.get(term) ?? 0) - (muAll.get(term) ?? 0));
  }
  const lda = new Map<string, number>();
  for (const id of ids) lda.set(id, legacyDot(direction, countedTf(contents.get(id) ?? "")));

  const rankLists: string[][] = [];
  if (legacyIsInformative(rdr)) rankLists.push(rankIdsByScore(rdr));
  if (legacyIsInformative(rocchio)) {
    const positiveRocchio = new Map<string, number>();
    for (const [id, score] of rocchio) {
      if (score > 0) positiveRocchio.set(id, score);
    }
    rankLists.push(rankIdsByScore(positiveRocchio));
  }
  if (legacyIsInformative(lda)) rankLists.push(rankIdsByScore(lda));
  const fused = reciprocalRankFusion(rankLists);
  const ranked = [...entries]
    .map((entry) => ({ ...entry, score: fused.get(entry.memoryId) ?? 0 }))
    .sort((a, b) => b.score - a.score || compareDeterministicStrings(a.memoryId, b.memoryId));

  return { ranked, counters, expandedTerms: expanded.size };
}

/* --- counting ReadonlyMap facade for unmodified production scorers --- */

function countedReadonlyMap<K, V>(
  inner: ReadonlyMap<K, V>,
  onGet: () => void,
): ReadonlyMap<K, V> {
  return {
    get size() {
      return inner.size;
    },
    forEach(cb, thisArg) {
      inner.forEach(cb, thisArg);
    },
    get(key: K) {
      onGet();
      return inner.get(key);
    },
    has(key: K) {
      return inner.has(key);
    },
    entries() {
      return inner.entries();
    },
    keys() {
      return inner.keys();
    },
    values() {
      return inner.values();
    },
    [Symbol.iterator]() {
      return inner[Symbol.iterator]();
    },
  };
}

function measure(entryCount: number, vocab: number) {
  assert.equal(DEFAULT_TTC_TAU, REQUIRED_FIXED_INPUTS.tau, "DEFAULT_TTC_TAU drifted from pin");

  const entries = makeEntries(entryCount, vocab);
  const levelSnapshots = makeLevelSnapshots(entries);
  const query = REQUIRED_FIXED_INPUTS.query;

  // 1. Pre-#4205 baseline and unmodified production applyTtcScoring parity.
  const legacy = runLegacyTtcScoring(query, entries, levelSnapshots);
  const production = applyTtcScoring({ query, entries, levelSnapshots });
  const identicalRanking =
    JSON.stringify(legacy.ranked.map((e) => [e.memoryId, e.score])) ===
    JSON.stringify(production.map((e) => [e.memoryId, e.score]));

  // 2. Measure live production rocchioPrfScores & fisherLdaScores map lookups
  //    through ReadonlyMap wrappers, mirroring applyTtcScoring's shared docTermFreqs.
  const baseline = new Map(entries.map((entry) => [entry.memoryId, entry.score]));
  const rawContents = new Map(entries.map((entry) => [entry.memoryId, entry.content]));

  let fallbackContentGets = 0;
  const guardedContents = countedReadonlyMap(rawContents, () => {
    fallbackContentGets += 1;
  });

  const sharedRaw = new Map<string, Map<string, number>>();
  const uniqueTerms = new Set<string>();
  let sharedTermFreqCalls = 0;
  for (const [memoryId, content] of rawContents) {
    sharedTermFreqCalls += 1;
    const tf = termFreq(content);
    sharedRaw.set(memoryId, tf);
    for (const term of tf.keys()) uniqueTerms.add(term);
  }
  // rocchioPrfScores also calls termFreq(query) once.
  sharedTermFreqCalls += 1;

  let rocchioDocGetLookups = 0;
  const rocchioDocTfs = new Map<string, ReadonlyMap<string, number>>();
  for (const [id, tf] of sharedRaw) {
    rocchioDocTfs.set(id, countedReadonlyMap(tf, () => {
      rocchioDocGetLookups += 1;
    }));
  }
  rocchioPrfScores(query, guardedContents, baseline, rocchioDocTfs);

  let ldaDirectionGetLookups = 0;
  const ldaDocTfs = new Map<string, ReadonlyMap<string, number>>();
  for (const [id, tf] of sharedRaw) {
    ldaDocTfs.set(id, countedReadonlyMap(tf, () => {
      ldaDirectionGetLookups += 1;
    }));
  }
  fisherLdaScores(guardedContents, baseline, ldaDocTfs);

  assert.equal(
    fallbackContentGets,
    0,
    "production scorers unexpectedly fell back to contents.get() when docTermFreqs was provided",
  );

  return {
    entries: entryCount,
    vocab,
    directionTerms: uniqueTerms.size,
    baselineTermFreqCalls: legacy.counters.termFreqCalls,
    sharedTermFreqCalls,
    baselineExpandedNormOps: legacy.counters.expandedNormOps,
    sharedExpandedNormOps: legacy.expandedTerms,
    rocchioDocGetLookups,
    ldaDirectionGetLookups,
    identicalRanking,
  };
}

const rows = expectedRows().map(({ entries, vocab }) => measure(entries, vocab));
const receipt = {
  schemaVersion: RECEIPT_SCHEMA_VERSION,
  teardown: TEARDOWN_SLUG,
  status: "measured",
  pinnedCommit: PINNED_COMMIT,
  paperDois: [...REQUIRED_PAPER_DOIS],
  verdict: verdictFor(rows),
  dependencies: { ...REQUIRED_DEPENDENCIES },
  fixedInputs: {
    ...REQUIRED_FIXED_INPUTS,
    entryCounts: [...REQUIRED_FIXED_INPUTS.entryCounts],
    vocabs: [...REQUIRED_FIXED_INPUTS.vocabs],
  },
  rows,
};

const output = `${JSON.stringify(receipt, null, 2)}\n`;
const problems = receiptProblems(output);
if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`FAIL bench output: ${problem}\n`);
  process.exit(1);
}
process.stdout.write(output);
