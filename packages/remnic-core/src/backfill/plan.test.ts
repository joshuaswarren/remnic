import assert from "node:assert/strict";
import test from "node:test";

import { planBackfill, turnFingerprint } from "./plan.js";
import { emptyBackfillState } from "./state.js";
import type { BackfillSession, BackfillState } from "./types.js";

function session(
  sessionId: string,
  turns: Array<[("user" | "assistant"), string]>,
  source: BackfillSession["source"] = "claude",
): BackfillSession {
  return {
    source,
    sessionId,
    path: `/tmp/${sessionId}.jsonl`,
    turns: turns.map(([role, text]) => ({ role, text })),
  };
}

test("turnFingerprint is a stable 16-char hash of role and text", () => {
  const a = turnFingerprint({ role: "user", text: "Which editor do I use?" });
  const b = turnFingerprint({ role: "user", text: "Which editor do I use?" });
  const c = turnFingerprint({ role: "assistant", text: "Which editor do I use?" });
  assert.equal(a.length, 16);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("planBackfill plans every new session and reports totals", () => {
  const sessions = [
    session("s-1", [
      ["user", "Which editor do I use?"],
      ["assistant", "Neovim."],
    ]),
    session("s-2", [["user", "What is my favorite language?"]]),
  ];
  const plan = planBackfill(sessions, emptyBackfillState());
  assert.equal(plan.sessions.length, 2);
  assert.equal(plan.totals.sessionsScanned, 2);
  assert.equal(plan.totals.sessionsPlanned, 2);
  assert.equal(plan.totals.sessionsSkipped, 0);
  assert.equal(plan.totals.turnsPlanned, 3);
  assert.equal(plan.totals.turnsSkipped, 0);
  assert.deepEqual(plan.skippedSessions, []);
});

test("planBackfill skips sessions already recorded as imported", () => {
  const state: BackfillState = emptyBackfillState();
  state.importedSessions.claude = { "s-1": "2026-01-01T00:00:00.000Z" };
  const plan = planBackfill(
    [session("s-1", [["user", "hello"]]), session("s-2", [["user", "world"]])],
    state,
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-2"],
  );
  assert.deepEqual(plan.skippedSessions, [
    { source: "claude", sessionId: "s-1", path: "/tmp/s-1.jsonl", reason: "already-imported" },
  ]);
});

test("planBackfill skips turns whose fingerprints were already sent", () => {
  const state = emptyBackfillState();
  const first = { role: "user" as const, text: "Which editor do I use?" };
  state.turnFingerprints.push(turnFingerprint(first));
  const plan = planBackfill(
    [session("s-1", [["user", first.text], ["assistant", "Neovim."]])],
    state,
  );
  assert.equal(plan.sessions.length, 1);
  assert.deepEqual(
    plan.sessions[0].turns.map((turn) => turn.text),
    ["Neovim."],
  );
  assert.equal(plan.sessions[0].skippedTurns, 1);
  assert.equal(plan.totals.turnsSkipped, 1);
});

test("planBackfill skips a session whose turns were all already sent", () => {
  const state = emptyBackfillState();
  state.turnFingerprints.push(turnFingerprint({ role: "user", text: "hello" }));
  const plan = planBackfill([session("s-1", [["user", "hello"]])], state);
  assert.equal(plan.sessions.length, 0);
  assert.deepEqual(plan.skippedSessions[0].reason, "all-turns-already-sent");
});

test("planBackfill dedupes repeated turns across sessions in one plan", () => {
  const plan = planBackfill(
    [
      session("s-1", [["user", "same question"]]),
      session("s-2", [["user", "same question"]]),
    ],
    emptyBackfillState(),
  );
  assert.equal(plan.sessions.length, 1);
  assert.equal(plan.sessions[0].sessionId, "s-1");
  assert.deepEqual(plan.skippedSessions[0].reason, "all-turns-already-sent");
});

test("planBackfill honors --limit and marks the rest limit-reached", () => {
  const sessions = [
    session("s-1", [["user", "one"]]),
    session("s-2", [["user", "two"]]),
    session("s-3", [["user", "three"]]),
  ];
  const plan = planBackfill(sessions, emptyBackfillState(), { limit: 2 });
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-1", "s-2"],
  );
  assert.equal(plan.skippedSessions.length, 1);
  assert.equal(plan.skippedSessions[0].sessionId, "s-3");
  assert.equal(plan.skippedSessions[0].reason, "limit-reached");
});

test("planBackfill skips session ids that would hit the prototype chain", () => {
  const plan = planBackfill(
    [session("__proto__", [["user", "hi"]]), session("s-real", [["user", "hello"]])],
    emptyBackfillState(),
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-real"],
  );
  assert.equal(plan.skippedSessions.length, 1);
  assert.equal(plan.skippedSessions[0].sessionId, "__proto__");
  assert.equal(plan.skippedSessions[0].reason, "reserved-session-id");
});

test("planBackfill skips unreadable sessions and sidechain sessions", () => {
  const withSidechain: BackfillSession = {
    ...session("s-side", [["user", "subagent chatter"]]),
    sourceKind: "sidechain",
  };
  const plan = planBackfill(
    [withSidechain, session("s-empty", []), session("s-ok", [["user", "hello"]])],
    emptyBackfillState(),
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-ok"],
  );
  assert.deepEqual(
    plan.skippedSessions.map((skipped) => [skipped.sessionId, skipped.reason]),
    [
      ["s-side", "system-source"],
      ["s-empty", "no-replayable-turns"],
    ],
  );
});

function sessionAt(
  sessionId: string,
  startedAt: string,
  turns: Array<[("user" | "assistant"), string]> = [["user", "hello"]],
): BackfillSession {
  return { ...session(sessionId, turns), startedAt };
}

test("planBackfill skips sessions started after the first import (seen-live lane)", () => {
  const state = emptyBackfillState();
  state.firstImportAt = "2026-03-01T00:00:00.000Z";
  const plan = planBackfill(
    [
      sessionAt("s-before", "2026-02-01T00:00:00.000Z"),
      sessionAt("s-during", "2026-03-01T00:00:00.000Z"),
      sessionAt("s-after", "2026-03-15T00:00:00.000Z"),
      session("s-undated", [["user", "no start time"]]),
    ],
    state,
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-before", "s-undated"],
  );
  assert.deepEqual(
    plan.skippedSessions.map((skipped) => [skipped.sessionId, skipped.reason]),
    [
      ["s-during", "seen-live"],
      ["s-after", "seen-live"],
    ],
  );
});

test("planBackfill includeLiveSessions overrides the seen-live watermark", () => {
  const state = emptyBackfillState();
  state.firstImportAt = "2026-03-01T00:00:00.000Z";
  const plan = planBackfill(
    [
      sessionAt("s-before", "2026-02-01T00:00:00.000Z", [["user", "before"]]),
      sessionAt("s-after", "2026-03-15T00:00:00.000Z", [["user", "after"]]),
    ],
    state,
    { includeLiveSessions: true },
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-before", "s-after"],
  );
  assert.equal(plan.skippedSessions.length, 0);
});

test("planBackfill bounds the window with since and until", () => {
  const plan = planBackfill(
    [
      sessionAt("s-old", "2026-01-01T00:00:00.000Z"),
      sessionAt("s-in", "2026-02-01T00:00:00.000Z"),
      sessionAt("s-edge", "2026-03-01T00:00:00.000Z"),
      sessionAt("s-new", "2026-04-01T00:00:00.000Z"),
    ],
    emptyBackfillState(),
    { since: "2026-01-15", until: "2026-03-01" },
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-in"],
  );
  assert.deepEqual(
    plan.skippedSessions.map((skipped) => skipped.reason),
    ["date-window", "date-window", "date-window"],
  );
});

test("planBackfill applies the window before imported/seen-live skips", () => {
  const state = emptyBackfillState();
  state.firstImportAt = "2026-03-01T00:00:00.000Z";
  state.importedSessions.claude = { "s-old": "2026-03-10T00:00:00.000Z" };
  // s-old is inside the window (started before until) so it surfaces its real
  // reason; s-live and s-ancient are cut by the window before either check.
  const plan = planBackfill(
    [
      sessionAt("s-old", "2026-01-01T00:00:00.000Z"),
      sessionAt("s-live", "2026-04-01T00:00:00.000Z"),
      sessionAt("s-ancient", "2025-12-01T00:00:00.000Z"),
    ],
    state,
    { since: "2026-01-01", until: "2026-02-01" },
  );
  assert.equal(plan.sessions.length, 0);
  assert.deepEqual(
    plan.skippedSessions.map((skipped) => skipped.reason),
    ["already-imported", "date-window", "date-window"],
  );
});

test("planBackfill keeps undated sessions regardless of window bounds", () => {
  const plan = planBackfill(
    [session("s-undated", [["user", "hi"]]), sessionAt("s-old", "2020-01-01T00:00:00.000Z")],
    emptyBackfillState(),
    { since: "2026-01-01", until: "2026-12-31" },
  );
  assert.deepEqual(
    plan.sessions.map((planned) => planned.sessionId),
    ["s-undated"],
  );
  assert.equal(plan.skippedSessions[0].reason, "date-window");
});
