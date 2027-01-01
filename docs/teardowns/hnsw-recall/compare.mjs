// Compares a rerun's counts with the pinned receipts, within a stated tolerance.
//
// Usage: node compare.mjs <pinned.log> <corpus label> < rerun.log
//
// Every pinned line for the corpus must appear in the rerun, and the reverse.
// A measured count may differ from its pin by TOLERANCE of its scale, or by 1 if
// that is larger. The scale is the denominator of an `a/b` count, else the pin.
// Everything else on a line identifies the experiment and must match exactly.

import { readFileSync } from "node:fs";

const TOLERANCE = 0.005;
const MEASURED = new Set(["found", "complete-queries", "same-order", "distances", "budget", "fitted-ef"]);
/** Set by the size alone, not measured. */
const EXACT_KINDS = new Set(["exact"]);

/** Experiment -> its measured counts, for one corpus. */
function parse(log, corpus) {
  const experiments = new Map();
  for (const line of log.split("\n")) {
    const fields = line.replace(/^\[receipt\] /, "").split(" ");
    if (!fields.includes(`corpus=${corpus}`)) continue;
    const measured = new Map();
    const identity = [];
    for (const field of fields) {
      const [name, value] = field.split("=");
      if (EXACT_KINDS.has(fields[0]) || !MEASURED.has(name)) {
        identity.push(field);
        continue;
      }
      const [, count, total] = value.match(/^(\d+)(?:\/(\d+))?$/) ?? [];
      if (count === undefined) throw new Error(`unreadable count: ${line}`);
      measured.set(name, { count: Number(count), total });
    }
    const key = identity.join(" ");
    if (experiments.has(key)) throw new Error(`repeated experiment: ${key}`);
    experiments.set(key, measured);
  }
  return experiments;
}

const [pinnedPath, corpus] = process.argv.slice(2);
const pinned = parse(readFileSync(pinnedPath, "utf8"), corpus);
const rerun = parse(readFileSync(0, "utf8"), corpus);
const problems = [];
let counts = 0;
let identical = 0;

if (pinned.size === 0) problems.push(`no pinned receipts for corpus=${corpus}`);
for (const key of rerun.keys()) if (!pinned.has(key)) problems.push(`not pinned: ${key}`);
for (const [key, expected] of pinned) {
  const actual = rerun.get(key);
  if (!actual) {
    problems.push(`missing from the rerun: ${key}`);
    continue;
  }
  for (const name of new Set([...expected.keys(), ...actual.keys()])) {
    const pin = expected.get(name);
    const got = actual.get(name);
    if (pin?.total !== got?.total || !pin || !got) {
      problems.push(`${key}: ${name} has a different form or total`);
      continue;
    }
    counts++;
    const allowed = Math.max(1, TOLERANCE * Number(pin.total ?? pin.count));
    if (got.count === pin.count) identical++;
    else if (Math.abs(got.count - pin.count) > allowed) {
      problems.push(`${key}: ${name} is ${got.count}, pinned ${pin.count}, allowed ±${Math.floor(allowed)}`);
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`drift: ${problem}`);
  process.exit(1);
}
console.log(`corpus=${corpus} ${counts} counts within ${TOLERANCE * 100}% of the pin, ${identical} identical`);
