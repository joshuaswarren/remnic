import assert from "node:assert/strict";
import test from "node:test";

import { isPreferenceEvidence } from "./preference-consolidator.js";
import type { MemoryFile } from "../types.js";

// Parse the raw fixture value at the boundary: a number flows through as
// the domain type; anything else becomes undefined, which the gate refuses.
function parseConfidence(value: unknown): number | undefined {
  // SAFETY: the fixture contract is that only finite numbers represent
  // confidence; every other probe value (NaN via Number.NaN, undefined,
  // strings) must reach the gate as absent, exactly the refusal path under
  // test.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return typeof value === "number" ? value : undefined;
}

function memory(confidence: unknown): MemoryFile {
  const parsed = parseConfidence(confidence);
  return {
    path: "p.md",
    content: "The user prefers thorough answers with the reasoning shown inline.",
    frontmatter: {
      // SAFETY: MemoryFrontmatter requires id/created/updated/source strings
      // and a numeric confidence; this test fixture fills only the members
      // isPreferenceEvidence reads, so the narrowing is the fixture's own
      // completeness contract, not a runtime claim.
      category: "preference",
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      confidence: parsed,
    } as MemoryFile["frontmatter"],
  };
}

test("a NaN-confidence preference is refused instead of passing the gate", () => {
  assert.equal(isPreferenceEvidence(memory(Number.NaN)), false);
});

test("a missing confidence is still refused (existing contract)", () => {
  const entry = memory(undefined);
  assert.equal(isPreferenceEvidence(entry), false);
});

test("a finite confidence below the floor is refused", () => {
  assert.equal(isPreferenceEvidence(memory(0.1)), false);
});

test("a finite confidence at or above the floor passes", () => {
  assert.equal(isPreferenceEvidence(memory(0.3)), true);
  assert.equal(isPreferenceEvidence(memory(0.9)), true);
});
