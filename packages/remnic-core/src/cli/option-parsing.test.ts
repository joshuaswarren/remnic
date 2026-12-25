import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCountOption, parseFiniteNonNegativeOption } from "./option-parsing.js";

test("parseCountOption takes the fallback when the flag is absent", () => {
  assert.equal(parseCountOption(undefined, 3, "--max-results"), 3);
});

test("parseCountOption accepts plain positive whole numbers", () => {
  assert.equal(parseCountOption("7", 3, "--max-results"), 7);
  assert.equal(parseCountOption(" 12 ", 3, "--max-results"), 12);
});

test("parseCountOption refuses garbage instead of serving the default", () => {
  assert.throws(() => parseCountOption("abc", 3, "--max-results"), /--max-results must be a positive whole number/);
});

test("parseCountOption refuses decimal-and-garbage truncation", () => {
  assert.throws(() => parseCountOption("3.5x", 3, "--max-results"), /positive whole number/);
});

test("parseCountOption refuses zero and negatives", () => {
  assert.throws(() => parseCountOption("0", 3, "--max-results"), /must be at least 1/);
  assert.throws(() => parseCountOption("-5", 3, "--max-results"), /positive whole number/);
});

test("parseFiniteNonNegativeOption takes the fallback when the flag is absent", () => {
  assert.equal(parseFiniteNonNegativeOption(undefined, 0.35, "--max-weight-magnitude"), 0.35);
});

test("parseFiniteNonNegativeOption accepts zero and fractions", () => {
  assert.equal(parseFiniteNonNegativeOption("0", 0.35, "--max-weight-magnitude"), 0);
  assert.equal(parseFiniteNonNegativeOption("0.2", 0.35, "--max-weight-magnitude"), 0.2);
});

test("parseFiniteNonNegativeOption refuses NaN-producing garbage and negatives", () => {
  assert.throws(() => parseFiniteNonNegativeOption("abc", 0.35, "--max-weight-magnitude"), /finite non-negative/);
  assert.throws(() => parseFiniteNonNegativeOption("-1", 0.35, "--max-weight-magnitude"), /finite non-negative/);
});
