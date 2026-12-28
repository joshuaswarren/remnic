import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LcmArchive } from "./lcm/archive.js";
import { LcmDag } from "./lcm/dag.js";
import {
  assembleCompressedHistory,
  assembleCompressedHistoryWithTrace,
} from "./lcm/recall.js";
import { applyLcmSchema, ensureLcmStateDir, openLcmDatabase } from "./lcm/schema.js";
import { openBetterSqlite3 } from "./runtime/better-sqlite.js";

/** A session of `turns` messages whose summaries cover the given turn ranges. */
function sessionWithSummaries(
  turns: number,
  summaries: Array<{ start: number; end: number; depth?: number; chars: number }>,
) {
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  const archive = new LcmArchive(db);
  const dag = new LcmDag(db);
  for (let turn = 0; turn < turns; turn += 1) archive.appendMessage("s1", turn, "user", `turn ${turn}`);
  for (const { start, end, depth = 0, chars } of summaries) {
    const id = `${start}-${end}`;
    dag.insertNode({
      id,
      session_id: "s1",
      depth,
      parent_id: null,
      summary_text: `summary ${id} `.padEnd(chars, "x"),
      token_count: 1,
      msg_start: start,
      msg_end: end,
      escalation: 0,
      fallback_reason: null,
    });
  }
  return { archive, dag };
}

test("assembleCompressedHistory excludes old summaries that straddle the fresh tail", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-recall-"));
  await ensureLcmStateDir(memoryDir);
  const db = openLcmDatabase(memoryDir);

  try {
    const archive = new LcmArchive(db);
    const dag = new LcmDag(db);
    const sessionId = "session-1";

    for (let turn = 0; turn < 32; turn += 1) {
      archive.appendMessage(sessionId, turn, "user", `turn ${turn}`);
    }

    for (const [start, end] of [
      [0, 7],
      [8, 15],
      [16, 23],
      [24, 31],
    ] as const) {
      dag.insertNode({
        id: `leaf-${start}-${end}`,
        session_id: sessionId,
        depth: 0,
        parent_id: null,
        summary_text: `leaf summary ${start}-${end}`,
        token_count: 1,
        msg_start: start,
        msg_end: end,
        escalation: 0,
        fallback_reason: null,
      });
    }

    dag.insertNode({
      id: "parent-0-31",
      session_id: sessionId,
      depth: 1,
      parent_id: null,
      summary_text: "parent summary 0-31 should not appear",
      token_count: 1,
      msg_start: 0,
      msg_end: 31,
      escalation: 0,
      fallback_reason: null,
    });

    const section = assembleCompressedHistory(dag, archive, sessionId, {
      freshTailTurns: 16,
      budgetChars: 10_000,
    });
    const traced = assembleCompressedHistoryWithTrace(
      dag,
      archive,
      sessionId,
      { freshTailTurns: 16, budgetChars: 10_000 },
    );

    assert.equal(traced.text, section);
    assert.doesNotMatch(section, /parent summary 0-31/);
    assert.match(section, /leaf summary 0-7/);
    assert.match(section, /leaf summary 8-15/);
    assert.match(section, /leaf summary 16-23/);
    assert.match(section, /leaf summary 24-31/);
    assert.deepEqual(
      traced.selectedSummaries.map(({ id, depth, msgStart, msgEnd }) => ({
        id,
        depth,
        msgStart,
        msgEnd,
      })),
      [
        { id: "leaf-0-7", depth: 0, msgStart: 0, msgEnd: 7 },
        { id: "leaf-8-15", depth: 0, msgStart: 8, msgEnd: 15 },
        { id: "leaf-16-23", depth: 0, msgStart: 16, msgEnd: 23 },
        { id: "leaf-24-31", depth: 0, msgStart: 24, msgEnd: 31 },
      ],
    );
    for (const receipt of traced.selectedSummaries) {
      assert.ok(receipt.entryStart < receipt.entryEnd);
      const expectedSummary = receipt.id.replace("leaf-", "leaf summary ");
      assert.equal(
        traced.text.slice(receipt.entryStart, receipt.entryEnd).includes(expectedSummary),
        true,
      );
      assert.equal("summary" in receipt, false);
      assert.equal("sessionId" in receipt, false);
    }

    const newest = traced.selectedSummaries.at(-1)!;
    const newestEntryBudget = newest.entryEnd - newest.entryStart;
    const limited = assembleCompressedHistoryWithTrace(
      dag,
      archive,
      sessionId,
      { freshTailTurns: 16, budgetChars: newestEntryBudget },
    );
    assert.deepEqual(
      limited.selectedSummaries.map((receipt) => receipt.id),
      ["leaf-24-31"],
    );
  } finally {
    db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("a tight budget keeps the newest summaries, in chronological order", () => {
  const { archive, dag } = sessionWithSummaries(64, [
    { start: 0, end: 31, depth: 1, chars: 400 },
    ...[0, 8, 16, 24, 32, 40, 48, 56].map((start) => ({ start, end: start + 7, chars: 400 })),
  ]);

  // Room for three entries. The session has five: 0-31, 32-39, 40-47, 48-55 and 56-63.
  const { text, selectedSummaries } = assembleCompressedHistoryWithTrace(dag, archive, "s1", {
    freshTailTurns: 16,
    budgetChars: 1_400,
  });

  assert.deepEqual(selectedSummaries.map(({ id }) => id), ["40-47", "48-55", "56-63"]);
  for (const { id, entryStart, entryEnd } of selectedSummaries) {
    assert.ok(text.slice(entryStart, entryEnd).includes(`summary ${id} `));
  }
});

test("a summary longer than the budget is skipped, so an older one can still be used", () => {
  const { archive, dag } = sessionWithSummaries(16, [
    { start: 0, end: 7, chars: 100 },
    { start: 8, end: 15, chars: 2_000 },
  ]);

  const { selectedSummaries } = assembleCompressedHistoryWithTrace(dag, archive, "s1", {
    freshTailTurns: 8,
    budgetChars: 1_000,
  });

  assert.deepEqual(selectedSummaries.map(({ id }) => id), ["0-7"]);
});

test("history hydration preserves tie order, session scope and UTF-16 receipt offsets", () => {
  const db = openBetterSqlite3(":memory:");
  try {
    applyLcmSchema(db);
    const archive = new LcmArchive(db);
    const dag = new LcmDag(db);
    archive.appendMessage("history", 15, "user", "last turn");
    const summary = (id: string, depth: number, start: number, end: number, text: string, sessionId = "history") =>
      dag.insertNode({
        id,
        session_id: sessionId,
        depth,
        parent_id: null,
        summary_text: text,
        token_count: 1,
        msg_start: start,
        msg_end: end,
        escalation: 0,
        fallback_reason: null,
      });

    summary("z-first-rollup", 1, 0, 6, "early 🧪");
    summary("a-tied-rollup", 1, 0, 6, "early 🧪");
    summary("covered-leaf", 0, 0, 6, "covered leaf");
    summary("tail-leaf", 0, 7, 15, "fresh 🌿");
    summary("beyond-tail", 0, 16, 24, "future leaf");
    summary("other-session", 2, 0, 6, "different session", "other");

    const config = { freshTailTurns: 8, budgetChars: 10_000 };
    const result = assembleCompressedHistoryWithTrace(dag, archive, "history", config);
    const pickedIds = result.selectedSummaries.map(({ id }) => id);
    assert.equal(pickedIds.length, 2);
    assert.ok(
      ["z-first-rollup", "a-tied-rollup"].includes(pickedIds[0]),
      "a tied rollup must win the depth-1 pick"
    );
    assert.deepEqual(pickedIds.slice(1), ["tail-leaf"]);
    const entryTexts = ["**Early session (turns 0-6)** (depth 1):\nearly 🧪", "**Recent (turns 7-15)**:\nfresh 🌿"];
    assert.equal(result.text, `## Session History (Compressed)\n\n${entryTexts.join("\n\n")}`);
    assert.deepEqual(
      result.selectedSummaries.map(({ entryStart, entryEnd }) => result.text.slice(entryStart, entryEnd)),
      entryTexts
    );
    const limited = assembleCompressedHistoryWithTrace(dag, archive, "history", {
      ...config,
      budgetChars: entryTexts[1].length - 1,
    });
    assert.deepEqual(limited, { text: "", selectedSummaries: [] });
  } finally {
    db.close();
  }
});
