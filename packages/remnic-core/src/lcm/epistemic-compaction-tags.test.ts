import assert from "node:assert/strict";
import test from "node:test";

import {
  detectEpistemicQualifiers,
  preserveEpistemicQualifiersInCompaction,
} from "./epistemic-compaction-tags.js";

test("detectEpistemicQualifiers finds provisional and tentative markers", () => {
  const ids = detectEpistemicQualifiers("This is a provisional draft, tentatively approved.");
  assert.deepEqual(ids.sort(), ["draft", "provisional", "tentative"]);
});

test("preserveEpistemicQualifiersInCompaction appends missing epistemic tags", () => {
  const out = preserveEpistemicQualifiersInCompaction("Summary fact only.", [
    "[user] Data is provisional and unverified.",
  ]);
  assert.match(out, /\[epistemic:provisional\]/);
  assert.match(out, /\[epistemic:unverified\]/);
  assert.match(out, /\[\/epistemic-preservation\]/);
});

test("preserveEpistemicQualifiersInCompaction keeps existing summary tags", () => {
  const out = preserveEpistemicQualifiersInCompaction(
    "Already tagged.\n\n[epistemic:draft]\n[/epistemic-preservation]",
    ["draft plan from source"],
  );
  assert.equal((out.match(/\[epistemic:draft\]/g) ?? []).length, 1);
});