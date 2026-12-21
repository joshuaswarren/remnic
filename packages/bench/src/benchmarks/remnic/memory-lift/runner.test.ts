import assert from "node:assert/strict";
import test from "node:test";
import type { EngramAccessRecallResponse } from "@remnic/core";
import { questions } from "./fixture.js";
import { evaluateLift } from "./gate.js";
import { recallEvidence, runMemoryLift } from "./runner.js";

test("Rule 8: the same gate accepts measured lift and rejects identical answers", async () => {
  const result = await runMemoryLift(true);
  assert.ok(result.pass);
  assert.ok(result.recallPassRate > result.plainPassRate);
  assert.equal(result.activeOnlyPassRate, 1);
  assert.equal(result.recallPassRate, result.activeOnlyPassRate);
  assert.ok("gate_caught" in result && result.gate_caught);
  assert.ok(result.cases.some(row => row.plainCorrect && row.recallCorrect));
});

test("neither a missing case nor a duplicate can inflate the paired score", () => {
  const pairs = questions.map(({ subject, answer }) => ({ subject, recall: answer, plain: answer, activeOnly: answer }));
  assert.throws(() => evaluateLift(pairs.slice(1)), /Incomplete/);
  assert.throws(() => evaluateLift([...pairs.slice(1), pairs[1]]), /duplicate/);
});

test("answers without their true source and scope cannot count as a pass", () => {
  const page = { id: "m1", path: "facts/m1.md", source: "runbook", scope: "default", body: "Atlas", retired: false };
  const corpus = new Map([[page.id, page]]);
  const row = { ...page, content: page.body, preview: page.body, tags: [], category: "fact", status: "active" };
  const base: EngramAccessRecallResponse = {
    query: "Atlas", namespace: page.scope, context: page.body, count: 1, memoryIds: [page.id], results: [row],
    disclosure: "section", fallbackUsed: true, sourcesUsed: ["local_fts5"],
  };
  assert.deepEqual(recallEvidence(base, corpus), ["Atlas"]);
  for (const invalid of [{ source: "" }, { source: "other" }, { scope: undefined }, { scope: "other" }]) {
    assert.throws(() => recallEvidence({ ...base, results: [{ ...row, ...invalid }] }, corpus), /Unverified/);
  }
  assert.throws(() => recallEvidence({ ...base, count: 0, results: [] }, corpus), /Incomplete/);
});
