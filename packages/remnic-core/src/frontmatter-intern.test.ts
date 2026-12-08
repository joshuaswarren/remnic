/**
 * Frontmatter string interning at parse time.
 *
 * Enum-like frontmatter values (category/type/source/status/tiers/…) repeat
 * across nearly every record of a corpus. parseFrontmatter now replaces each
 * parsed value with the single shared instance for that value, so N records
 * with the same value share ONE string instead of N copies. The probe helper
 * (`internedFrontmatterValue`) exposes the canonical instance so tests can
 * observe sharing; before interning existed, parsing left the table empty and
 * every record held its own freshly sliced copy.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { internFrontmatterValue, internedFrontmatterValue } from "./frontmatter-intern.js";
import { parseFrontmatter } from "./storage.js";

const RAW_A = [
  "---",
  "id: intern-a",
  "category: fact",
  "type: insight",
  "source: claude",
  "status: active",
  "confidenceTier: high",
  "created: 2026-12-01T00:00:00.000Z",
  "updated: 2026-12-02T00:00:00.000Z",
  "---",
  "",
  "Body A.".repeat(50),
].join("\n");

const RAW_B = RAW_A.replace("intern-a", "intern-b").replace("Body A.", "Body B.");

test("intern: repeated calls share one instance per value", () => {
  const first = internFrontmatterValue("category", "share-me");
  const second = internFrontmatterValue("category", "share-me");
  assert.strictEqual(first, second);
});

test("parse interns enum-like frontmatter values so records share them", () => {
  const a = parseFrontmatter(RAW_A)!.frontmatter;
  const b = parseFrontmatter(RAW_B)!.frontmatter;
  // The parsed value must BE the interned table's canonical instance — i.e.
  // parse-time interning ran, not just two value-equal strings.
  assert.ok(internedFrontmatterValue("category", a.category), "category was interned at parse time");
  assert.strictEqual(a.category, internedFrontmatterValue("category", b.category));
  for (const key of ["type", "source", "status", "confidenceTier"] as const) {
    assert.ok(internedFrontmatterValue(key, String(a[key])), `${key} was interned at parse time`);
  }
  // Unique-ish values are NOT interned: they must not grow the table.
  assert.equal(internedFrontmatterValue("id", "intern-a"), undefined);
  assert.equal(internedFrontmatterValue("created", a.created), undefined);
});

test("intern: per-key table is bounded and never evicts", () => {
  const beyond = `overflow-${Date.now()}`;
  for (let i = 0; i < 520; i++) internFrontmatterValue("type", `cap-${i}`);
  assert.ok(internedFrontmatterValue("type", "cap-0"), "admitted values stay shared");
  internFrontmatterValue("type", beyond);
  assert.equal(internedFrontmatterValue("type", beyond), undefined, "values beyond the cap are not admitted");
});
