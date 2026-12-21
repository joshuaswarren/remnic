import assert from "node:assert/strict";
import test from "node:test";

import type { ImportTurn } from "../bulk-import/types.js";
import { planBackfill, turnFingerprint } from "./plan.js";
import { buildBackfillImportTurns, executeBackfillPlan } from "./replay.js";
import { emptyBackfillState } from "./state.js";
import type { BackfillSession, BackfillState } from "./types.js";

function session(sessionId: string, turns: Array<["user" | "assistant", string]>): BackfillSession {
  return {
    source: "claude",
    sessionId,
    path: `/tmp/${sessionId}.jsonl`,
    startedAt: "2026-01-01T00:00:00.000Z",
    turns: turns.map(([role, text]) => ({ role, text })),
  };
}

test("buildBackfillImportTurns attaches backfill provenance to each turn", () => {
  const plan = planBackfill([session("s-1", [["user", "hello"], ["assistant", "hi"]])], emptyBackfillState());
  const turns = buildBackfillImportTurns(plan.sessions[0], "2026-12-20T00:00:00.000Z");
  assert.equal(turns.length, 2);
  const [first, second] = turns;
  assert.equal(first.role, "user");
  assert.equal(first.content, "hello");
  assert.equal(first.participantName, "backfill:claude");
  assert.equal(first.sourceConnector, "backfill-claude");
  assert.equal(first.originRole, "user");
  assert.equal(first.importProvenance?.sourceLabel, "backfill-claude");
  assert.equal(first.importProvenance?.sourceId, "claude:s-1");
  assert.equal(first.importProvenance?.importedFromPath, "/tmp/s-1.jsonl");
  assert.match(first.importProvenance?.importedAt ?? "", /^2026-12-20/);
  assert.deepEqual(first.importProvenance?.metadata, {
    kind: "session_history_backfill",
    source: "claude",
    sessionId: "s-1",
  });
  assert.equal(second.role, "assistant");
  assert.equal(second.content, "hi");
  assert.equal(first.turnFingerprint, turnFingerprint({ role: "user", text: "hello" }));
  assert.equal(first.persistProcessedFingerprint, true);
});

test("buildBackfillImportTurns falls back to startedAt then now for timestamps", () => {
  const plan = planBackfill([session("s-1", [["user", "hello"]])], emptyBackfillState());
  const turns = buildBackfillImportTurns(plan.sessions[0], "2026-12-20T00:00:00.000Z");
  assert.equal(turns[0].timestamp, "2026-01-01T00:00:00.000Z");
  const noStart = planBackfill(
    [{ source: "claude", sessionId: "s-2", path: "/tmp/s-2.jsonl", turns: [{ role: "user", text: "x" }] }],
    emptyBackfillState(),
  );
  const noStartTurns = buildBackfillImportTurns(noStart.sessions[0], "2026-12-20T00:00:00.000Z");
  assert.equal(noStartTurns[0].timestamp, "2026-12-20T00:00:00.000Z");
});

test("executeBackfillPlan ingests turns and persists state after each session", async () => {
  const state = emptyBackfillState();
  const plan = planBackfill(
    [
      session("s-1", [["user", "hello"]]),
      session("s-2", [["user", "world"]]),
    ],
    state,
  );
  const ingested: ImportTurn[][] = [];
  const persisted: BackfillState[] = [];
  const report = await executeBackfillPlan(plan, {
    ingest: async (turns) => {
      ingested.push(turns);
    },
    state,
    persist: async (next) => {
      persisted.push(JSON.parse(JSON.stringify(next)));
    },
    now: () => new Date("2026-12-20T00:00:00.000Z"),
  });
  assert.equal(report.sessionsImported, 2);
  assert.equal(report.turnsImported, 2);
  assert.equal(report.sessionsFailed, 0);
  assert.deepEqual(
    ingested.map((turns) => turns.map((turn) => turn.content)),
    [["hello"], ["world"]],
  );
  assert.equal(persisted.length, 2);
  assert.equal(state.importedSessions.claude["s-1"], "2026-12-20T00:00:00.000Z");
  assert.equal(state.importedSessions.claude["s-2"], "2026-12-20T00:00:00.000Z");
  assert.equal(state.firstImportAt, "2026-12-20T00:00:00.000Z");
  assert.deepEqual(state.turnFingerprints, [
    turnFingerprint({ role: "user", text: "hello" }),
    turnFingerprint({ role: "user", text: "world" }),
  ]);
});

test("executeBackfillPlan stops on the first ingest failure and leaves it unrecorded", async () => {
  const state = emptyBackfillState();
  const sessions: BackfillSession[] = [
    session("s-1", [["user", "hello"]]),
    session("s-2", [["user", "boom"]]),
  ];
  const plan = planBackfill(sessions, state);
  const report = await executeBackfillPlan(plan, {
    ingest: async (turns) => {
      if (turns.some((turn) => turn.content === "boom")) throw new Error("ingest failed");
    },
    state,
    persist: async (next) => {
      void next;
    },
    now: () => new Date("2026-12-20T00:00:00.000Z"),
  });
  assert.equal(report.sessionsImported, 1);
  assert.equal(report.sessionsFailed, 1);
  assert.deepEqual(report.failures, [{ source: "claude", sessionId: "s-2", error: "ingest failed" }]);
  assert.equal(state.importedSessions.claude["s-1"], "2026-12-20T00:00:00.000Z");
  assert.equal(state.importedSessions.claude["s-2"], undefined);

  // Re-planning after the failure resumes at s-2, without re-sending s-1.
  const resumed = planBackfill(
    [
      session("s-1", [["user", "hello"]]),
      session("s-2", [["user", "boom"]]),
    ],
    state,
  );
  assert.deepEqual(
    resumed.sessions.map((planned) => planned.sessionId),
    ["s-2"],
  );
  assert.deepEqual(resumed.skippedSessions.map((skipped) => skipped.sessionId), ["s-1"]);
});
