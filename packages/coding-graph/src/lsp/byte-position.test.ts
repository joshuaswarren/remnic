/**
 * positionToByteOffset boundary tests: LSP ranges arrive as raw JSON —
 * negative, fractional or non-finite lines must clamp to a real line
 * (the way utf16ToByte floors `<= 0` to byte 0), never index lineStarts
 * out of range and hand `undefined` back typed as a byte offset.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildLineOffsetMap, positionToByteOffset } from "./byte-position.js";

const CONTENT = "line0\nline1\nline2";
const MAP = buildLineOffsetMap(CONTENT);

test("positionToByteOffset: negative line clamps to line 0", () => {
  // line -3 used to index lineStarts[-3] -> undefined byte offset.
  assert.equal(positionToByteOffset(CONTENT, { line: -3, character: 2 }, MAP), 2);
});

test("positionToByteOffset: non-finite line clamps to a valid line", () => {
  assert.equal(positionToByteOffset(CONTENT, { line: Number.NaN, character: 1 }, MAP), 1);
  assert.equal(positionToByteOffset(CONTENT, { line: Number.POSITIVE_INFINITY, character: 0 }, MAP), 12);
});

test("positionToByteOffset: fractional line floors instead of missing", () => {
  // line 1.9 used to index lineStarts[1.9] -> undefined; it belongs on line 1.
  assert.equal(positionToByteOffset(CONTENT, { line: 1.9, character: 0 }, MAP), 6);
});

test("positionToByteOffset: line past EOF still clamps to the last line", () => {
  assert.equal(positionToByteOffset(CONTENT, { line: 99, character: 0 }, MAP), 12);
});

test("positionToByteOffset: negative and non-finite character clamp to the line start", () => {
  assert.equal(positionToByteOffset(CONTENT, { line: 1, character: -4 }, MAP), 6);
  assert.equal(positionToByteOffset(CONTENT, { line: 1, character: Number.NaN }, MAP), 6);
});

test("positionToByteOffset: character walk stops at the clamped line's terminator", () => {
  // {line:-1} clamps to line 0 ("function a() {}", 15 bytes). character 25
  // used to keep walking across the \n and return byte 25 — inside
  // `function b`, which could persist a wrong CALLS edge. The walk must
  // stop at the terminator so the offset stays inside the clamped line.
  const TWO = "function a() {}\nfunction b() {}";
  assert.equal(positionToByteOffset(TWO, { line: -1, character: 25 }, buildLineOffsetMap(TWO)), 15);
  // Same discipline on CRLF: stop at the CR instead of walking into "cd".
  const CRLF = "ab\r\ncd";
  assert.equal(positionToByteOffset(CRLF, { line: 0, character: 9 }, buildLineOffsetMap(CRLF)), 2);
});

test("positionToByteOffset: valid positions are unchanged", () => {
  assert.equal(positionToByteOffset(CONTENT, { line: 2, character: 3 }, MAP), 15);
});
