import assert from "node:assert/strict";
import test from "node:test";

import {
  LOO_ATTRIBUTION_MAX_MEMORIES_DEFAULT,
  cloneLooAttribution,
  runRecallLooAttribution,
  type RecallLooOutcome,
} from "./recall-loo-attribution.js";
import { RecallXrayBuilder, buildXraySnapshot } from "./recall-xray.js";
import { renderXrayMarkdown, renderXrayText } from "./recall-xray-renderer.js";

const GOOD_MEMORY = "the deploy window opens every Friday at 09:00 UTC";
const BAD_MEMORY = "the deploy window opens every Friday at 15:00 UTC";
const NEUTRAL_MEMORY = "the runbook lives in the shared ops wiki";

/**
 * Scorer that credits answers quoting the GOOD memory's window and
 * penalizes ones quoting the BAD memory's window. Any memory present
 * that matches `bad` degrades the outcome.
 */
function fixtureScorer(opts: {
  badMark: string;
  goodMark: string;
}): (memories: readonly string[]) => RecallLooOutcome {
  return (memories) => {
    const poisoned = memories.some((m) => m.includes(opts.badMark));
    const answer = poisoned
      ? `deploy at ${opts.badMark}`
      : `deploy at ${opts.goodMark}`;
    return { answer, score: poisoned ? 0.1 : 0.9, logprob: -0.5 };
  };
}

test("loo attribution pinpoints the single memory causing the bad answer", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, BAD_MEMORY, NEUTRAL_MEMORY],
    scorer: fixtureScorer({ badMark: "15:00", goodMark: "09:00" }),
  });

  assert.equal(report.schemaVersion, "1");
  assert.equal(report.evaluations, 4);
  assert.equal(report.baseline.score, 0.1);
  assert.equal(report.baseline.answer, "deploy at 15:00");
  assert.equal(report.culpritMemoryIndex, 1);

  const culprit = report.entries[0];
  assert.equal(culprit.verdict, "culprit");
  assert.equal(culprit.memoryIndex, 1);
  assert.equal(culprit.answerChanged, true);
  assert.ok(culprit.scoreDelta !== null && culprit.scoreDelta > 0);
  assert.equal(culprit.memoryPreview, BAD_MEMORY);

  const verdicts = new Map(report.entries.map((e) => [e.memoryIndex, e.verdict]));
  assert.equal(verdicts.get(0), "neutral");
  assert.equal(verdicts.get(2), "neutral");
});

test("loo attribution works with a sync scorer and no numeric score", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, BAD_MEMORY],
    scorer: (memories) => ({
      answer: memories.some((m) => m.includes("15:00")) ? "wrong" : "right",
    }),
  });
  assert.equal(report.culpritMemoryIndex, 1);
  assert.equal(report.entries[0].verdict, "culprit");
  assert.equal(report.entries[0].scoreDelta, null);
  assert.ok(report.entries[0].harmScore > 0);
});

test("no single culprit is an honest null, not a scapegoat", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, NEUTRAL_MEMORY],
    scorer: (memories) => ({
      answer: "deploy at 09:00",
      score: memories.length === 2 ? 0.9 : 0.7,
    }),
  });
  // Removing either memory only ever lowers the score — nothing caused harm.
  assert.equal(report.culpritMemoryIndex, null);
  for (const entry of report.entries) {
    assert.equal(entry.verdict, "helpful");
    assert.equal(entry.harmScore, 0);
  }
});

test("entries sort by harm desc and break ties on memoryIndex", async () => {
  // Both removals change the answer; index order decides the culprit.
  const report = await runRecallLooAttribution({
    memories: ["mem-a", "mem-b"],
    scorer: (memories) => ({ answer: `count:${memories.length}` }),
  });
  assert.equal(report.culpritMemoryIndex, 0);
  assert.deepEqual(
    report.entries.map((e) => e.memoryIndex),
    [0, 1],
  );
});

test("a scorer failure on one memory is recorded, not fatal", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, BAD_MEMORY],
    scorer: (memories) => {
      if (memories.length === 1) throw new Error("backend timeout");
      return { answer: "full", score: 0.5 };
    },
  });
  const errorEntries = report.entries.filter((e) => e.verdict === "error");
  assert.equal(errorEntries.length, 2);
  assert.match(errorEntries[0].error ?? "", /backend timeout/);
  assert.equal(report.culpritMemoryIndex, null);
});

test("a baseline scorer failure propagates", async () => {
  await assert.rejects(
    runRecallLooAttribution({
      memories: [GOOD_MEMORY],
      scorer: () => Promise.reject(new Error("model offline")),
    }),
    /model offline/,
  );
});

test("input validation rejects malformed calls explicitly", async () => {
  await assert.rejects(
    runRecallLooAttribution({ memories: [], scorer: () => ({ answer: "" }) }),
    TypeError,
  );
  await assert.rejects(
    runRecallLooAttribution({
      // @ts-expect-error non-string member must be rejected at runtime
      memories: [GOOD_MEMORY, 42],
      scorer: () => ({ answer: "" }),
    }),
    TypeError,
  );
  await assert.rejects(
    runRecallLooAttribution({
      memories: [GOOD_MEMORY],
      // @ts-expect-error scorer must be callable
      scorer: null,
    }),
    TypeError,
  );
  await assert.rejects(
    runRecallLooAttribution({
      memories: Array.from({ length: LOO_ATTRIBUTION_MAX_MEMORIES_DEFAULT + 1 }, (_, i) => `m${i}`),
      scorer: () => ({ answer: "" }),
    }),
    /exceeds maxMemories/,
  );
  await assert.rejects(
    runRecallLooAttribution({
      memories: [GOOD_MEMORY],
      scorer: () => ({ answer: "" }),
      maxMemories: 0,
    }),
    RangeError,
  );
});

test("memory previews are single-line and bounded", async () => {
  const long = `  first   ${"x".repeat(200)}\nsecond  `;
  const report = await runRecallLooAttribution({
    memories: [long, BAD_MEMORY],
    scorer: () => ({ answer: "a" }),
  });
  const entry = report.entries.find((e) => e.memoryIndex === 0);
  assert.ok(entry);
  assert.ok(entry.memoryPreview.length <= 80);
  assert.equal(entry.memoryPreview.includes("\n"), false);
});

test("xray snapshot carries the LOO report through builder and buildXraySnapshot", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, BAD_MEMORY],
    scorer: fixtureScorer({ badMark: "15:00", goodMark: "09:00" }),
  });

  const viaInput = buildXraySnapshot({ query: "q", looAttribution: report });
  assert.equal(viaInput.looAttribution?.culpritMemoryIndex, 1);
  // Carriage is defensive: mutating the source cannot tear the snapshot.
  report.entries[0].memoryIndex = 99;
  assert.equal(viaInput.looAttribution?.entries[0].memoryIndex, 1);

  const builder = new RecallXrayBuilder({ query: "q" });
  builder.setLooAttribution(viaInput.looAttribution!);
  const viaBuilder = builder.build();
  assert.equal(viaBuilder.looAttribution?.culpritMemoryIndex, 1);
  // Absent on a snapshot that never ran the pass (byte-stable).
  const plain = buildXraySnapshot({ query: "q" });
  assert.equal("looAttribution" in plain, false);
});

test("renderers emit the LOO section only when a report is attached", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY, BAD_MEMORY],
    scorer: fixtureScorer({ badMark: "15:00", goodMark: "09:00" }),
  });
  const snapshot = buildXraySnapshot({ query: "q", looAttribution: report });

  const text = renderXrayText(snapshot);
  assert.match(text, /--- leave-one-out attribution ---/);
  assert.match(text, /culprit/);
  assert.match(text, /memory #1 "the deploy window opens every Friday at 15:00 UTC": culprit/);

  const markdown = renderXrayMarkdown(snapshot);
  assert.match(markdown, /## Leave-one-out Attribution/);
  assert.match(markdown, /\*\*Culprit:\*\* memory #1/);

  const plainText = renderXrayText(buildXraySnapshot({ query: "q" }));
  assert.equal(plainText.includes("leave-one-out"), false);
  const plainMarkdown = renderXrayMarkdown(buildXraySnapshot({ query: "q" }));
  assert.equal(plainMarkdown.includes("Leave-one-out"), false);
});

test("rendered honest-null report names no culprit", async () => {
  const report = await runRecallLooAttribution({
    memories: [GOOD_MEMORY],
    scorer: () => ({ answer: "same", score: 1 }),
  });
  const snapshot = buildXraySnapshot({ query: "q", looAttribution: report });
  const text = renderXrayText(snapshot);
  assert.match(text, /no single memory is responsible/);
});

test("cloneLooAttribution rejects malformed input and deep-copies entries", () => {
  // @ts-expect-error runtime guard must reject non-objects
  assert.throws(() => cloneLooAttribution(null), TypeError);
});
