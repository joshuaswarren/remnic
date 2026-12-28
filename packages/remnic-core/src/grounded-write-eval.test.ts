import assert from "node:assert/strict";
import test from "node:test";

import type { JsonValue } from "./grounded-write-contract.js";
import {
  type CrossFamilyJudge,
  type WriteEvalAxes,
  type WriteEvalCase,
  type WriterCandidate,
  dominates,
  runGroundedWriteEval,
} from "./grounded-write-eval.js";

const TURN = "User: I prefer dark mode in every editor. Assistant: Noted.";

const CASES: WriteEvalCase[] = [
  { id: "emit-1", currentTurn: TURN, gold: "emit" },
  { id: "abstain-1", currentTurn: "User: lol nice. Assistant: :)", gold: "abstain" },
];

const judge: CrossFamilyJudge = {
  name: "judge-glm",
  family: "glm",
  score: (req) => ({ quality: req.write.content.includes("dark mode") ? 0.9 : 0.4 }),
};

function goodWrite(overrides: Record<string, JsonValue> = {}): string {
  return JSON.stringify({
    memories: [
      {
        category: "preference",
        content: "User prefers dark mode",
        entityRef: "",
        confidence: 0.9,
        quote: "I prefer dark mode in every editor",
        ...overrides,
      },
    ],
  });
}

const goodWriter: WriterCandidate = {
  name: "writer-4b",
  family: "qwen",
  write: (input) => (input.currentTurn.includes("dark mode") ? goodWrite() : '{"memories": []}'),
};

// ---------------------------------------------------------------------------
// Axes
// ---------------------------------------------------------------------------

test("a conforming writer scores 1.0 on contract axes and gets judged", async () => {
  const report = await runGroundedWriteEval({
    cases: CASES,
    candidates: [goodWriter],
    judge,
    now: (() => {
      let t = 0;
      return () => {
        t += 5;
        return t;
      };
    })(),
  });
  const r = report.candidates[0];
  assert.equal(r.axes.conformance, 1);
  assert.equal(r.axes.groundedness, 1);
  assert.equal(r.axes.abstentionCalibration, 1);
  assert.equal(r.axes.judgedQuality, 0.9);
  assert.equal(r.axes.meanLatencyMs, 5);
  assert.equal(r.crossFamily, true);
  assert.equal(report.judge.family, "glm");
});

test("ungrounded quotes and bad schema drop their axes independently", async () => {
  const sloppy: WriterCandidate = {
    name: "writer-sloppy",
    family: "qwen",
    write: () =>
      JSON.stringify({
        memories: [
          { category: "preference", content: "x", entityRef: "", confidence: 0.9, quote: "invented" },
          { category: "preference", content: "y", entityRef: "", confidence: 0.9 },
        ],
      }),
  };
  const report = await runGroundedWriteEval({ cases: [CASES[0]], candidates: [sloppy], judge });
  const r = report.candidates[0];
  assert.equal(r.attemptedWrites, 2);
  assert.equal(r.axes.conformance, 0.5); // one write missing a field
  assert.equal(r.axes.groundedness, 0); // neither quote is verbatim in the turn
  assert.equal(r.acceptedWrites, 0);
  assert.equal(r.axes.abstentionCalibration, 0); // gold was emit, nothing accepted
});

test("an always-abstaining writer is perfectly calibrated on abstain golds but unjudged", async () => {
  const abstainer: WriterCandidate = {
    name: "writer-abstains",
    write: () => '{"memories": []}',
  };
  const report = await runGroundedWriteEval({
    cases: [CASES[1]],
    candidates: [abstainer],
    judge,
  });
  const r = report.candidates[0];
  assert.equal(r.abstained, 1);
  assert.equal(r.axes.abstentionCalibration, 1);
  assert.equal(r.axes.judgedQuality, 0);
  // No writes attempted means no conformance or grounding demonstrated — the
  // axes must not score vacuously, or an always-abstain writer wins the
  // frontier on axes it never exercised.
  assert.equal(r.axes.conformance, 0);
  assert.equal(r.axes.groundedness, 0);
  assert.equal(r.crossFamily, false); // no family declared
});

test("throwing writers count as invalid responses without crashing the eval", async () => {
  const thrower: WriterCandidate = {
    name: "writer-throws",
    write: () => {
      throw new Error("boom");
    },
  };
  const report = await runGroundedWriteEval({ cases: CASES, candidates: [thrower], judge });
  const r = report.candidates[0];
  assert.equal(r.invalidResponses, 2);
  assert.equal(r.axes.conformance, 0);
  assert.equal(r.axes.abstentionCalibration, 0);
});

test("a BOM- or NBSP-prefixed answer parses instead of crashing the run", async () => {
  const bomWriter: WriterCandidate = {
    name: "writer-bom",
    family: "qwen",
    write: (input) =>
      input.currentTurn.includes("dark mode") ? `\uFEFF${goodWrite()}` : `\u00A0{"memories": []}`,
  };
  const report = await runGroundedWriteEval({ cases: CASES, candidates: [bomWriter], judge });
  const r = report.candidates[0];
  assert.equal(r.invalidResponses, 0);
  assert.equal(r.axes.conformance, 1);
});

// ---------------------------------------------------------------------------
// Pareto
// ---------------------------------------------------------------------------

test("dominates requires no-worse on every axis and strictly better on one", () => {
  const base: WriteEvalAxes = {
    conformance: 0.9,
    groundedness: 0.9,
    abstentionCalibration: 0.9,
    judgedQuality: 0.8,
    meanLatencyMs: 100,
  };
  assert.equal(dominates(base, { ...base }), false); // equal is not dominant
  assert.equal(dominates({ ...base, judgedQuality: 0.9 }, base), true);
  assert.equal(dominates({ ...base, meanLatencyMs: 50 }, base), true); // latency minimized
  assert.equal(dominates({ ...base, judgedQuality: 0.9, conformance: 0.8 }, base), false);
});

test("the frontier keeps non-dominated candidates and drops dominated ones", async () => {
  const fastButSloppy: WriterCandidate = {
    name: "writer-0.8b",
    family: "qwen",
    write: (input) =>
      input.currentTurn.includes("dark mode") ? goodWrite({ quote: "not verbatim" }) : '{"memories": []}',
  };
  const report = await runGroundedWriteEval({
    cases: CASES,
    candidates: [goodWriter, fastButSloppy],
    judge,
    now: (() => {
      let t = 0;
      return () => {
        t += 5;
        return t;
      };
    })(),
  });
  // goodWriter dominates on every quality axis at equal latency.
  assert.deepEqual(report.frontier, ["writer-4b"]);
});

test("same-family judge and writer are flagged, not silently trusted", async () => {
  const sameFamilyJudge: CrossFamilyJudge = { ...judge, family: "qwen" };
  const report = await runGroundedWriteEval({
    cases: CASES,
    candidates: [goodWriter],
    judge: sameFamilyJudge,
  });
  assert.equal(report.candidates[0].crossFamily, false);
});

test("a judge that throws or scores outside [0,1] fails that judgment, not the run", async () => {
  const throwing: CrossFamilyJudge = {
    ...judge,
    score: () => {
      throw new Error("judge down");
    },
  };
  const r1 = await runGroundedWriteEval({ cases: CASES, candidates: [goodWriter], judge: throwing });
  assert.equal(r1.candidates[0].judgeErrors, 1);
  assert.equal(r1.candidates[0].acceptedWrites, 1);
  assert.equal(r1.candidates[0].axes.judgedQuality, 0);

  for (const quality of [Number.NaN, 7, -0.5]) {
    const bad: CrossFamilyJudge = { ...judge, score: () => ({ quality }) };
    const r = await runGroundedWriteEval({
      cases: CASES,
      candidates: [goodWriter, { ...goodWriter, name: "writer-b" }],
      judge: bad,
    });
    // A NaN score used to empty the frontier; now the judgment is just unrecorded.
    assert.equal(r.candidates[0].judgeErrors, 1, `quality=${quality}`);
    assert.ok(r.frontier.length > 0, `quality=${quality}`);
  }
});

test("the family compare is case- and space-insensitive", async () => {
  const report = await runGroundedWriteEval({
    cases: CASES,
    candidates: [{ ...goodWriter, family: "Qwen " }],
    judge: { ...judge, family: "qwen" },
  });
  assert.equal(report.candidates[0].crossFamily, false);
});
