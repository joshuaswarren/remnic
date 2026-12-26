// Run with: node --experimental-strip-types scripts/bench/lcm-fts-expansion.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  FTS_BM25_TWO_PASS_SEED_HITS,
  FTS_NON_WORD,
  extractRareNonQueryTermsFromHitBodies,
} from "../../packages/remnic-core/src/lcm/fts-bm25-two-pass.ts";

const query = new Set(["deploy"]);
const stopwords = new Set(["the", "for", "and", "with"]);

function fullSortReference(bodies) {
  const docFreq = new Map();
  for (const body of bodies) {
    const seenInDoc = new Set();
    const words = body.replace(FTS_NON_WORD, " ").split(/\s+/)
      .map((term) => term.toLowerCase()).filter((term) => term.length >= 3);
    for (const term of words) {
      if (query.has(term) || stopwords.has(term) || seenInDoc.has(term)) continue;
      seenInDoc.add(term);
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  return [...docFreq.entries()]
    .filter(([, count]) => count === 1)
    .map(([term]) => term)
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .slice(0, 8);
}

function seedBodies(linesPerBody) {
  return Array.from({ length: FTS_BM25_TWO_PASS_SEED_HITS }, (_, doc) =>
    Array.from({ length: linesPerBody }, (_, line) => {
      // Rotate the identifier order without repeating across documents. Mix
      // equal-length IDs with many repeated log terms and variable-length atoms.
      const id = (Math.imul(doc * linesPerBody + line, 0x9e3779b1) >>> 0).toString(36).padStart(7, "0");
      const phase = line % 11 === 0 ? "handover_snapshot" : "status";
      return `deploy worker/${phase}/id${id}.log: the service reports status for shard${line % 7}`;
    }).join("\n"),
  );
}

function timeBatch(run, iterations) {
  const start = performance.now();
  let count = 0;
  for (let i = 0; i < iterations; i++) count += run().length;
  const elapsed = performance.now() - start;
  assert.equal(count, 8 * iterations);
  return elapsed / iterations;
}

for (const [fixture, linesPerBody, iterations] of [["short", 6, 400], ["tool-output", 1_600, 18]]) {
  const bodies = seedBodies(linesPerBody);
  const reference = () => fullSortReference(bodies);
  const bounded = () => extractRareNonQueryTermsFromHitBodies(bodies, query, stopwords);
  assert.deepEqual(bounded(), reference());
  timeBatch(reference, iterations);
  timeBatch(bounded, iterations);

  const samples = Array.from({ length: 9 }, (_, i) => i % 2 === 0
    ? [timeBatch(reference, iterations), timeBatch(bounded, iterations)]
    : [timeBatch(bounded, iterations), timeBatch(reference, iterations)].reverse());
  const [fullSortMs, boundedMs] = [0, 1].map((column) =>
    samples.map((sample) => sample[column]).sort((a, b) => a - b)[4]);
  console.log(`| ${fixture} | ${bodies.join("").length} | ${fullSortMs.toFixed(4)} | ${boundedMs.toFixed(4)} | ${(fullSortMs / boundedMs).toFixed(2)}x |`);
}
