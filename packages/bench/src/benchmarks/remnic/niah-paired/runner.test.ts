/**
 * niah-paired runner tests — Workbook #239.
 *
 * Pins the paired design: the two orientations differ only at the needle
 * line; the summary computes per-orientation accuracy plus the
 * discordant-pair split; a scripted responder proves the runner scores
 * and aggregates without touching a real model.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { lintKeyBeforeValueLayout } from "@remnic/core";

import type { BenchResponder } from "../../../adapters/types.js";
import { BenchmarkRunBlockedError } from "../../../benchmark-run-blocked-error.js";
import {
  buildNiahCase,
  buildNiahGrid,
  needleLine,
  renderNiahDocument,
  scoreNiahResponse,
  summarizeNiahPairs,
} from "./fixture.js";
import { niahPairedDefinition, runNiahPairedBenchmark, type NiahPairedRunOptions } from "./runner.js";

function responder(answer: (question: string, doc: string) => string): BenchResponder {
  return {
    async respond(question, recalledText) {
      return {
        text: answer(question, recalledText),
        tokens: { input: 10, output: 5 },
        latencyMs: 0.1,
        model: "scripted",
      };
    },
    identity: () => "scripted-responder",
  };
}

function optionsFor(responder_: BenchResponder | undefined): NiahPairedRunOptions {
  return {
    benchmark: niahPairedDefinition,
    mode: "quick",
    adapterMode: "direct",
    system: responder_ === undefined ? {} : { responder: responder_ },
  };
}

test("fixture: reversed needle puts the value before its key", () => {
  const c = buildNiahCase("n0000", { fillers: 10, depth: 0.5, seed: 0 });
  const fwd = renderNiahDocument(c, "forward");
  const rev = renderNiahDocument(c, "reversed");
  assert.ok(fwd.indexOf(c.key) < fwd.indexOf(c.value));
  assert.ok(rev.indexOf(c.value) < rev.indexOf(c.key));
});

test("fixture: pair members differ only at the needle line", () => {
  const c = buildNiahCase("n0001", { fillers: 12, depth: 0.4, seed: 3 });
  const fwd = renderNiahDocument(c, "forward").split("\n");
  const rev = renderNiahDocument(c, "reversed").split("\n");
  const diffs = fwd.map((l, i) => (l === rev[i] ? -1 : i)).filter((i) => i >= 0);
  // +2: header + blank line precede the memory lines
  assert.deepEqual(diffs, [c.index + 2]);
  assert.ok(new Set(c.distractors.map((d) => d.ordering)).size === 2);
});

test("fixture: the KBV lint accepts the forward needle and flags the reversed one", () => {
  const c = buildNiahCase("n0002", { fillers: 6, depth: 0.5, seed: 1 });
  const entry = { key: c.key, value: c.value };
  const fwdViolations = lintKeyBeforeValueLayout(renderNiahDocument(c, "forward").split("\n"), [entry]);
  const revViolations = lintKeyBeforeValueLayout(renderNiahDocument(c, "reversed").split("\n"), [entry]);
  assert.deepEqual(fwdViolations, []);
  assert.equal(revViolations.length, 1);
  assert.equal(revViolations[0].kind, "value-before-key");
});

test("fixture: grid is paired and deterministic", () => {
  const g1 = buildNiahGrid({ cases: 4, fillers: 6, depths: [0.5], seed: 7 });
  const g2 = buildNiahGrid({ cases: 4, fillers: 6, depths: [0.5], seed: 7 });
  assert.deepEqual(g1, g2);
  assert.equal(g1.length, 8);
  for (const id of new Set(g1.map((r) => r.caseId))) {
    assert.equal(g1.filter((r) => r.caseId === id).length, 2);
  }
});

test("scorer: exact-token match", () => {
  assert.ok(scoreNiahResponse("The code is 048291.", "048291"));
  assert.ok(!scoreNiahResponse("0482917", "048291"));
  assert.ok(!scoreNiahResponse("048292", "048291"));
  assert.ok(!scoreNiahResponse("048291 or 048292", "048291"));
});

test("fixture: needleLine renders both clause orders", () => {
  assert.equal(needleLine("agent-X", "123456", "forward"), "- The verification code for agent-X is 123456.");
  assert.equal(needleLine("agent-X", "123456", "reversed"), "- 123456 is the verification code for agent-X.");
  // SAFETY: Deliberately invalid host input exercises the runtime ordering guard.
  assert.throws(() => needleLine("k", "v", "sideways" as never), /unknown ordering/);
});

test("summarizeNiahPairs: pair counts, accuracy, and the reversal gap", () => {
  const rows = [
    { caseId: "a", ordering: "forward", correct: true },
    { caseId: "a", ordering: "reversed", correct: false },
    { caseId: "b", ordering: "forward", correct: false },
    { caseId: "b", ordering: "reversed", correct: true },
    { caseId: "c", ordering: "forward", correct: false },
    { caseId: "c", ordering: "reversed", correct: false },
    { caseId: "d", ordering: "forward", correct: true },
    { caseId: "d", ordering: "reversed", correct: true },
  ] satisfies Parameters<typeof summarizeNiahPairs>[0];
  const s = summarizeNiahPairs(rows);
  assert.equal(s.pairs, 4);
  assert.equal(s.bothCorrect, 1);
  assert.equal(s.forwardOnly, 1);
  assert.equal(s.reversedOnly, 1);
  assert.equal(s.neither, 1);
  assert.equal(s.discordant, 2);
  assert.equal(s.accuracy.forward, 0.5);
  assert.equal(s.accuracy.reversed, 0.5);
  assert.equal(s.reversalGap, 0);
});

test("runner: infrastructure-blocked without a responder", async () => {
  await assert.rejects(
    runNiahPairedBenchmark(optionsFor(undefined)),
    (error) => error instanceof BenchmarkRunBlockedError
  );
});

test("runner: rejects a limit that splits a forward/reversed pair", async () => {
  await assert.rejects(
    runNiahPairedBenchmark({ ...optionsFor(responder(() => "unknown")), limit: 3 }),
    /positive even integer/
  );
});

test("runner: rejects unsupported full-mode iteration counts", async () => {
  await assert.rejects(
    runNiahPairedBenchmark({ ...optionsFor(responder(() => "unknown")), mode: "full", iterations: 2 }),
    /one iteration/
  );
});

test("runner: scripted responder yields paired tasks and gap aggregates", async () => {
  // Answers correctly iff the needle is forward — the model-side deficit.
  const r = responder((_q, doc) => {
    const m = doc.match(/- The verification code for (agent-\w+) is (\d{6})\./);
    return m ? `The code is ${m[2]}.` : "I don't know.";
  });
  const result = await runNiahPairedBenchmark(optionsFor(r));

  assert.equal(result.results.tasks.length, 8); // quick: 4 cases x 2 orderings
  const aggregates = result.results.aggregates;
  assert.equal(aggregates.correct?.mean, 0.5);
  assert.equal(aggregates.forward_correct?.mean, 1);
  assert.equal(aggregates.reversed_correct?.mean, 0);
  assert.equal(aggregates.reversal_gap?.mean, 1);
  assert.equal(aggregates.pairs_forward_only?.mean, 4);
  assert.equal(aggregates.pairs_discordant?.mean, 4);
  assert.equal(aggregates.pairs_both_correct?.mean, 0);
  for (const task of result.results.tasks) {
    const isForward = task.taskId.endsWith(":forward");
    assert.equal(task.scores.correct, isForward ? 1 : 0, task.taskId);
    assert.equal(task.expected.length, 6);
  }
});

test("runner: a model with no orientation bias scores gap zero", async () => {
  // Always correct: grep the document for the answer regardless of order.
  const r = responder((question, doc) => {
    const keyMatch = question.match(/code for (agent-\w+)/);
    if (!keyMatch) return "?";
    const v =
      doc.match(new RegExp(`${keyMatch[1]} is (\\d{6})`)) ??
      doc.match(new RegExp(`(\\d{6}) is the verification code for ${keyMatch[1]}`));
    return v ? v[1] : "unknown";
  });
  const result = await runNiahPairedBenchmark(optionsFor(r));
  assert.equal(result.results.aggregates.reversal_gap?.mean, 0);
  assert.equal(result.results.aggregates.pairs_both_correct?.mean, 4);
});
