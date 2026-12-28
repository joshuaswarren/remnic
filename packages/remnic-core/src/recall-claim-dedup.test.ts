import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalClaimKey,
  canonicalClaimTokens,
  type ClaimDedupCandidate,
  computeClaimSimilarity,
  deduplicateRecallCandidatesByClaim,
} from "./recall-claim-dedup.js";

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

// ---------------------------------------------------------------------------
// Inverted-index parity: the indexed group scan must pick the same first
// matching group the unindexed pass picked.
// ---------------------------------------------------------------------------

/** The pre-index group scan, verbatim: every candidate tested against every group in order. */
function referenceDedup<T extends ClaimDedupCandidate>(
  candidates: readonly T[],
  options: { preserveTransitions?: boolean; limit?: number; similarityThreshold?: number } = {},
) {
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  if (limit <= 0) {
    const results: T[] = [];
    return { results, collapsedCount: 0, groupSizes: new Map<string, number>() };
  }
  if (!Array.isArray(candidates) || candidates.length <= 1) {
    const groupSizes = new Map<string, number>();
    if (candidates.length === 1) {
      const [only] = candidates;
      groupSizes.set((only?.id ?? only?.docid ?? only?.path ?? "") || "0", 1);
    }
    return { results: [...candidates], collapsedCount: 0, groupSizes };
  }
  const threshold =
    options.similarityThreshold !== undefined && Number.isFinite(options.similarityThreshold)
      ? Math.max(0.5, Math.min(1, options.similarityThreshold))
      : 0.72;
  const preserveTransitions = options.preserveTransitions === true;
  const idOf = (c: T): string => c.id ?? c.docid ?? c.path ?? "";
  const isAudit = (c: T): boolean => {
    const p = (c.path ?? "").toLowerCase();
    if (p.includes("/corrections/") || p.includes("/correction-")) return true;
    const id = (c.id ?? c.docid ?? "").toLowerCase();
    if (id.startsWith("correction-")) return true;
    return /^correction plan /i.test((c.snippet ?? "").trim());
  };
  const isSup = (c: T): boolean => c.status === "superseded" || c.stateLabel === "historical" || Boolean(c.supersededBy);
  const rank = (c: T): number => {
    const es = c.effectiveScore;
    if (es !== undefined && Number.isFinite(es)) return es;
    return Number.isFinite(c.score) ? c.score : 0;
  };
  const shouldReplace = (current: T, challenger: T): boolean => {
    const cs = isSup(current);
    const chs = isSup(challenger);
    if (cs && !chs) return true;
    if (!cs && chs) return false;
    return rank(challenger) > rank(current);
  };
  const isTrans = (a: T, b: T): boolean => {
    const idA = idOf(a);
    const idB = idOf(b);
    if (!idA || !idB) return false;
    return Boolean(
      (a.supersededBy && a.supersededBy === idB) || (b.supersededBy && b.supersededBy === idA) ||
        (a.supersedes && a.supersedes === idB) || (b.supersedes && b.supersedes === idA),
    );
  };
  interface G { representative: T; key: string; tokens: Set<string>; size: number }
  const groups: G[] = [];
  let collapsedCount = 0;
  const canStillMatter = (candidate: T): boolean =>
    groups.length < limit || groups.some((g) => shouldReplace(g.representative, candidate));
  for (const candidate of candidates) {
    if (!canStillMatter(candidate)) continue;
    const snippet = candidate.snippet ?? "";
    const key = canonicalClaimKey(snippet);
    const tokens = canonicalClaimTokens(snippet);
    let matchedGroup: G | undefined;
    if (tokens.size >= 3 || key.length >= 16) {
      const candIsAudit = isAudit(candidate);
      for (const group of groups) {
        if (isAudit(group.representative) !== candIsAudit) continue;
        if (preserveTransitions && isTrans(group.representative, candidate)) continue;
        if (
          group.key === key ||
          (tokens.size >= 3 && group.tokens.size >= 3 && computeClaimSimilarity(group.tokens, tokens) >= threshold)
        ) {
          matchedGroup = group;
          break;
        }
      }
    }
    if (!matchedGroup) {
      if (groups.length >= limit) continue;
      groups.push({ representative: candidate, key, tokens, size: 1 });
      continue;
    }
    matchedGroup.size += 1;
    collapsedCount += 1;
    if (shouldReplace(matchedGroup.representative, candidate)) {
      matchedGroup.representative = candidate;
      matchedGroup.key = key;
      matchedGroup.tokens = tokens;
    }
  }
  const groupSizes = new Map<string, number>();
  const results = groups.map((g, idx) => {
    const id = idOf(g.representative) || String(idx);
    groupSizes.set(id, g.size);
    return g.representative;
  });
  return { results, collapsedCount, groupSizes };
}

test("posting order cannot change the first match or carry overlap into the next claim", () => {
  const candidates = [
    { id: "first", snippet: "alpha bravo charlie delta", score: 2 },
    { id: "second", snippet: "echo foxtrot golf hotel", score: 2 },
    { id: "both", snippet: "echo foxtrot golf alpha bravo charlie", score: 1 },
    { id: "again", snippet: "alpha bravo charlie echo foxtrot golf", score: 1 },
    { id: "neither", snippet: "echo alpha india juliet", score: 1 },
    { id: "second-copy", snippet: "echo foxtrot golf hotel", score: 3 },
  ];
  const result = deduplicateRecallCandidatesByClaim(candidates, { similarityThreshold: 0.69 });
  assert.deepEqual([...result.groupSizes], [["first", 3], ["second-copy", 2], ["neither", 1]]);
  assert.equal(result.collapsedCount, 3);
});

test("an exact key can match even when all its words are stop words", () => {
  const snippet = "the and for with from";
  const candidates = [{ id: "a", snippet, score: 1 }, { id: "b", snippet, score: 2 }];
  const result = deduplicateRecallCandidatesByClaim(candidates);
  assert.deepEqual([...result.groupSizes], [["b", 2]]);
});

test("the indexed pass returns the same groups the full pair scan returned", () => {
  for (let seed = 1; seed <= 200; seed += 1) {
    const candidates = pool(seed, 90);
    for (const options of [
      {},
      { preserveTransitions: true },
      { limit: 7 },
      { limit: 40, preserveTransitions: true },
      { similarityThreshold: 0.6 },
      { similarityThreshold: 0.95 },
    ] as const) {
      const got = deduplicateRecallCandidatesByClaim(candidates, options);
      const want = referenceDedup(candidates, options);
      assert.equal(got.collapsedCount, want.collapsedCount, `seed ${seed} ${JSON.stringify(options)}`);
      assert.deepEqual(
        got.results.map((r) => r.docid),
        want.results.map((r) => r.docid),
        `seed ${seed} ${JSON.stringify(options)}`,
      );
      assert.deepEqual([...got.groupSizes.entries()], [...want.groupSizes.entries()]);
    }
  }
});
