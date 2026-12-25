import assert from "node:assert/strict";
import test from "node:test";

import { type ClaimDedupCandidate, deduplicateRecallCandidatesByClaim } from "./recall-claim-dedup.js";

/** Small deterministic generator, so a failure names a seed that reproduces it. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const WORDS = ["deploy", "gateway", "billing", "oslo", "lima", "export", "queue", "owner", "nightly", "rollback"];

/** Near-duplicate claims with out-of-order scores, superseded copies, corrections and very short texts. */
function pool(seed: number, size: number): ClaimDedupCandidate[] {
  const next = random(seed);
  return Array.from({ length: size }, (_, index): ClaimDedupCandidate => {
    const words = next() < 0.1 ? 1 : 4 + Math.floor(next() * 4);
    const snippet = Array.from({ length: words }, () => WORDS[Math.floor(next() * WORDS.length)]).join(" ");
    const superseded = next() < 0.2;
    return {
      docid: `m${index}`,
      path: next() < 0.1 ? `/store/corrections/m${index}.md` : `/store/facts/m${index}.md`,
      snippet,
      score: next() < 0.2 ? next() : 1 - index / size,
      effectiveScore: next() < 0.1 ? next() : undefined,
      status: superseded ? "superseded" : "active",
      supersededBy: superseded ? `m${Math.floor(next() * size)}` : undefined,
    };
  });
}

test("a limited pass returns exactly the first claims of the full pass", () => {
  let collapsed = 0;
  for (let seed = 1; seed <= 300; seed += 1) {
    const candidates = pool(seed, 60);
    for (const preserveTransitions of [false, true]) {
      const full = deduplicateRecallCandidatesByClaim(candidates, { preserveTransitions });
      collapsed += full.collapsedCount;
      for (const limit of [1, 3, 8, 40, 100]) {
        const limited = deduplicateRecallCandidatesByClaim(candidates, { preserveTransitions, limit });
        assert.deepEqual(
          limited.results.map((result) => result.docid),
          full.results.slice(0, limit).map((result) => result.docid),
          `seed ${seed}, limit ${limit}, preserveTransitions ${preserveTransitions}`,
        );
      }
    }
  }
  assert.ok(collapsed > 1000, "the pools must contain duplicates, or the test proves nothing");
});

test("a limit of zero returns no claims, whatever the pool size", () => {
  const candidates = pool(1, 5);
  for (const size of [0, 1, 5]) {
    assert.deepEqual(deduplicateRecallCandidatesByClaim(candidates.slice(0, size), { limit: 0 }).results, []);
  }
  assert.equal(deduplicateRecallCandidatesByClaim(candidates.slice(0, 1), { limit: 1 }).results.length, 1);
});

test("a limited pass does not read the text of candidates that cannot change the result", () => {
  let textsRead = 0;
  const candidates = Array.from({ length: 50_000 }, (_, index) => ({
    docid: `m${index}`,
    score: 1 - index / 50_000,
    get snippet() {
      textsRead += 1;
      return `service${index} belongs${index} team${index} region${index}`;
    },
  }));
  const { results } = deduplicateRecallCandidatesByClaim(candidates, { limit: 40 });
  assert.equal(results.length, 40);
  assert.ok(textsRead < 10_000, `read ${textsRead} texts for 40 claims`);
});
