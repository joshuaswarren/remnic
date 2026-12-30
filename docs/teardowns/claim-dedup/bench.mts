/**
 * Counts which labelled text pairs Remnic's recall deduplication merges.
 * stdout repeats exactly.
 *
 *   bench.mts                          the committed pairs; run.sh runs this
 *   bench.mts <vitaminc test.jsonl>    the VitaminC pairs; see README.md
 *
 * Merging two texts that state different facts hides one of them. Merging two texts
 * that state the same fact is the intended result.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import {
  canonicalClaimTokens,
  DEFAULT_CLAIM_DEDUP_THRESHOLD,
  deduplicateRecallCandidatesByClaim,
} from "../../../packages/remnic-core/src/recall-claim-dedup.js";

type TextPair = readonly [string, string];

interface ClaimEntry {
  id: string;
  claim: string;
  /** The claim with one fact changed. */
  changed: string;
  /** The same fact in other words. */
  restated: string;
}

interface VitaminRow {
  case_id: string;
  revision_type: string;
  claim: string;
  evidence: string;
  label: string;
}

/** Recall always uses the default; the other thresholds are the ablation. */
const THRESHOLDS = [0.5, 0.6, DEFAULT_CLAIM_DEDUP_THRESHOLD, 0.8, 0.9, 1];

/** Two active memories, as recall passes them. Omitting the threshold uses the default. */
function merges([first, second]: TextPair, similarityThreshold?: number): boolean {
  const { results } = deduplicateRecallCandidatesByClaim(
    [
      { id: "first", snippet: first, score: 1, status: "active" },
      { id: "second", snippet: second, score: 0.9, status: "active" },
    ],
    { similarityThreshold },
  );
  return results.length === 1;
}

function printThresholds(name: string, groups: Record<string, readonly TextPair[]>): void {
  for (const threshold of THRESHOLDS) {
    const counts = Object.entries(groups).map(([kind, pairs]) => {
      const merged = pairs.filter((pair) => merges(pair, threshold)).length;
      return `${kind}-merged=${merged}/${pairs.length}`;
    });
    const label = threshold === DEFAULT_CLAIM_DEDUP_THRESHOLD ? " production" : "";
    console.log(`${name} threshold=${threshold.toFixed(2)} ${counts.join(" ")}${label}`);
  }
}

/** Prints the hash that pins `bytes`, then returns its lines. */
function pinnedLines(name: string, bytes: Buffer): string[] {
  console.log(`${name} sha256=${createHash("sha256").update(bytes).digest("hex")}`);
  return bytes.toString("utf8").trimEnd().split("\n");
}

function benchClaims(): void {
  const entries: ClaimEntry[] = JSON.parse(readFileSync(new URL("./pairs.json", import.meta.url), "utf8"));
  for (const { id, claim, changed, restated } of entries) {
    const show = (other: string) => (merges([claim, other]) ? "merged" : "kept");
    console.log(`claims pair ${id} changed=${show(changed)} restated=${show(restated)}`);
  }
  printThresholds("claims", {
    changed: entries.map(({ claim, changed }) => [claim, changed]),
    restated: entries.map(({ claim, restated }) => [claim, restated]),
    // Claims on different topics. Merging any of them would mean the harness is broken.
    unrelated: entries.flatMap((a, i) => entries.slice(i + 1).map((b): TextPair => [a.claim, b.claim])),
  });
}

function benchPaws(): void {
  const text = gunzipSync(readFileSync(new URL("./paws-wiki-test.tsv.gz", import.meta.url)));
  const rows = pinnedLines("paws", text).map((line) => line.split("\t"));
  const withLabel = (wanted: string) =>
    rows.filter(([, , , label]) => label === wanted).map(([, first, second]): TextPair => [first!, second!]);
  printThresholds("paws", { different: withLabel("0"), same: withLabel("1") });
}

/**
 * Each VitaminC case holds one Wikipedia passage before and after an edit, and claims
 * labelled against both. Keeps the real edits that turned a claim from supported to
 * refuted, or the reverse.
 */
function contradictoryEdits(rows: readonly VitaminRow[]): TextPair[] {
  const cases = new Map<string, VitaminRow[]>();
  for (const row of rows) {
    if (row.revision_type !== "real") continue;
    const group = cases.get(row.case_id);
    if (group) group.push(row);
    else cases.set(row.case_id, [row]);
  }
  const pairs: TextPair[] = [];
  for (const group of cases.values()) {
    const [first, second, ...rest] = new Set(group.map((row) => row.evidence));
    if (first === undefined || second === undefined || rest.length > 0) continue;
    const has = (claim: string, evidence: string, label: string) =>
      group.some((row) => row.claim === claim && row.evidence === evidence && row.label === label);
    const flipped = group.some(
      ({ claim }) =>
        (has(claim, first, "SUPPORTS") && has(claim, second, "REFUTES")) ||
        (has(claim, first, "REFUTES") && has(claim, second, "SUPPORTS")),
    );
    if (flipped) pairs.push([first, second]);
  }
  return pairs;
}

function benchVitaminC(file: string): void {
  const lines = pinnedLines("vitaminc", readFileSync(file));
  const pairs = contradictoryEdits(lines.map((line): VitaminRow => JSON.parse(line)));
  const sizes = pairs.map(([first]) => canonicalClaimTokens(first).size).sort((a, b) => a - b);
  console.log(`vitaminc pairs=${pairs.length} median-tokens=${sizes[Math.floor(sizes.length / 2)]}`);
  printThresholds("vitaminc", { changed: pairs });
}

const [vitaminc] = process.argv.slice(2);
if (vitaminc) {
  benchVitaminC(vitaminc);
} else {
  benchClaims();
  benchPaws();
}
