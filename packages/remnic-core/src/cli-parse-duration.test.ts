/**
 * `memory transcript --recent` duration parsing refuses malformed input
 * instead of rewriting it.
 *
 * The old `parseDuration` searched for `(\d+)h`/`(\d+)m` anywhere in the
 * token — the "5h" tail of "1.5h" parsed as 5 hours — and fell back to
 * `total || 12`, so "0h", "0m", "90s" and any garbage silently became a
 * 12-hour lookback. The strict parser requires the whole token to match
 * and honors an explicit zero.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { parseDuration } from "./cli.js";

test("parseDuration reads documented shapes in hours", () => {
  assert.equal(parseDuration("12h"), 12);
  assert.equal(parseDuration("30m"), 0.5);
  assert.equal(parseDuration("2h30m"), 2.5);
  assert.equal(parseDuration("90m"), 1.5);
});

test("parseDuration honors an explicit zero lookback", () => {
  // Previously `total || 12` rewrote these to a 12-hour window.
  assert.equal(parseDuration("0h"), 0);
  assert.equal(parseDuration("0m"), 0);
});

test("parseDuration does not read the digit tail of a fractional duration", () => {
  // The loose search matched the "5h" inside "1.5h" and returned 5 hours.
  assert.equal(parseDuration("1.5h"), 1.5);
  assert.equal(parseDuration("0.5h"), 0.5);
});

test("parseDuration refuses tokens it cannot read whole", () => {
  for (const bad of ["", "h", "90s", "12", "abc", "-1h", "1h1h", "2h30x", "1h2h"]) {
    assert.throws(() => parseDuration(bad), /Invalid --recent/, `expected refusal for ${JSON.stringify(bad)}`);
  }
});
