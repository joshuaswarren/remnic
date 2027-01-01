// Validates the pinned JSON receipt for teardown candidate #11
// (docs/teardowns/graph-dense-links): schema v1, the three measured fields
// (`commit`, `hardware`, `verdict`), exact dependency and input pins, and one
// counted row per node count. bench.mts, when it lands, must satisfy this same
// structure.
//
// Usage:
//   node docs/teardowns/graph-dense-links/validate-receipt.mjs [receipt.json ...]
//   node docs/teardowns/graph-dense-links/validate-receipt.mjs --print-dependencies
//
// Exit 0 when every receipt named on the command line (default: the sibling
// receipt.json) matches the schema. Failures print one `FAIL` line each and
// exit 1. This validator measures nothing and runs no benchmark itself.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Bump when the receipt gains or changes fields; update README "Receipt schema" too. */
export const RECEIPT_SCHEMA_VERSION = 1;

export const TEARDOWN_SLUG = "graph-dense-links";

/**
 * The toolchain the teardown pins, exactly as .nvmrc, the packageManager field
 * and the lockfile carry them. `--print-dependencies` is the single source of
 * truth run.sh checks the environment against.
 */
export const REQUIRED_DEPENDENCIES = Object.freeze({
  node: "22.13.0",
  pnpm: "10.32.1",
  tsx: "4.23.0",
});

/**
 * The one ablation the receipt pins: the same dense fixture at every node
 * count, every run. The fixture links each node to the `linkOffsets` nodes
 * after it, so a node count of at least `2 * linkOffsets` keeps every link's
 * reverse out of the fixture and every row is a distinct undirected link.
 * `indexThresholdRows` is the `rows.length < 32` branch of `linkPosition` in
 * packages/remnic-core/src/graph-activation-adjacency.ts.
 */
export const REQUIRED_FIXED_INPUTS = Object.freeze({
  nodeCounts: Object.freeze([129, 257, 513]),
  linkOffsets: 64,
  floor: 0,
  indexThresholdRows: 32,
  edgeType: "entity",
});

/** `empty-scaffold` is the committed pre-measurement stub; the publish PR lands `measured`. */
export const RECEIPT_STATUSES = Object.freeze(["empty-scaffold", "measured"]);

/**
 * `reproduced`: every row kept the reference row order and read fewer
 * endpoints than the linear scan. `not-reproduced`: any row failed either
 * check. A bench that cannot finish writes no receipt at all.
 */
export const RECEIPT_VERDICTS = Object.freeze(["reproduced", "not-reproduced"]);

const TOP_LEVEL_KEYS = Object.freeze([
  "schemaVersion",
  "teardown",
  "status",
  "commit",
  "hardware",
  "verdict",
  "dependencies",
  "fixedInputs",
  "rows",
]);

const HARDWARE_KEYS = Object.freeze(["platform", "arch", "cpu", "gpu"]);

const ROW_KEYS = Object.freeze(["nodeCount", "links", "baselineReads", "indexedReads", "identicalRows"]);

const ROW_COUNT_KEYS = Object.freeze(["nodeCount", "links", "baselineReads", "indexedReads"]);

const FULL_SHA = /^[0-9a-f]{40}$/;

const isNonNegativeInt = (value) => Number.isSafeInteger(value) && value >= 0;

/** A JSON string with at least one character; same shape as scripts/check-anti-slop.mjs. */
const isNonEmptyString = (value) =>
  value !== null && value !== undefined && value.constructor === String && value.length > 0;

const isBoolean = (value) => value === true || value === false;

/** JSON.parse yields plain objects for `{...}` documents; anything else is not one. */
const isPlainJsonObject = (value) =>
  value !== null && !Array.isArray(value) && value.constructor === Object;

/** True when `value` is an object carrying exactly `keys`, in that order. */
const hasKeys = (value, keys) =>
  isPlainJsonObject(value) && JSON.stringify(Object.keys(value)) === JSON.stringify(keys);

/** The rows support `reproduced` when every one kept the reference order and read fewer endpoints. */
export const rowsReproduced = (rows) =>
  Array.isArray(rows) &&
  rows.length === REQUIRED_FIXED_INPUTS.nodeCounts.length &&
  rows.every((row) => row?.identicalRows === true && row.indexedReads < row.baselineReads);

/** Returns an array of problem strings; empty means the receipt is valid. */
export function receiptProblems(receipt, rawText = undefined) {
  const problems = [];
  const push = (problem) => problems.push(problem);
  const show = (value) => JSON.stringify(value);

  if (!hasKeys(receipt, TOP_LEVEL_KEYS)) {
    push(`top level must be an object with exactly the keys ${TOP_LEVEL_KEYS.join(", ")} in that order`);
    return problems;
  }
  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    push(`schemaVersion must be ${RECEIPT_SCHEMA_VERSION}, got ${show(receipt.schemaVersion)}`);
  }
  if (receipt.teardown !== TEARDOWN_SLUG) {
    push(`teardown must be ${show(TEARDOWN_SLUG)}, got ${show(receipt.teardown)}`);
  }
  if (!RECEIPT_STATUSES.includes(receipt.status)) {
    push(`status must be one of ${RECEIPT_STATUSES.join(", ")}, got ${show(receipt.status)}`);
  }

  if (!hasKeys(receipt.dependencies, Object.keys(REQUIRED_DEPENDENCIES))) {
    push(`dependencies must be an object with exactly the keys ${Object.keys(REQUIRED_DEPENDENCIES).join(", ")}`);
  } else {
    for (const [name, pin] of Object.entries(REQUIRED_DEPENDENCIES)) {
      if (receipt.dependencies[name] !== pin) {
        push(`dependency ${name} must be pinned to ${pin}, got ${show(receipt.dependencies[name])}`);
      }
    }
  }

  if (!hasKeys(receipt.fixedInputs, Object.keys(REQUIRED_FIXED_INPUTS))) {
    push(`fixedInputs must be an object with exactly the keys ${Object.keys(REQUIRED_FIXED_INPUTS).join(", ")}`);
  } else {
    for (const [name, pin] of Object.entries(REQUIRED_FIXED_INPUTS)) {
      if (show(receipt.fixedInputs[name]) !== show(pin)) {
        push(`fixedInputs.${name} must be ${show(pin)}, got ${show(receipt.fixedInputs[name])}`);
      }
    }
  }

  if (!Array.isArray(receipt.rows)) push("rows must be an array");

  if (receipt.status === "empty-scaffold") {
    // The stub is empty by definition: no commit, no host, no verdict, no rows.
    for (const field of ["commit", "hardware", "verdict"]) {
      if (receipt[field] !== null) {
        push(`${field} must be null while status is empty-scaffold, got ${show(receipt[field])}`);
      }
    }
    if (Array.isArray(receipt.rows) && receipt.rows.length > 0) {
      push(`status empty-scaffold requires rows to be [], got ${receipt.rows.length}`);
    }
  } else if (receipt.status === "measured") {
    if (!isNonEmptyString(receipt.commit) || !FULL_SHA.test(receipt.commit)) {
      push(`commit must be the full 40-hex sha the bench ran against, got ${show(receipt.commit)}`);
    }
    if (!hasKeys(receipt.hardware, HARDWARE_KEYS)) {
      push(`hardware must be an object with exactly the keys ${HARDWARE_KEYS.join(", ")}`);
    } else {
      for (const key of ["platform", "arch", "cpu"]) {
        if (!isNonEmptyString(receipt.hardware[key])) {
          push(`hardware.${key} must be a non-empty string, got ${show(receipt.hardware[key])}`);
        }
      }
      if (receipt.hardware.gpu !== null && !isNonEmptyString(receipt.hardware.gpu)) {
        push(`hardware.gpu must be a model string or null, got ${show(receipt.hardware.gpu)}`);
      }
    }
    if (!RECEIPT_VERDICTS.includes(receipt.verdict)) {
      push(`verdict must be one of ${RECEIPT_VERDICTS.join(", ")}, got ${show(receipt.verdict)}`);
    }

    if (Array.isArray(receipt.rows)) {
      const counts = REQUIRED_FIXED_INPUTS.nodeCounts;
      if (receipt.rows.length !== counts.length) {
        push(`measured rows must cover every node count (${counts.length}), got ${receipt.rows.length}`);
      }
      receipt.rows.forEach((row, i) => {
        const label = `rows[${i}]`;
        if (!hasKeys(row, ROW_KEYS)) {
          push(`${label} must be an object with exactly the keys ${ROW_KEYS.join(", ")}`);
          return;
        }
        for (const key of ROW_COUNT_KEYS) {
          if (!isNonNegativeInt(row[key])) push(`${label}.${key} must be a non-negative integer, got ${show(row[key])}`);
        }
        if (!isBoolean(row.identicalRows)) {
          push(`${label}.identicalRows must be a boolean, got ${show(row.identicalRows)}`);
        }
        if (counts[i] !== undefined && row.nodeCount !== counts[i]) {
          push(`${label}.nodeCount must be ${counts[i]}, got ${show(row.nodeCount)}`);
        }
        const links = row.nodeCount * REQUIRED_FIXED_INPUTS.linkOffsets;
        if (isNonNegativeInt(row.nodeCount) && row.links !== links) {
          push(`${label}.links must be nodeCount * linkOffsets (${links}), got ${show(row.links)}`);
        }
      });
      if (RECEIPT_VERDICTS.includes(receipt.verdict)) {
        if (rowsReproduced(receipt.rows) !== (receipt.verdict === "reproduced")) {
          push(
            `verdict ${show(receipt.verdict)} disagrees with rows: reproduced means every row has identicalRows true and indexedReads < baselineReads`,
          );
        }
      }
    }
  }

  // The receipt is byte-pinned, so it must also be canonically formatted: two
  // space indent, one trailing newline, no other bytes.
  if (rawText !== undefined && rawText !== `${JSON.stringify(receipt, null, 2)}\n`) {
    push("file is not the canonical formatting: two-space indent, one trailing newline");
  }

  return problems;
}

/** Reads and validates one file. Returns null, or the problems found. */
function validateFile(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    return [`cannot read: ${error.message}`];
  }
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch (error) {
    return [`invalid JSON: ${error.message}`];
  }
  const problems = receiptProblems(receipt, raw);
  return problems.length > 0 ? problems : null;
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);

  if (args.includes("--print-dependencies")) {
    for (const [name, pin] of Object.entries(REQUIRED_DEPENDENCIES)) {
      process.stdout.write(`${name}=${pin}\n`);
    }
    return;
  }

  const files = args.length > 0 ? args : [path.join(here, "receipt.json")];
  let failed = false;
  for (const file of files) {
    const problems = validateFile(file);
    if (problems === null) continue;
    failed = true;
    for (const problem of problems) process.stderr.write(`FAIL ${file}: ${problem}\n`);
  }
  if (failed) process.exit(1);
}

// Node resolves symlinks in import.meta.url but preserves them in argv[1] on
// some platforms. Compare canonical paths so a symlinked checkout still runs
// the CLI, while importing this module does not.
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) main();
