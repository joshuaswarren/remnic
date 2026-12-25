import assert from "node:assert/strict";
import test from "node:test";

import { isPreferenceEvidence } from "./preference-consolidator.js";
import type { MemoryFile } from "../types.js";

function memory(confidence: unknown): MemoryFile {
  return {
    path: "p.md",
    content: "The user prefers thorough answers with the reasoning shown inline.",
    frontmatter: {
      category: "preference",
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      confidence,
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
