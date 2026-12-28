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

test("bounded expansion matches a full sort for competing terms and the large-limit path", () => {
  const identifiers = Array.from({ length: 96 }, (_, i) => {
    const number = String((i * 37) % 96).padStart(2, "0");
    return `trace${number}${"x".repeat(i % 4)}`;
  });
  const docs = [
    ["launch", "sharedidentifier", ...identifiers.slice(0, 48), identifiers[0]!],
    ["sharedidentifier", "the", ...identifiers.slice(48), "résumééé", "调度配置路径状态"],
    ["unusuallylonglastterm", "and"],
  ];
  const bodies = docs.map((doc) => doc.join(" / "));
  const query = new Set(["launch"]);
  const reference = [...new Set(docs.flat())]
    .filter((word) => !query.has(word) && !STOP.has(word) &&
      docs.filter((doc) => doc.includes(word)).length === 1)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const maxTerms of [1, 2, 8, 32, 33, 256]) {
    assert.deepEqual(
      extractRareNonQueryTermsFromHitBodies(bodies, query, STOP, { maxTerms }),
      reference.slice(0, maxTerms),
      `maxTerms=${maxTerms}`,
    );
  }
  assert.deepEqual(extractRareNonQueryTermsFromHitBodies(bodies, query, STOP), reference.slice(0, 8));
});

test("bounded expansion retains first occurrence for Unicode collation ties", () => {
  const first = "éa\u0301xyz";
  const second = "e\u0301áxyz";
  assert.equal(first.length, second.length);
  assert.equal(first.localeCompare(second), 0);
  for (const [a, b] of [[first, second], [second, first]]) {
    const bodies = [`short ${a} ${b}`];
    assert.deepEqual(extractRareNonQueryTermsFromHitBodies(bodies, new Set(), STOP, { maxTerms: 1 }), [a]);
    assert.deepEqual(extractRareNonQueryTermsFromHitBodies(bodies, new Set(), STOP, { maxTerms: 2 }), [a, b]);
  }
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