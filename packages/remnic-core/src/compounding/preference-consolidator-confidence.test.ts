import assert from "node:assert/strict";
import test from "node:test";

import { isPreferenceEvidence } from "./preference-consolidator.js";
import type { MemoryFile } from "../types.js";

// The fixture's frontmatter, parsed at its boundary: the gate under test
// reads category/created/updated/confidence off this shape, and the refusal
// probes need confidence to arrive as every kind of raw value the parser
// could emit (NaN from a bad YAML float, absent from a missing field,
// finite numbers below and above the floor).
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

test("a NaN-confidence preference is refused instead of passing the gate", () => {
  assert.equal(isPreferenceEvidence(memory(Number.NaN)), false);
});

test("a missing confidence is still refused (existing contract)", () => {
  assert.equal(isPreferenceEvidence(memory(undefined)), false);
});

test("a finite confidence below the floor is refused", () => {
  assert.equal(isPreferenceEvidence(memory(0.1)), false);
});

test("a finite confidence at or above the floor passes", () => {
  assert.equal(isPreferenceEvidence(memory(0.3)), true);
  assert.equal(isPreferenceEvidence(memory(0.9)), true);
});
