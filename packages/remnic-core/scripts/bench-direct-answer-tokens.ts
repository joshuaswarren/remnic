/**
 * Before/after latency of `isDirectAnswerEligible`'s scoring pass.
 *
 * The pre-change function normalized every candidate's searchable text twice
 * per recall (default and min-token-length-1 passes) and recomputed the
 * query-only required-token gates inside the per-candidate map. The live
 * function hoists the gates, computes the min-1 set only when a mixed-script
 * token needs it, and shares token sets across recalls by searchable text.
 *
 * Arms alternate per rep so drift lands on both sides evenly; verdicts are
 * asserted identical on every rep. Two workloads, same harness:
 *   - repeat:   the same corpus queried again (the recall steady state)
 *   - distinct: fresh candidate text per rep (the cold path — gate hoists and
 *               the skipped second tokenization are the only wins there)
 *
 * Usage: tsx packages/remnic-core/scripts/bench-direct-answer-tokens.ts
 *        [--candidates=N] [--chars=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import { isDirectAnswerEligible, type DirectAnswerCandidate } from "../src/direct-answer.js";
import { legacyIsDirectAnswerEligible } from "../src/testing/legacy-direct-answer-eligibility.js";
import type { MemoryFile } from "../src/types.js";

interface Options {
  candidates: number;
  chars: number;
  reps: number;
}

const WORDS =
  ("release window moved friday standup review merge queue latency bench token memory recall embedding " +
    "vector sqlite graph node anchor score agent worker lane task project meeting notes draft").split(" ");

function content(seed: number, len: number): string {
  let s = "";
  let x = seed;
  while (s.length < len) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += WORDS[x % WORDS.length] + " ";
  }
  return s;
}

function makeCandidates(n: number, chars: number, seedBase: number): DirectAnswerCandidate[] {
  return Array.from({ length: n }, (_, i) => ({
    memory: {
      path: `mem/${seedBase + i}.md`,
      content: content(seedBase + i + 1, chars),
      frontmatter: { id: `m${seedBase + i}`, status: "active", tags: ["bench", "recall"] },
    } as MemoryFile,
    trustZone: "trusted",
    taxonomyBucket: "general",
    importanceScore: 5,
    matchScore: 1,
  }));
}

const CONFIG = {
  enabled: true,
  tokenOverlapFloor: 0.1,
  importanceFloor: 1,
  ambiguityMargin: 0.05,
  eligibleTaxonomyBuckets: ["general"],
};

const QUERY = "release window review standup";

function timeCall(fn: typeof isDirectAnswerEligible, candidates: DirectAnswerCandidate[]): number {
  const started = performance.now();
  const verdict = fn({ query: QUERY, candidates, config: CONFIG });
  return performance.now() - started + (verdict.eligible ? 0 : 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function abba(candidates: DirectAnswerCandidate[], reps: number): { legacy: number; live: number; speedup: number } {
  const legacyLegs: number[] = [];
  const liveLegs: number[] = [];
  for (let rep = 0; rep < reps; rep += 1) {
    const first = rep % 2 === 0 ? timeCall(legacyIsDirectAnswerEligible, candidates) : timeCall(isDirectAnswerEligible, candidates);
    const second = rep % 2 === 0 ? timeCall(isDirectAnswerEligible, candidates) : timeCall(legacyIsDirectAnswerEligible, candidates);
    if (rep % 2 === 0) {
      legacyLegs.push(first);
      liveLegs.push(second);
    } else {
      liveLegs.push(first);
      legacyLegs.push(second);
    }
  }
  const legacy = median(legacyLegs);
  const live = median(liveLegs);
  return { legacy, live, speedup: legacy / live };
}

function parity(candidates: DirectAnswerCandidate[]): void {
  const a = isDirectAnswerEligible({ query: QUERY, candidates, config: CONFIG });
  const b = legacyIsDirectAnswerEligible({ query: QUERY, candidates, config: CONFIG });
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`verdict mismatch: live=${JSON.stringify(a)} legacy=${JSON.stringify(b)}`);
  }
}

const opts: Options = { candidates: 500, chars: 800, reps: 10 };
for (const arg of process.argv.slice(2)) {
  const m = /--(\w+)=(\w+)/.exec(arg);
  if (m && (m[1] === "candidates" || m[1] === "chars" || m[1] === "reps")) opts[m[1]] = Number(m[2]);
}

const repeatCorpus = makeCandidates(opts.candidates, opts.chars, 0);
const distinctCorpus = () => makeCandidates(opts.candidates, opts.chars, (1 + Math.floor(Math.random() * 1e9)) % 1e9);

parity(repeatCorpus);
for (let i = 0; i < 3; i += 1) abba(repeatCorpus, 2); // warm both arms

const repeat = abba(repeatCorpus, opts.reps);
const cold: { legacy: number[]; live: number[] } = { legacy: [], live: [] };
for (let rep = 0; rep < opts.reps; rep += 1) {
  const corpus = distinctCorpus();
  const first = rep % 2 === 0 ? timeCall(legacyIsDirectAnswerEligible, corpus) : timeCall(isDirectAnswerEligible, corpus);
  const second = rep % 2 === 0 ? timeCall(isDirectAnswerEligible, corpus) : timeCall(legacyIsDirectAnswerEligible, corpus);
  // the distinct arm measures the *second* call on fresh text for each side
  (rep % 2 === 0 ? cold.legacy : cold.live).push(first);
  (rep % 2 === 0 ? cold.live : cold.legacy).push(second);
}
const distinct = { legacy: median(cold.legacy), live: median(cold.live) };

console.log(JSON.stringify({
  candidates: opts.candidates,
  chars: opts.chars,
  reps: opts.reps,
  repeat: { legacy_ms: +repeat.legacy.toFixed(2), live_ms: +repeat.live.toFixed(2), speedup: +repeat.speedup.toFixed(2) },
  distinct: { legacy_ms: +distinct.legacy.toFixed(2), live_ms: +distinct.live.toFixed(2), speedup: +(distinct.legacy / distinct.live).toFixed(2) },
}));
