import assert from "node:assert/strict";
import test from "node:test";

import { isPreferenceEvidence } from "./preference-consolidator.js";
import type { MemoryFile } from "../types.js";

// The fixture's frontmatter, parsed at its boundary: the gate under test
// reads category/created/updated/confidence off this shape, and the probes
// need confidence as every kind of raw value the storage parser can deliver
// (NaN from a stored `confidence: high`, undefined from a missing field,
// finite numbers below and above the floor). Note Number.isFinite is what
// separates NaN from a real number here - typeof NaN is "number", so the
// NaN case genuinely reaches the gate as a number.
function frontmatterWith(confidence: number | undefined): MemoryFile["frontmatter"] {
  // SAFETY: MemoryFrontmatter requires id/created/updated/source strings and
  // a numeric confidence; this fixture fills exactly the members
  // isPreferenceEvidence reads, so the narrowing states the fixture's own
  // completeness contract rather than a runtime claim.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
  return {
    category: "preference",
    created: "2026-01-01T00:00:00Z",
    updated: "2026-01-01T00:00:00Z",
    confidence,
    id: "p.md",
    source: "test",
  } as MemoryFile["frontmatter"];
}

function memory(confidence: number | undefined): MemoryFile {
  return {
    path: "p.md",
    content: "The user prefers thorough answers with the reasoning shown inline.",
    frontmatter: frontmatterWith(confidence),
  };
}

test("a stored `confidence: high` arrives as NaN and takes the 0.8 default", () => {
  // storage.ts derives confidence as parseFloat(fm.confidence ?? "0.8"):
  // the stored form "high" parses to NaN, and per that file's rule a
  // non-finite confidence behaves as an absent one (0.8), so the memory
  // stays in recall at the default instead of being dropped.
  assert.equal(isPreferenceEvidence(memory(Number.NaN)), true);
});

test("a missing confidence defaults to 0.8 and passes the gate", () => {
  assert.equal(isPreferenceEvidence(memory(undefined)), true);
});

test("a finite confidence below the floor is refused", () => {
  assert.equal(isPreferenceEvidence(memory(0.1)), false);
});

test("a finite confidence at or above the floor passes", () => {
  assert.equal(isPreferenceEvidence(memory(0.3)), true);
  assert.equal(isPreferenceEvidence(memory(0.9)), true);
});
