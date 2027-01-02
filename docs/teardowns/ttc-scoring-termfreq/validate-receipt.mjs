// Validates the pinned JSON receipt for teardown candidate #13
// (docs/teardowns/ttc-scoring-termfreq): schema v1, pinned commit & DOIs,
// exact harness inputs, measured work counts, and verdict consistency.
//
// Usage:
//   node docs/teardowns/ttc-scoring-termfreq/validate-receipt.mjs [receipt.json]
//   node docs/teardowns/ttc-scoring-termfreq/validate-receipt.mjs --print-dependencies

import { readFileSync, realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const RECEIPT_SCHEMA_VERSION = 1;
export const TEARDOWN_SLUG = "ttc-scoring-termfreq";
export const PINNED_COMMIT = "fcaf6a1d58277e8b347e16acc79ec630093bd723";

export const REQUIRED_PAPER_DOIS = Object.freeze([
  "10.1111/j.1469-1809.1936.tb02137.x",
  "10.1145/1571941.1572114",
]);

export const REQUIRED_DEPENDENCIES = Object.freeze({
  node: "22.13.0",
  tsx: "4.23.0",
});

export const REQUIRED_FIXED_INPUTS = Object.freeze({
  entryCounts: Object.freeze([200, 800, 1600]),
  vocabs: Object.freeze([400, 2000]),
  wordsPerEntry: 120,
  levels: 3,
  topRelevant: 3,
  tau: 0.05,
  query: "t1 t7 t42 t99 multi-hop recall",
});

const TOP_LEVEL_KEYS = Object.freeze([
  "schemaVersion",
  "teardown",
  "status",
  "pinnedCommit",
  "paperDois",
  "verdict",
  "dependencies",
  "fixedInputs",
  "rows",
]);

const COUNT_KEYS = Object.freeze([
  "directionTerms",
  "baselineTermFreqCalls",
  "sharedTermFreqCalls",
  "baselineExpandedNormOps",
  "sharedExpandedNormOps",
  "rocchioDocGetLookups",
  "ldaDirectionGetLookups",
]);

const ROW_KEYS = Object.freeze([
  "entries",
  "vocab",
  ...COUNT_KEYS,
  "identicalRanking",
]);

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const hasKeys = (value, keys) =>
  value !== null && value?.constructor === Object && same(Object.keys(value), keys);

/** The (entries, vocab) pair each measured row must carry, in order. */
export const expectedRows = () =>
  REQUIRED_FIXED_INPUTS.entryCounts.flatMap((entries) =>
    REQUIRED_FIXED_INPUTS.vocabs.map((vocab) => ({ entries, vocab })),
  );

/**
 * `reproduced` requires bit-identical rankings plus strictly fewer termFreq
 * calls and expanded-norm ops on every row.
 */
export const verdictFor = (rows) =>
  rows.length > 0 &&
  rows.every(
    (row) =>
      row.identicalRanking === true &&
      row.sharedTermFreqCalls < row.baselineTermFreqCalls &&
      row.sharedExpandedNormOps < row.baselineExpandedNormOps,
  )
    ? "reproduced"
    : "not-reproduced";

function rowProblems(row, expected, label) {
  if (!hasKeys(row, ROW_KEYS)) {
    return [`${label} must have exactly the keys ${ROW_KEYS.join(", ")}`];
  }
  const problems = [];
  if (row.entries !== expected.entries || row.vocab !== expected.vocab) {
    problems.push(`${label} must be entries ${expected.entries}, vocab ${expected.vocab}`);
  }
  for (const key of COUNT_KEYS) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) {
      problems.push(`${label}.${key} must be a non-negative integer`);
    }
  }
  if (problems.length > 0) return problems;

  const expectedBaselineTf = 3 * row.entries + 2 * REQUIRED_FIXED_INPUTS.topRelevant + 1;
  if (row.baselineTermFreqCalls !== expectedBaselineTf) {
    problems.push(`${label}.baselineTermFreqCalls must be ${expectedBaselineTf}`);
  }
  if (row.sharedTermFreqCalls !== row.entries + 1) {
    problems.push(`${label}.sharedTermFreqCalls must be entries + 1`);
  }
  if (row.baselineExpandedNormOps !== row.entries * row.sharedExpandedNormOps) {
    problems.push(`${label}.baselineExpandedNormOps must be entries * sharedExpandedNormOps`);
  }
  if (row.directionTerms < 1 || row.directionTerms > row.vocab) {
    problems.push(`${label}.directionTerms must be in [1, vocab]`);
  }
  if (row.ldaDirectionGetLookups !== row.entries * row.directionTerms) {
    problems.push(`${label}.ldaDirectionGetLookups must be entries * directionTerms`);
  }
  if (row.identicalRanking !== true && row.identicalRanking !== false) {
    problems.push(`${label}.identicalRanking must be a boolean`);
  }
  return problems;
}

/** Returns every problem with the receipt text; an empty array means it is valid. */
export function receiptProblems(text) {
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch (error) {
    return [`invalid JSON: ${error.message}`];
  }
  if (!hasKeys(receipt, TOP_LEVEL_KEYS)) {
    return [`top level must have exactly the keys ${TOP_LEVEL_KEYS.join(", ")}`];
  }

  const problems = [];
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    problems.push(`schemaVersion must be ${RECEIPT_SCHEMA_VERSION}`);
  }
  if (receipt.teardown !== TEARDOWN_SLUG) {
    problems.push(`teardown must be ${TEARDOWN_SLUG}`);
  }
  if (receipt.status !== "measured") {
    problems.push("status must be measured");
  }
  if (receipt.pinnedCommit?.constructor !== String || receipt.pinnedCommit !== PINNED_COMMIT) {
    problems.push(`pinnedCommit must be ${PINNED_COMMIT}`);
  }
  if (!same(receipt.paperDois, REQUIRED_PAPER_DOIS)) {
    problems.push(`paperDois must be ${JSON.stringify(REQUIRED_PAPER_DOIS)}`);
  }
  if (!same(receipt.dependencies, REQUIRED_DEPENDENCIES)) {
    problems.push(`dependencies must be ${JSON.stringify(REQUIRED_DEPENDENCIES)}`);
  }
  if (!same(receipt.fixedInputs, REQUIRED_FIXED_INPUTS)) {
    problems.push(`fixedInputs must be ${JSON.stringify(REQUIRED_FIXED_INPUTS)}`);
  }

  const expected = expectedRows();
  if (!Array.isArray(receipt.rows) || receipt.rows.length !== expected.length) {
    problems.push(`measured rows must number ${expected.length}`);
  } else {
    const invalidRows = receipt.rows.flatMap((row, i) => rowProblems(row, expected[i], `rows[${i}]`));
    if (invalidRows.length > 0) {
      problems.push(...invalidRows);
    } else {
      const verdict = verdictFor(receipt.rows);
      if (receipt.verdict !== verdict) {
        problems.push(`verdict must be ${verdict} for these rows`);
      }
    }
  }

  if (text !== `${JSON.stringify(receipt, null, 2)}\n`) {
    problems.push("formatting must be two-space JSON with one trailing newline");
  }
  return problems;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === "--print-dependencies") {
    for (const [name, version] of Object.entries(REQUIRED_DEPENDENCIES)) {
      process.stdout.write(`${name}=${version}\n`);
    }
  } else {
    const file = process.argv[2] ?? fileURLToPath(new URL("./receipt.json", import.meta.url));
    for (const problem of receiptProblems(readFileSync(file, "utf8"))) {
      process.stderr.write(`FAIL ${file}: ${problem}\n`);
      process.exitCode = 1;
    }
  }
}
