import assert from "node:assert/strict";
import test from "node:test";

import { withReliableClaims } from "./entity-claim-confidence.js";
import type { EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import { entityMentionEpoch } from "./entity-mention-epoch.js";

const ENTRY: EntityMentionIndexEntry = {
  canonicalId: "project-orion",
  name: "Project Orion",
  type: "project",
  aliases: [],
  summary: "summary",
  facts: ["fact"],
  timelineFacts: ["fact"],
  structuredSections: [],
  timeline: [],
  relationships: [{ target: "Alice", label: "led by" }],
  activity: [],
  factCount: 1,
  memorySnippets: ["weak", "strong", "legacy"],
  memorySnippetOrigins: ["user", "import", undefined],
  memorySnippetConfidences: [0.2, 0.9, 0.5],
  nativeChunks: [{ chunkId: "c", title: "Project Orion", sourceKind: "identity", sourcePath: "IDENTITY.md", snippet: "doc" }],
};

test("dropping a snippet keeps the survivors' origins and confidences aligned", () => {
  const { entry, abstained } = withReliableClaims(ENTRY);
  assert.equal(abstained, false);
  assert.deepEqual(entry.memorySnippets, ["strong", "legacy"]);
  assert.deepEqual(entry.memorySnippetOrigins, ["import", undefined]);
  assert.deepEqual(entry.memorySnippetConfidences, [0.9, 0.5]);
  assert.deepEqual(entry.nativeChunks, ENTRY.nativeChunks);
});

test("abstaining removes every claim, native chunks included", () => {
  const { entry, abstained } = withReliableClaims({ ...ENTRY, memorySnippetConfidences: [0.1, 0.2, 0.3] });
  assert.equal(abstained, true);
  assert.equal(entry.name, "Project Orion");
  assert.equal(entry.summary, undefined);
  for (const key of ["memorySnippets", "memorySnippetConfidences", "nativeChunks", "facts", "timelineFacts", "relationships"] as const) {
    assert.deepEqual(entry[key], [], key);
  }
});

test("an entity with no linked memories is left alone", () => {
  const native = { ...ENTRY, memorySnippets: [], memorySnippetOrigins: undefined, memorySnippetConfidences: undefined };
  assert.deepEqual(withReliableClaims(native), { entry: native, abstained: false });
});

test("the mention epoch moves only when a linked memory crosses the reliability line", () => {
  const linked = { entityRef: "project-orion", confidence: 0.9 };
  // 0.9 stated: one failure gives 0.6 (still reliable), four give 0.3.
  assert.equal(entityMentionEpoch.neutral(linked, { ...linked, mw_fail: 1 }), true);
  assert.equal(entityMentionEpoch.neutral(linked, { ...linked, mw_fail: 4 }), false);
  assert.equal(entityMentionEpoch.neutral({ ...linked, mw_fail: 4 }, linked), false);
  assert.equal(entityMentionEpoch.neutral({ confidence: 0.9 }, { confidence: 0.1 }), true, "not linked to an entity");
});
