// Validates the pinned JSON receipt for teardown candidate #10
// (docs/teardowns/lcm-prefix-bm25): schema v2, exact harness inputs, and one
// measured row per session scope. bench.mts must satisfy this same structure.
//
// Usage:
//   node docs/teardowns/lcm-prefix-bm25/validate-receipt.mjs [receipt.json ...]
//   node docs/teardowns/lcm-prefix-bm25/validate-receipt.mjs --print-dependencies
//
// Exit 0 when every receipt named on the command line (default: the sibling
// receipt.json) matches the schema. Failures print one `FAIL` line each and
// exit 1. This validator measures nothing and runs no benchmark itself.

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Bump when the receipt gains or changes fields; update README "Receipt schema" too. */
export const RECEIPT_SCHEMA_VERSION = 2;

export const TEARDOWN_SLUG = "lcm-prefix-bm25";

/**
 * The toolchain the teardown pins, exactly as the lockfile and the CI jobs use
 * them. `--print-dependencies` is the single source of truth run.sh checks the
 * environment against.
 */
export const REQUIRED_DEPENDENCIES = Object.freeze({
  node: "22.13.0",
  pnpm: "10.32.1",
  "better-sqlite3": "12.11.1",
});

/** The one ablation the receipt pins: same seed, corpus, queries and scopes every run. */
export const REQUIRED_FIXED_INPUTS = Object.freeze({
  seed: 20261230,
  corpusMessages: 32768,
  sessions: 256,
  queriesPerScope: 20,
  topK: 10,
  secondPassSeedHits: 4,
});

export const REQUIRED_SESSION_SCOPES = Object.freeze(["archive", "s-0", "s-3", "s-00", "s-a7"]);

/** `empty-scaffold` remains valid for a pre-measurement pin; the committed receipt is measured. */
export const RECEIPT_STATUSES = Object.freeze(["empty-scaffold", "measured"]);

const TOP_LEVEL_KEYS = Object.freeze([
  "schemaVersion",
  "teardown",
  "status",
  "dependencies",
  "fixedInputs",
  "rows",
]);

const FIXED_INPUT_KEYS = Object.freeze([
  "seed",
  "corpusMessages",
  "sessions",
  "sessionScopes",
  "queriesPerScope",
  "topK",
  "secondPassSeedHits",
]);

const ROW_KEYS = Object.freeze([
  "sessionScope",
  "archiveMatchRows",
  "scopedMatchRows",
  "candidateRowsBeforeUpperBound",
  "candidateRowsAfterUpperBound",
  "identicalQueries",
  "headMoves",
  "queries",
]);

const isInt = (value) => Number.isSafeInteger(value) && value >= 0;

/** JSON.parse yields plain objects for `{...}` documents; anything else is not one. */
const isPlainJsonObject = (value) =>
  value !== null && !Array.isArray(value) && value.constructor === Object;

/** Returns null when `value` is a non-negative integer, else why not. */
function checkCount(value, label) {
  return isInt(value) ? null : `${label} must be a non-negative integer, got ${JSON.stringify(value)}`;
}

/** Returns an array of problem strings; empty means the receipt is valid. */
export function receiptProblems(receipt, rawText) {
  const problems = [];
  const push = (problem) => problems.push(problem);

  const keys = Object.keys(receipt);
  for (const key of TOP_LEVEL_KEYS) {
    if (!keys.includes(key)) push(`missing key ${key}`);
  }
  for (const key of keys) {
    if (!TOP_LEVEL_KEYS.includes(key)) push(`unexpected key ${key}`);
  }
  if (problems.length > 0) return problems;

  if (receipt.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    push(`schemaVersion must be ${RECEIPT_SCHEMA_VERSION}, got ${JSON.stringify(receipt.schemaVersion)}`);
  }
  if (receipt.teardown !== TEARDOWN_SLUG) {
    push(`teardown must be ${JSON.stringify(TEARDOWN_SLUG)}, got ${JSON.stringify(receipt.teardown)}`);
  }
  if (!RECEIPT_STATUSES.includes(receipt.status)) {
    push(`status must be one of ${RECEIPT_STATUSES.join(", ")}, got ${JSON.stringify(receipt.status)}`);
  }

  if (!isPlainJsonObject(receipt.dependencies)) {
    push("dependencies must be an object of exact pins");
  } else {
    const dependencyKeys = Object.keys(REQUIRED_DEPENDENCIES);
    const dependencyEntries = Object.entries(receipt.dependencies);
    for (const [name, pin] of dependencyEntries) {
      if (!dependencyKeys.includes(name)) push(`unexpected dependency ${name}`);
      else if (pin !== REQUIRED_DEPENDENCIES[name]) {
        push(`dependency ${name} must be pinned to ${REQUIRED_DEPENDENCIES[name]}, got ${JSON.stringify(pin)}`);
      }
    }
    for (const name of dependencyKeys) {
      if (!(name in receipt.dependencies)) push(`missing dependency ${name}`);
    }
  }

  if (!isPlainJsonObject(receipt.fixedInputs)) {
    push("fixedInputs must be an object with the fixed ablation inputs");
  } else {
    const inputKeys = Object.keys(receipt.fixedInputs);
    for (const key of FIXED_INPUT_KEYS) {
      if (!inputKeys.includes(key)) push(`fixedInputs missing key ${key}`);
    }
    for (const key of inputKeys) {
      if (!FIXED_INPUT_KEYS.includes(key)) push(`fixedInputs unexpected key ${key}`);
    }
  }
  if (isPlainJsonObject(receipt.fixedInputs) && Object.keys(receipt.fixedInputs).length === FIXED_INPUT_KEYS.length) {
    const { fixedInputs } = receipt;
    for (const key of ["seed", "corpusMessages", "sessions", "queriesPerScope", "topK", "secondPassSeedHits"]) {
      const problem = checkCount(fixedInputs[key], `fixedInputs.${key}`);
      if (problem) push(problem);
    }
    if (fixedInputs.corpusMessages === 0) push("fixedInputs.corpusMessages must be at least 1");
    if (fixedInputs.sessions === 0) push("fixedInputs.sessions must be at least 1");
    if (fixedInputs.queriesPerScope === 0) push("fixedInputs.queriesPerScope must be at least 1");
    if (fixedInputs.topK === 0) push("fixedInputs.topK must be at least 1");
    for (const [key, value] of Object.entries(REQUIRED_FIXED_INPUTS)) {
      if (fixedInputs[key] !== value) {
        push(`fixedInputs.${key} must be ${value}, got ${JSON.stringify(fixedInputs[key])}`);
      }
    }
    if (JSON.stringify(fixedInputs.sessionScopes) !== JSON.stringify(REQUIRED_SESSION_SCOPES)) {
      push(`fixedInputs.sessionScopes must be ${JSON.stringify(REQUIRED_SESSION_SCOPES)}`);
    }
    const scopes = fixedInputs.sessionScopes;
    if (!Array.isArray(scopes) || scopes.length === 0) {
      push("fixedInputs.sessionScopes must be a non-empty array of session scopes");
    } else {
      if (new Set(scopes).size !== scopes.length) push("fixedInputs.sessionScopes must not repeat a scope");
      if (scopes[0] !== "archive") push("fixedInputs.sessionScopes must start with the archive scope");
      for (const scope of scopes) {
        // A scope is the archive keyword or a session id drawn from the same
        // alphabet the synthetic corpus uses: s- plus up to four hex digits.
        if (scope !== "archive" && !/^s-[0-9a-f]{1,4}$/.test(scope)) {
          push(`fixedInputs.sessionScopes entry ${JSON.stringify(scope)} is not the archive keyword or a session id or prefix`);
        }
      }
    }
  }

  if (!Array.isArray(receipt.rows)) push("rows must be an array");
  if (receipt.status === "empty-scaffold" && Array.isArray(receipt.rows) && receipt.rows.length > 0) {
    push(`status empty-scaffold pins zero rows, got ${receipt.rows.length}`);
  }
  if (receipt.status === "measured" && Array.isArray(receipt.rows) && receipt.rows.length === 0) {
    push("status measured requires at least one row");
  }

  if (Array.isArray(receipt.rows) && Array.isArray(receipt.fixedInputs?.sessionScopes)) {
    const { sessionScopes, queriesPerScope, topK } = receipt.fixedInputs;
    receipt.rows.forEach((row, index) => {
      const label = `rows[${index}]`;
      if (!isPlainJsonObject(row)) {
        push(`${label} must be an object`);
        return;
      }
      const rowKeys = Object.keys(row);
      for (const key of ROW_KEYS) {
        if (!rowKeys.includes(key)) push(`${label} missing key ${key}`);
      }
      for (const key of rowKeys) {
        if (!ROW_KEYS.includes(key)) push(`${label} unexpected key ${key}`);
      }
      if (!rowKeys.every((key) => ROW_KEYS.includes(key))) return;
      for (const key of ROW_KEYS.slice(1)) {
        const problem = checkCount(row[key], `${label}.${key}`);
        if (problem) push(problem);
      }
      const expectedScope = sessionScopes[index];
      if (row.sessionScope !== expectedScope) {
        push(`${label}.sessionScope must be ${JSON.stringify(expectedScope)}, got ${JSON.stringify(row.sessionScope)}`);
      }
      if (row.queries !== queriesPerScope) {
        push(`${label}.queries must equal fixedInputs.queriesPerScope (${queriesPerScope}), got ${row.queries}`);
      }
      if (row.identicalQueries > row.queries) {
        push(`${label}.identicalQueries must not exceed ${label}.queries`);
      }
      if (row.headMoves > row.queries * topK) {
        push(`${label}.headMoves must not exceed queries * topK (${row.queries * topK})`);
      }
      if (row.candidateRowsAfterUpperBound > row.candidateRowsBeforeUpperBound) {
        push(`${label}.candidateRowsAfterUpperBound must not exceed ${label}.candidateRowsBeforeUpperBound`);
      }
      if (row.scopedMatchRows > row.archiveMatchRows) {
        push(`${label}.scopedMatchRows must not exceed ${label}.archiveMatchRows`);
      }
      if (row.sessionScope === "archive" && row.archiveMatchRows !== row.scopedMatchRows) {
        push(`${label}: the archive scope filters nothing, so its match counts must be equal`);
      }
    });
    if (receipt.rows.length > 0 && receipt.rows.length !== sessionScopes.length) {
      push(`measured rows must cover every scope (${sessionScopes.length}), got ${receipt.rows.length}`);
    }
  }

  // The receipt is byte-pinned, so it must also be canonically formatted: two
  // space indent, one trailing newline, no other bytes.
  if (rawText !== undefined) {
    const canonical = `${JSON.stringify(receipt, null, 2)}\n`;
    if (rawText !== canonical) {
      push("file is not the canonical formatting: two-space indent, one trailing newline");
    }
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
  if (!isPlainJsonObject(receipt)) {
    return ["top level must be a JSON object"];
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
