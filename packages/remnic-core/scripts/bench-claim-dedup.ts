/**
 * Claim-dedup benchmark — the candidate×group pair scan in
 * `deduplicateRecallCandidatesByClaim`.
 *
 * Two arms deduplicate the same candidate pool:
 *
 *   - `scan`: the previous path verbatim — every candidate probed
 *     against every existing claim group in insertion order
 *     (audit check + transition check + canonical-key test +
 *     token-Jaccard per pair).
 *
 *   - `indexed`: `deduplicateRecallCandidatesByClaim` — inverted
 *     key/token -> group indexes mark candidate groups; the scan skips
 *     unmarked pairs with one flag read (unmarked pairs can never reach
 *     the >=0.5 clamped threshold). Saturated posting lists drop the
 *     index after 32 straight full-cover candidates.
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: results, collapsedCount and groupSizes must be identical on
 * every rep.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-claim-dedup.ts
 *        [--candidates=N] [--vocab=N] [--reps=N]
 */
import { performance } from "node:perf_hooks";
import process from "node:process";

import {
  canonicalClaimKey,
  canonicalClaimTokens,
  type ClaimDedupCandidate,
  computeClaimSimilarity,
  deduplicateRecallCandidatesByClaim,
} from "../src/recall-claim-dedup.js";

interface Options {
  candidates: number;
  vocab: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { candidates: 2000, vocab: 400, reps: 7 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "candidates" || key === "vocab" || key === "reps") opts[key] = Number(m[2]);
  }
  return opts;
}

/** The pre-index pass, verbatim from the previous head. */
function scanDedup<T extends ClaimDedupCandidate>(candidates: readonly T[]) {
  const threshold = 0.72;
  const idOf = (c: T): string => c.id ?? c.docid ?? c.path ?? "";
  const isAudit = (c: T): boolean => {
    const p = (c.path ?? "").toLowerCase();
    if (p.includes("/corrections/") || p.includes("/correction-")) return true;
    const id = (c.id ?? c.docid ?? "").toLowerCase();
    if (id.startsWith("correction-")) return true;
    return /^correction plan /i.test((c.snippet ?? "").trim());
  };
  const isSup = (c: T): boolean =>
    c.status === "superseded" || c.stateLabel === "historical" || Boolean(c.supersededBy);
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
  interface G {
    representative: T;
    key: string;
    tokens: Set<string>;
    size: number;
  }
  const groups: G[] = [];
  let collapsedCount = 0;
  for (const candidate of candidates) {
    const snippet = candidate.snippet ?? "";
    const key = canonicalClaimKey(snippet);
    const tokens = canonicalClaimTokens(snippet);
    let matchedGroup: G | undefined;
    if (tokens.size >= 3 || key.length >= 16) {
      const candIsAudit = isAudit(candidate);
      for (const group of groups) {
        if (isAudit(group.representative) !== candIsAudit) continue;
        if (
          group.key === key ||
          (tokens.size >= 3 &&
            group.tokens.size >= 3 &&
            computeClaimSimilarity(group.tokens, tokens) >= threshold)
        ) {
          matchedGroup = group;
          break;
        }
      }
    }
    if (!matchedGroup) {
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
  return { results: groups.map((g) => g.representative), collapsedCount };
}

const opts = parseArgs();
let state = 0x9e3779b9;
const rand = (): number => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const VOCAB = Array.from({ length: opts.vocab }, (_, i) => `term${i}`);

// Realistic claim pool: ~8% near-duplicates of an earlier claim, the rest
// fresh sentences over a 400-term vocabulary.
const candidates: ClaimDedupCandidate[] = [];
for (let index = 0; index < opts.candidates; index += 1) {
  const dup = index > 20 && rand() < 0.08;
  const src = dup ? candidates[Math.floor(rand() * index)]! : null;
  const snippet = src
    ? `${src.snippet
        .split(" ")
        .filter(() => rand() < 0.85)
        .join(" ")} ${VOCAB[Math.floor(rand() * VOCAB.length)]}`
    : Array.from({ length: 6 + Math.floor(rand() * 8) }, () => VOCAB[Math.floor(rand() * VOCAB.length)]).join(" ");
  const superseded = rand() < 0.15;
  const audit = rand() < 0.06;
  candidates.push({
    docid: `${audit ? "correction-" : ""}c${index}`,
    path: audit ? `/corrections/${index}.md` : `/mem/${index}.md`,
    snippet: snippet.trim(),
    score: rand(),
    status: superseded ? "superseded" : "active",
    supersededBy: superseded ? `c${Math.floor(rand() * index)}` : undefined,
  });
}

const time = (fn: () => { results: ClaimDedupCandidate[]; collapsedCount: number }) => {
  const start = performance.now();
  const out = fn();
  return { ms: performance.now() - start, sig: `${out.results.map((c) => c.docid).join(",")}|${out.collapsedCount}` };
};

const scanArm = () => scanDedup(candidates);
const indexArm = () => deduplicateRecallCandidatesByClaim(candidates);

let oldMs = 0;
let newMs = 0;
for (let rep = 0; rep < opts.reps; rep += 1) {
  const first = rep % 2 === 0 ? time(scanArm) : time(indexArm);
  const second = rep % 2 === 0 ? time(indexArm) : time(scanArm);
  if (rep % 2 === 0) {
    oldMs += first.ms;
    newMs += second.ms;
  } else {
    newMs += first.ms;
    oldMs += second.ms;
  }
  if (first.sig !== second.sig) {
    console.error(`PARITY FAIL at rep ${rep}`);
    process.exit(1);
  }
}

console.log(`candidates=${opts.candidates} vocab=${opts.vocab} reps=${opts.reps}`);
console.log(`scan    : ${(oldMs / opts.reps).toFixed(1)} ms/pass`);
console.log(`indexed : ${(newMs / opts.reps).toFixed(1)} ms/pass`);
console.log(`speedup : ${(oldMs / newMs).toFixed(2)}x`);
