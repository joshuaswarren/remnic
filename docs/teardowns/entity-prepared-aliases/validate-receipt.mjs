// Schema v1 for the teardown #12 receipt (docs/teardowns/entity-prepared-aliases).
// bench.mts imports the pins from here and checks its own output against them.
//
// Usage: node docs/teardowns/entity-prepared-aliases/validate-receipt.mjs [receipt.json]
// Exits 0 when the receipt is valid; otherwise prints one FAIL line per problem and exits 1.

import { readFileSync, realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const TEARDOWN_SLUG = "entity-prepared-aliases";

export const REQUIRED_DEPENDENCIES = Object.freeze({ node: "22.13.0", tsx: "4.23.0" });

export const REQUIRED_FIXED_INPUTS = Object.freeze({
  entityCounts: Object.freeze([300, 1200, 4800]),
  extraAliasesPerEntity: 4,
  turns: 8,
  turnTexts: Object.freeze(["ascii", "accented"]),
});

const TOP_LEVEL_KEYS = [
  "schemaVersion", "teardown", "status", "commit", "hardware", "verdict", "dependencies", "fixedInputs", "rows",
];
const HARDWARE_KEYS = ["platform", "arch", "cpu"];
const COUNT_KEYS = ["aliases", "baselinePairs", "indexedPairs", "postingVisits"];
const ROW_KEYS = ["entities", "turnText", ...COUNT_KEYS, "identicalCandidates"];

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const hasKeys = (value, keys) => value?.constructor === Object && same(Object.keys(value), keys);
const isText = (value) => value?.constructor === String && value.length > 0;

/** The (entities, turnText) pair each measured row must carry, in order. */
export const expectedRows = () =>
  REQUIRED_FIXED_INPUTS.entityCounts.flatMap((entities) =>
    REQUIRED_FIXED_INPUTS.turnTexts.map((turnText) => ({ entities, turnText })),
  );

/**
 * `reproduced` needs identical candidates and fewer alias preparations than
 * pairs on every row, and fewer scored pairs on every ASCII row. Accented rows
 * may scan everything: that fallback is documented in candidateEntriesForQuery.
 */
export const verdictFor = (rows) =>
  rows.every(
    (row) =>
      row.identicalCandidates &&
      row.aliases < row.baselinePairs &&
      (row.turnText !== "ascii" || row.indexedPairs < row.baselinePairs),
  )
    ? "reproduced"
    : "not-reproduced";

function stubProblems(receipt) {
  const problems = ["commit", "hardware", "verdict"]
    .filter((field) => receipt[field] !== null)
    .map((field) => `${field} must be null while status is empty-scaffold`);
  if (!same(receipt.rows, [])) problems.push("rows must be [] while status is empty-scaffold");
  return problems;
}

function rowProblems(row, expected, label) {
  if (!hasKeys(row, ROW_KEYS)) return [`${label} must have exactly the keys ${ROW_KEYS.join(", ")}`];
  const problems = [];
  if (row.entities !== expected.entities || row.turnText !== expected.turnText) {
    problems.push(`${label} must be entities ${expected.entities}, turnText ${expected.turnText}`);
  }
  for (const key of COUNT_KEYS) {
    if (!Number.isSafeInteger(row[key]) || row[key] < 0) problems.push(`${label}.${key} must be a non-negative integer`);
  }
  if (row.baselinePairs !== row.aliases * REQUIRED_FIXED_INPUTS.turns) {
    problems.push(`${label}.baselinePairs must be aliases * turns`);
  }
  if (row.identicalCandidates !== true && row.identicalCandidates !== false) {
    problems.push(`${label}.identicalCandidates must be a boolean`);
  }
  return problems;
}

function measuredProblems(receipt) {
  const problems = [];
  if (!isText(receipt.commit) || !/^[0-9a-f]{40}$/.test(receipt.commit)) {
    problems.push("commit must be a full 40-hex sha");
  }
  if (!hasKeys(receipt.hardware, HARDWARE_KEYS) || !Object.values(receipt.hardware).every(isText)) {
    problems.push(`hardware must be non-empty strings for exactly ${HARDWARE_KEYS.join(", ")}`);
  }
  const expected = expectedRows();
  if (!Array.isArray(receipt.rows) || receipt.rows.length !== expected.length) {
    problems.push(`measured rows must number ${expected.length}`);
    return problems;
  }
  const invalidRows = receipt.rows.flatMap((row, i) => rowProblems(row, expected[i], `rows[${i}]`));
  if (invalidRows.length > 0) return [...problems, ...invalidRows];
  const verdict = verdictFor(receipt.rows);
  if (receipt.verdict !== verdict) problems.push(`verdict must be ${verdict} for these rows`);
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
  if (!hasKeys(receipt, TOP_LEVEL_KEYS)) return [`top level must have exactly the keys ${TOP_LEVEL_KEYS.join(", ")}`];

  const problems = [];
  if (receipt.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (receipt.teardown !== TEARDOWN_SLUG) problems.push(`teardown must be ${TEARDOWN_SLUG}`);
  if (!same(receipt.dependencies, REQUIRED_DEPENDENCIES)) {
    problems.push(`dependencies must be ${JSON.stringify(REQUIRED_DEPENDENCIES)}`);
  }
  if (!same(receipt.fixedInputs, REQUIRED_FIXED_INPUTS)) {
    problems.push(`fixedInputs must be ${JSON.stringify(REQUIRED_FIXED_INPUTS)}`);
  }
  if (receipt.status === "empty-scaffold") problems.push(...stubProblems(receipt));
  else if (receipt.status === "measured") problems.push(...measuredProblems(receipt));
  else problems.push("status must be empty-scaffold or measured");
  if (text !== `${JSON.stringify(receipt, null, 2)}\n`) {
    problems.push("formatting must be two-space JSON with one trailing newline");
  }
  return problems;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const file = process.argv[2] ?? fileURLToPath(new URL("./receipt.json", import.meta.url));
  for (const problem of receiptProblems(readFileSync(file, "utf8"))) {
    process.stderr.write(`FAIL ${file}: ${problem}\n`);
    process.exitCode = 1;
  }
}
