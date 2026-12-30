/**
 * Counts which labelled claim pairs Remnic's recall deduplication merges.
 * Run it through run.sh. stdout repeats exactly.
 *
 * Each entry in pairs.json has a claim, a `changed` version that states a different
 * fact, and a `restated` version that states the same fact. Merging a changed pair
 * hides a fact. Merging a restated pair is the intended result. Claims from different
 * entries are unrelated, so merging any of them would mean the harness is broken.
 */
import { readFileSync } from "node:fs";

import {
  canonicalClaimTokens,
  DEFAULT_CLAIM_DEDUP_THRESHOLD,
  deduplicateRecallCandidatesByClaim,
} from "../../../packages/remnic-core/src/recall-claim-dedup.js";

interface Pair {
  id: string;
  claim: string;
  changed: string;
  restated: string;
}

/** Recall always uses the default; the other thresholds are the ablation. */
const THRESHOLDS = [0.5, 0.6, DEFAULT_CLAIM_DEDUP_THRESHOLD, 0.8, 0.9, 1];

const pairs: Pair[] = JSON.parse(readFileSync(new URL("./pairs.json", import.meta.url), "utf8"));

function merges(first: string, second: string, similarityThreshold?: number): boolean {
  const { results } = deduplicateRecallCandidatesByClaim(
    [
      { id: "first", snippet: first, score: 1, status: "active" },
      { id: "second", snippet: second, score: 0.9, status: "active" },
    ],
    { similarityThreshold },
  );
  return results.length === 1;
}

/** True when the scorer cannot tell the texts apart, whatever the threshold. */
function sameTokens(first: string, second: string): boolean {
  const [a, b] = [canonicalClaimTokens(first), canonicalClaimTokens(second)];
  return a.size === b.size && [...a].every((token) => b.has(token));
}

const unrelated = pairs.flatMap((a, i) => pairs.slice(i + 1).map((b) => [a.claim, b.claim] as const));

for (const { id, claim, changed, restated } of pairs) {
  // No threshold here, as in the recall call.
  const show = (other: string) => (merges(claim, other) ? "merged" : "kept");
  const note = sameTokens(claim, changed) ? " changed-has-same-tokens" : "";
  console.log(`pair ${id} changed=${show(changed)} restated=${show(restated)}${note}`);
}

for (const threshold of THRESHOLDS) {
  const count = (kind: "changed" | "restated") =>
    pairs.filter((pair) => merges(pair.claim, pair[kind], threshold)).length;
  const unrelatedMerged = unrelated.filter(([a, b]) => merges(a, b, threshold)).length;
  const label = threshold === DEFAULT_CLAIM_DEDUP_THRESHOLD ? " production" : "";
  console.log(
    `threshold=${threshold.toFixed(2)} changed-merged=${count("changed")}/${pairs.length} ` +
      `restated-merged=${count("restated")}/${pairs.length} ` +
      `unrelated-merged=${unrelatedMerged}/${unrelated.length}${label}`,
  );
}
