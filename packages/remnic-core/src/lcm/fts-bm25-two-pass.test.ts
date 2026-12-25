import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSecondPassFtsQuery,
  extractRareNonQueryTermsFromHitBodies,
  mergeTwoPassRankedResults,
} from "./fts-bm25-two-pass.js";

const STOP = new Set(["the", "and"]);

test("extractRareNonQueryTermsFromHitBodies keeps single-doc terms outside the query", () => {
  const bodies = [
    "alpha rocket launch telemetry",
    "beta rocket staging orbit",
    "gamma unrelated satellite pass",
    "delta unrelated ground station",
  ];
  const query = new Set(["rocket"]);
  const terms = extractRareNonQueryTermsFromHitBodies(bodies, query, STOP, { maxTerms: 4 });
  assert.ok(terms.includes("telemetry") || terms.includes("staging"));
  assert.equal(terms.includes("rocket"), false);
});

test("a query word written with a combining accent is not mined as an expansion term", () => {
  const word = "cafe\u0301teria";
  const terms = extractRareNonQueryTermsFromHitBodies([`${word} closed`], new Set([word]), STOP);
  assert.deepEqual(terms, ["closed"]);
});

test("buildSecondPassFtsQuery quotes expansion tokens with OR logic", () => {
  assert.equal(buildSecondPassFtsQuery(["telemetry", "staging"]), '"telemetry" OR "staging"');
});

test("mergeTwoPassRankedResults dedupes and prefers first-pass ordering", () => {
  const first = [
    { session_id: "s1", turn_index: 1, rank: -4 },
    { session_id: "s1", turn_index: 2, rank: -3 },
  ];
  const second = [
    { session_id: "s1", turn_index: 3, rank: -2 },
    { session_id: "s1", turn_index: 1, rank: -1 },
  ];
  const merged = mergeTwoPassRankedResults(first, second, 3);
  assert.deepEqual(
    merged.map((r) => r.turn_index),
    [1, 2, 3],
  );
});