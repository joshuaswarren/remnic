import assert from "node:assert/strict";
import test from "node:test";

import type { MemoryFile, MemoryFrontmatter } from "../types.js";
import { consolidatePreferences } from "./preference-consolidator.js";

function memory(content: string, evidence: Pick<MemoryFrontmatter, "id" | "confidence"> &
  Partial<Pick<MemoryFrontmatter, "category" | "created">>): MemoryFile {
  return {
    path: `${evidence.id}.md`,
    content,
    frontmatter: {
      category: "preference",
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      source: "fixture",
      confidenceTier: "explicit",
      status: "active",
      tags: [],
      ...evidence,
    },
  };
}

test("consolidation retains distinct preferences with the same long prefix", () => {
  const common = "The user prefers a short plain-text checklist with named owners and a review deadline for ";
  assert.ok(common.length > 80);
  const result = consolidatePreferences([
    memory(`${common}database changes.`, { id: "db", confidence: 0.9 }),
    memory(`${common}authentication changes.`, { id: "auth", confidence: 0.8 }),
  ]);
  assert.deepEqual(result.preferences.map((pref) => pref.sourceIds), [["db"], ["auth"]]);
  assert.match(result.recallSection ?? "", /database changes/);
  assert.match(result.recallSection ?? "", /authentication changes/);
});

test("the strongest same-text source survives dedup before the recall cap", () => {
  const text = "The user prefers a written changelog for each release.";
  const weak = memory(text, { id: "weak", confidence: 0.4 });
  const strong = memory(`  ${text.toUpperCase()}  `, { id: "strong", confidence: 0.95 });
  const other = memory("The user prefers a short release demo.", { id: "other", confidence: 0.8 });
  for (const memories of [[weak, other, strong], [strong, other, weak]]) {
    const result = consolidatePreferences(memories, { maxPreferences: 1 });
    assert.deepEqual(result.preferences.map(({ sourceIds, confidence }) => ({ sourceIds, confidence })), [
      { sourceIds: ["strong"], confidence: 0.95 },
    ]);
  }
});

test("duplicate evidence of equal confidence keeps the more recent source", () => {
  const text = "The user prefers Markdown for internal design notes.";
  const result = consolidatePreferences([
    memory(text, { id: "old", confidence: 0.7 }),
    memory(text, { id: "recent", confidence: 0.7, created: "2026-02-01T00:00:00Z" }),
  ]);
  assert.deepEqual(result.preferences.map((pref) => pref.sourceIds), [["recent"]]);
});

test("duplicate recency uses the timestamp, not its spelling", () => {
  const text = "The user prefers Markdown for internal design notes.";
  const newer = memory(text, { id: "new", confidence: 0.7, created: "2026-01-01T00:00:00.500Z" });
  const older = memory(text, { id: "old", confidence: 0.7, created: "2026-01-01T00:00:00Z" });
  const unknown = memory(text, { id: "unknown", confidence: 0.7, created: "invalid" });
  assert.deepEqual(
    consolidatePreferences([newer, older, unknown]).preferences.map((pref) => pref.sourceIds),
    [["new"]],
  );
});

test("unusable candidates do not consume the synthesized recall cap", () => {
  const opening = "The user does not dislike receiving a short plain-text checklist with named owners and a review deadline for ";
  const result = consolidatePreferences([
    memory(`${opening}database changes.`, { id: "db", category: "fact", confidence: 0.99 }),
    memory(`${opening}authentication changes.`, { id: "auth", category: "fact", confidence: 0.98 }),
    memory("The user prefers Markdown for design notes.", { id: "usable", confidence: 0.8 }),
    memory("The user prefers a separate log for build warnings.", { id: "later", confidence: 0.7 }),
  ], { maxPreferences: 1 });
  assert.deepEqual(result.preferences.map((pref) => pref.sourceIds), [["usable"]]);
});

test("stated evidence still wins over a duplicate inferred from a fact", () => {
  const text = "The user prefers concise written updates.";
  const result = consolidatePreferences([
    memory(text, { id: "fact", category: "fact", confidence: 0.95 }),
    memory(text, { id: "stated", category: "correction", confidence: 0.75 }),
  ]);
  assert.deepEqual(result.preferences.map((pref) => [pref.sourceIds[0], pref.category]), [["stated", "correction"]]);
});
