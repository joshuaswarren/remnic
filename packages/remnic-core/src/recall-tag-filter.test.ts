import assert from "node:assert/strict";
import { test } from "node:test";

import { applyTagFilter, evaluateTagFilter, normalizeTags, parseTagMatch } from "./recall-tag-filter.js";

test("parseTagMatch passes through the two valid modes and trims around them", () => {
  assert.equal(parseTagMatch("any"), "any");
  assert.equal(parseTagMatch("all"), "all");
  assert.equal(parseTagMatch("  all  "), "all");
});

test("parseTagMatch leaves nothing given, and refuses to default a bad value", () => {
  assert.equal(parseTagMatch(undefined), undefined);
  assert.equal(parseTagMatch(null), undefined);
  assert.equal(parseTagMatch("   "), undefined); // blank after trim is "not asked"
  assert.throws(() => parseTagMatch("sometimes"), /invalid tagMatch value: sometimes/);
  assert.throws(() => parseTagMatch(42), /tagMatch must be a string/);
  assert.throws(() => parseTagMatch(true), /tagMatch must be a string/);
});

test("normalizeTags keeps trimmed string entries, drops the rest, dedupes", () => {
  // SAFETY: the `as never` entries deliberately feed non-string values so the
  // test can check they are dropped at runtime.
  assert.deepEqual(normalizeTags([" a ", "b", "a", "", 42 as never, null as never]), ["a", "b"]);
  assert.equal(normalizeTags("not-an-array"), undefined);
  assert.equal(normalizeTags(undefined), undefined);
  assert.equal(normalizeTags(["", "   "]), undefined); // nothing usable -> no filter
});

test("no filter admits everything, in both modes and with empty tag lists", () => {
  for (const filter of [
    { tags: undefined, tagMatch: undefined },
    { tags: [], tagMatch: "any" as const },
    { tags: [], tagMatch: "all" as const },
  ]) {
    assert.deepEqual(evaluateTagFilter(undefined, filter), { admitted: true });
    assert.deepEqual(evaluateTagFilter(["anything"], filter), { admitted: true });
  }
});

test("any mode (the default) admits on one hit; all mode demands every tag", () => {
  const candidate = ["infra", "macos"];
  assert.deepEqual(evaluateTagFilter(candidate, { tags: ["macos", "notes"], tagMatch: undefined }), {
    admitted: true,
  }); // tagMatch left out behaves as any
  assert.deepEqual(evaluateTagFilter(candidate, { tags: ["macos", "notes"], tagMatch: "any" }), {
    admitted: true,
  });
  assert.deepEqual(evaluateTagFilter(candidate, { tags: ["macos", "notes"], tagMatch: "all" }), {
    admitted: false,
  });
  assert.deepEqual(evaluateTagFilter(candidate, { tags: ["infra", "macos"], tagMatch: "all" }), {
    admitted: true,
  });
  assert.deepEqual(evaluateTagFilter(undefined, { tags: ["infra"], tagMatch: "any" }), {
    admitted: false,
  }); // a result without tags admits nothing
});

test("tag comparison is case-sensitive exact match, the form storage uses", () => {
  assert.deepEqual(evaluateTagFilter(["pnpm"], { tags: ["Pnpm"], tagMatch: "any" }), {
    admitted: false,
  });
  assert.deepEqual(evaluateTagFilter(["PNPM"], { tags: ["PNPM"], tagMatch: "all" }), {
    admitted: true,
  });
});

test("applyTagFilter with no filter returns the original array and no trace", () => {
  const results = [{ tags: ["a"] }, { tags: [] }];
  const got = applyTagFilter(results, { tags: undefined, tagMatch: "any" });
  assert.equal(got.results, results); // same array, not a copy
  assert.equal(got.trace, null);
});

test("applyTagFilter filters in order and traces considered vs admitted", () => {
  const results = [{ tags: ["macos"] }, { tags: ["linux"] }, { tags: ["macos", "setup"] }, { tags: [] }];
  const got = applyTagFilter(results, { tags: ["macos"], tagMatch: "any" });
  assert.deepEqual(got.results, [results[0], results[2]]);
  assert.deepEqual(got.trace, {
    name: "tag-filter",
    considered: 4,
    admitted: 2,
    reason: "tags=macos match=any",
  });
});

test("the trace names the all mode too", () => {
  const got = applyTagFilter([{ tags: ["a", "b"] }], { tags: ["a", "b"], tagMatch: "all" });
  assert.equal(got.trace?.reason, "tags=a,b match=all");
  assert.equal(got.trace?.admitted, 1);
});
