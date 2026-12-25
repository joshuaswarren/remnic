/**
 * strict-numeric-option.ts: whole-token numeric CLI parsing.
 *
 * The cli/ command handlers previously used Number.parseInt/parseFloat,
 * which accept leading garbage ("0.9junk" -> 0.9) and yield NaN that
 * callers either coerced back to defaults (a garbage flag silently ran at
 * defaults) or let reach a mid-run validator as a crash. These parsers
 * refuse anything that is not a well-formed number.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { parseIntegerOption, parseFloatOption } from "./cli/strict-numeric-option.js";

test("parseIntegerOption returns undefined for an absent option", () => {
  assert.equal(parseIntegerOption(undefined, "--max-results"), undefined);
  assert.equal(parseIntegerOption(null, "--max-results"), undefined);
});

test("parseIntegerOption accepts plain and signed integers", () => {
  assert.equal(parseIntegerOption("3", "--max-results"), 3);
  assert.equal(parseIntegerOption(" 7 ", "--max-results"), 7);
  assert.equal(parseIntegerOption("+4", "--max-results"), 4);
  assert.equal(parseIntegerOption(9, "--max-results"), 9);
});

test("parseIntegerOption rejects the shapes parseInt used to truncate", () => {
  for (const raw of ["3junk", "3.0", "3e2", "0x10", "abc", "", "  ", "--1"]) {
    assert.throws(
      () => parseIntegerOption(raw, "--max-results"),
      /--max-results/,
      `${JSON.stringify(raw)} should be refused`,
    );
  }
});

test("parseIntegerOption rejects unsafe magnitudes and booleans", () => {
  assert.throws(() => parseIntegerOption("99999999999999999999", "--n"), /safe integer/);
  assert.throws(() => parseIntegerOption(true, "--n"), /integer/);
  assert.throws(() => parseIntegerOption({}, "--n"), /integer/);
});

test("parseIntegerOption enforces the minimum bound", () => {
  assert.equal(parseIntegerOption("0", "--window-days", { min: 0 }), 0);
  assert.equal(parseIntegerOption("1", "--min-event-count", { min: 1 }), 1);
  assert.throws(() => parseIntegerOption("0", "--min-event-count", { min: 1 }), />= 1/);
  assert.throws(() => parseIntegerOption("-5", "--max-results", { min: 1 }), />= 1/);
});

test("parseFloatOption accepts decimal, fraction, negative and exponent forms", () => {
  assert.equal(parseFloatOption("0.9", "--utility-score"), 0.9);
  assert.equal(parseFloatOption("-1", "--utility-score"), -1);
  assert.equal(parseFloatOption(".5", "--utility-score"), 0.5);
  assert.equal(parseFloatOption("1e-2", "--utility-score"), 0.01);
  assert.equal(parseFloatOption("0.35", "--max-weight-magnitude"), 0.35);
});

test("parseFloatOption rejects the shapes parseFloat used to truncate", () => {
  for (const raw of ["0.9junk", "0.9 junk", "1e2x", "0x1p4", "abc", "", "NaN", "Infinity", "-Infinity"]) {
    assert.throws(
      () => parseFloatOption(raw, "--utility-score"),
      /--utility-score/,
      `${JSON.stringify(raw)} should be refused`,
    );
  }
});

test("parseFloatOption refuses overflow to Infinity", () => {
  assert.throws(() => parseFloatOption("1e9999", "--utility-score"), /finite/);
});

test("parseFloatOption enforces min and max bounds", () => {
  assert.equal(parseFloatOption("-1", "--utility-score", { min: -1, max: 1 }), -1);
  assert.equal(parseFloatOption("1", "--utility-score", { min: -1, max: 1 }), 1);
  assert.throws(() => parseFloatOption("-1.5", "--utility-score", { min: -1, max: 1 }), />= -1/);
  assert.throws(() => parseFloatOption("2", "--utility-score", { min: -1, max: 1 }), /<= 1/);
  assert.throws(() => parseFloatOption("-0.1", "--max-weight-magnitude", { min: 0 }), />= 0/);
});

test("absent utility-learn flags keep their documented defaults", () => {
  // the commander defaults ("14", "3", "0.35") are strings; the parsers
  // accept them verbatim so a flag-less run is unchanged
  assert.equal(parseIntegerOption("14", "--window-days", { min: 0 }), 14);
  assert.equal(parseIntegerOption("3", "--min-event-count", { min: 1 }), 3);
  assert.equal(parseFloatOption("0.35", "--max-weight-magnitude", { min: 0 }), 0.35);
});
