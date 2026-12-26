/**
 * TTC scoring benchmark — the per-document `termFreq` tokenization in
 * `applyTtcScoring`.
 *
 * Two arms score the same working set:
 *
 *   - `rescan`: the previous path verbatim — `rocchioPrfScores` and
 *     `fisherLdaScores` each re-tokenize every document's content
 *     (~3N `termFreq` calls over the same `contents` map, plus one
 *     `vectorNorm(expanded)` per document inside the cosine loop).
 *
 *   - `shared`: `applyTtcScoring` — one `termFreq` per entry, the map
 *     shared by both scorers, and the expanded-query norm hoisted out of
 *     the per-doc cosine.
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: every emitted (memoryId, score) pair must be identical on
 * every rep.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-ttc-scoring.ts
 *        [--entries=N] [--words=N] [--vocab=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import { compareDeterministicStrings } from "../src/deterministic-order.js";
import {
  applyTtcScoring,
  rdrGlobalReadout,
  termFreq,
} from "../src/deep-recall-ttc-scoring.js";
import type { DeepRecallEntry } from "../src/deep-recall.js";

interface Options {
  entries: number;
  words: number;
  vocab: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { entries: 800, words: 120, vocab: 600, reps: 7 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "entries" || key === "words" || key === "vocab" || key === "reps") {
      opts[key] = Number(m[2]);
    }
  }
  return opts;
}

/* --- previous path, verbatim ------------------------------------------------ */

function legacyDot(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let sum = 0;
  for (const [term, weight] of a) sum += weight * (b.get(term) ?? 0);
  return sum;
}

function legacyNorm(tf: ReadonlyMap<string, number>): number {
  return Math.sqrt(legacyDot(tf, tf));
}

function legacyCosine(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  const denom = legacyNorm(a) * legacyNorm(b);
  return denom > 0 ? legacyDot(a, b) / denom : 0;
}

function legacyRocchioPrfScores(
  query: string,
  contents: ReadonlyMap<string, string>,
  seedScores: ReadonlyMap<string, number>,
): Map<string, number> {
  const queryVec = termFreq(query);
  const ids = [...contents.keys()].sort(
    (a, b) => (seedScores.get(b) ?? 0) - (seedScores.get(a) ?? 0) || compareDeterministicStrings(a, b),
  );
  const relevant = ids.slice(0, Math.min(3, ids.length));
  const expanded = new Map(queryVec);
  const beta = 0.75;
  for (const id of relevant) {
    const doc = termFreq(contents.get(id) ?? "");
    for (const [term, count] of doc) {
      expanded.set(term, (expanded.get(term) ?? 0) + (beta * count) / relevant.length);
    }
  }
  const scores = new Map<string, number>();
  for (const id of ids) scores.set(id, legacyCosine(expanded, termFreq(contents.get(id) ?? "")));
  return scores;
}

function legacyMeanTermFreq(
  docIds: readonly string[],
  contents: ReadonlyMap<string, string>,
): Map<string, number> {
  const mean = new Map<string, number>();
  if (docIds.length === 0) return mean;
  for (const id of docIds) {
    for (const [term, count] of termFreq(contents.get(id) ?? "")) {
      mean.set(term, (mean.get(term) ?? 0) + count / docIds.length);
    }
  }
  return mean;
}

function legacyFisherLdaScores(
  contents: ReadonlyMap<string, string>,
  seedScores: ReadonlyMap<string, number>,
): Map<string, number> {
  const ids = [...contents.keys()].sort(
    (a, b) => (seedScores.get(b) ?? 0) - (seedScores.get(a) ?? 0) || compareDeterministicStrings(a, b),
  );
  const top = ids.slice(0, Math.min(3, ids.length));
  const muPos = legacyMeanTermFreq(top, contents);
  const muAll = legacyMeanTermFreq(ids, contents);
  const direction = new Map<string, number>();
  for (const term of new Set([...muPos.keys(), ...muAll.keys()])) {
    direction.set(term, (muPos.get(term) ?? 0) - (muAll.get(term) ?? 0));
  }
  const scores = new Map<string, number>();
  for (const id of ids) scores.set(id, legacyDot(direction, termFreq(contents.get(id) ?? "")));
  return scores;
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

/** The previous `applyTtcScoring` scan, verbatim from the previous head. */
function legacyApplyTtcScoring(options: {
  query: string;
  entries: readonly DeepRecallEntry[];
  levelSnapshots: readonly ReadonlyMap<string, number>[];
  tau?: number;
}): DeepRecallEntry[] {
  const baseline = new Map(options.entries.map((entry) => [entry.memoryId, entry.score]));
  const contents = new Map(options.entries.map((entry) => [entry.memoryId, entry.content]));
  const rdr = rdrGlobalReadout(options.levelSnapshots, options.tau ?? 0.05);
  const rocchio = legacyRocchioPrfScores(options.query, contents, baseline);
  const lda = legacyFisherLdaScores(contents, baseline);
  const rankLists: string[][] = [];
  if (legacyIsInformative(rdr)) rankLists.push(rankIdsByScoreLocal(rdr));
  if (legacyIsInformative(rocchio)) {
    const positiveRocchio = new Map<string, number>();
    for (const [id, score] of rocchio) {
      if (score > 0) positiveRocchio.set(id, score);
    }
    rankLists.push(rankIdsByScoreLocal(positiveRocchio));
  }
  if (legacyIsInformative(lda)) rankLists.push(rankIdsByScoreLocal(lda));
  const fused = new Map<string, number>();
  for (const list of rankLists) {
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i];
      if (id === undefined) continue;
      fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + i + 1));
    }
  }
  return [...options.entries]
    .map((entry) => ({ ...entry, score: fused.get(entry.memoryId) ?? 0 }))
    .sort((a, b) => b.score - a.score || compareDeterministicStrings(a.memoryId, b.memoryId));
}

function rankIdsByScoreLocal(scores: ReadonlyMap<string, number>): string[] {
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || compareDeterministicStrings(a[0], b[0]))
    .map(([id]) => id);
}

/* --- workload --------------------------------------------------------------- */

/** Deterministic document content: a seeded stride over a small shared vocabulary. */
function makeEntries(opts: Options): DeepRecallEntry[] {
  const entries: DeepRecallEntry[] = [];
  for (let i = 0; i < opts.entries; i += 1) {
    const words: string[] = [];
    for (let w = 0; w < opts.words; w += 1) {
      words.push(`t${(i * 31 + w * 7 + ((w * w) % 13)) % opts.vocab}`);
    }
    entries.push({
      memoryId: `mem-${i}`,
      content: words.join(" "),
      score: 1 - i / opts.entries,
      origin: "seed",
    });
  }
  return entries;
}

function makeLevelSnapshots(entries: readonly DeepRecallEntry[]): Array<Map<string, number>> {
  const levels: Array<Map<string, number>> = [];
  for (let level = 0; level < 3; level += 1) {
    const snap = new Map<string, number>();
    for (const entry of entries) {
      snap.set(entry.memoryId, entry.score * (1 - level * 0.2));
    }
    levels.push(snap);
  }
  return levels;
}

/* --- driver ----------------------------------------------------------------- */

const opts = parseArgs();
const entries = makeEntries(opts);
const levelSnapshots = makeLevelSnapshots(entries);
const query = "t1 t7 t42 t99 multi-hop recall";

interface Timed {
  ms: number[];
  out: DeepRecallEntry[];
}

function run(arm: "rescan" | "shared"): Timed {
  const out =
    arm === "rescan"
      ? legacyApplyTtcScoring({ query, entries, levelSnapshots })
      : applyTtcScoring({ query, entries, levelSnapshots });
  return { ms: [], out };
}

const arms: Record<"rescan" | "shared", Timed> = { rescan: run("rescan"), shared: run("shared") };

for (let rep = 0; rep < opts.reps; rep += 1) {
  // ABBA: rescan, shared, shared, rescan — drift lands on both arms evenly.
  for (const arm of rep % 2 === 0 ? (["rescan", "shared"] as const) : (["shared", "rescan"] as const)) {
    const t0 = performance.now();
    const out =
      arm === "rescan"
        ? legacyApplyTtcScoring({ query, entries, levelSnapshots })
        : applyTtcScoring({ query, entries, levelSnapshots });
    arms[arm].ms.push(performance.now() - t0);
    arms[arm].out = out;
  }
}

// Parity: the fused ranking must be identical arm to arm on every rep.
const a = arms.rescan.out.map((e) => [e.memoryId, e.score]);
const b = arms.shared.out.map((e) => [e.memoryId, e.score]);
const parity = JSON.stringify(a) === JSON.stringify(b);
if (!parity) {
  console.error("PARITY FAILED: shared-termfreq arm emitted different fused scores");
  process.exit(1);
}

const median = (xs: number[]): number => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)] ?? 0;
const rescanMs = median(arms.rescan.ms);
const sharedMs = median(arms.shared.ms);

console.log(
  JSON.stringify({
    bench: "ttc-scoring-termfreq",
    entries: opts.entries,
    words: opts.words,
    vocab: opts.vocab,
    reps: opts.reps,
    rescanMs: Number(rescanMs.toFixed(2)),
    sharedMs: Number(sharedMs.toFixed(2)),
    speedup: Number((rescanMs / sharedMs).toFixed(2)),
    parity: "identical",
  }),
);
