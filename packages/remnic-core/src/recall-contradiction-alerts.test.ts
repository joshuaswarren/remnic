import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  DEFAULT_MAX_CONTRADICTION_ALERTS,
  type RecallAlertCandidate,
  collectRecallContradictionAlerts,
  detectInBatchRecallContradictions,
  formatContradictionAlertsSection,
  maybeBuildContradictionAlertsSection,
} from "./recall-contradiction-alerts.js";

function pair(a: Partial<RecallAlertCandidate>, b: Partial<RecallAlertCandidate>): RecallAlertCandidate[] {
  return [
    { snippet: "", ...a },
    { snippet: "", ...b },
  ];
}

const ALWAYS = { snippet: "Always use pnpm for installs in the service repo", status: "active" };
const NEVER = { snippet: "Never use pnpm for installs in the service repo", status: "active" };

test("the default cap is three alerts", () => {
  assert.equal(DEFAULT_MAX_CONTRADICTION_ALERTS, 3);
});

test("opposing active directives on the same subject become one live-conflict alert", () => {
  const alerts = detectInBatchRecallContradictions(pair(ALWAYS, NEVER));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].source, "live-conflict");
  assert.match(alerts[0].id, /^live:/);
  assert.match(alerts[0].reason, /Opposing active directives/);
});

test("non-active and superseded candidates are skipped, so a linked supersession is not a conflict", () => {
  const superseded = { ...NEVER, status: "superseded" };
  assert.deepEqual(detectInBatchRecallContradictions(pair(ALWAYS, superseded)), []);

  const linked = { ...NEVER, supersededBy: "always-note" };
  const got = detectInBatchRecallContradictions(pair({ ...ALWAYS, id: "always-note" }, linked));
  assert.deepEqual(got, []); // the supersession link disqualifies the pair outright

  // two active candidates with distinct ids and no supersededBy, joined only by a supersedes link
  const a = { ...ALWAYS, id: "always-note" };
  const linkedActive = { ...NEVER, id: "never-note", supersedes: "always-note" };
  assert.deepEqual(detectInBatchRecallContradictions(pair(a, linkedActive)), []); // linked: no alert
  assert.equal(
    detectInBatchRecallContradictions(pair(a, { ...NEVER, id: "never-note" })).length,
    1
  ); // unlinked: the same pair conflicts
});

test("two positives, two neutrals, or one neutral one positive are not conflicts", () => {
  const also = { snippet: "Always prefer pnpm scripts for the service repo builds" };
  const neutral = { snippet: "The service repo keeps its lockfile in git" };
  assert.deepEqual(detectInBatchRecallContradictions(pair(ALWAYS, also)), []);
  assert.deepEqual(detectInBatchRecallContradictions(pair(neutral, ALWAYS)), []);
  assert.deepEqual(detectInBatchRecallContradictions(pair(ALWAYS, neutral)), []);
});

test("a shared subject needs at least two shared tokens, not just the tool name", () => {
  const pnpmHere = { snippet: "Always use pnpm here" }; // subject tokens: pnpm, here
  assert.deepEqual(detectInBatchRecallContradictions(pair(pnpmHere, NEVER)), []); // shares only "pnpm"
  assert.equal(detectInBatchRecallContradictions(pair(ALWAYS, NEVER)).length, 1); // installs+pnpm: two
});

test("candidates without ids still form a pair using their row positions", () => {
  const alerts = detectInBatchRecallContradictions([ALWAYS, NEVER]);
  assert.equal(alerts[0].memoryIdA, "row-0");
  assert.equal(alerts[0].memoryIdB, "row-1");
});

test("the cap holds even with many conflicting candidates", () => {
  const candidates: RecallAlertCandidate[] = [];
  for (let n = 0; n < 5; n++) {
    candidates.push({ ...ALWAYS, id: `pos-${n}`, snippet: `Always use pnpm workspaces in repo ${n} deployments` });
    candidates.push({ ...NEVER, id: `neg-${n}`, snippet: `Never use pnpm workspaces in repo ${n} deployments` });
  }
  const alerts = detectInBatchRecallContradictions(candidates, 2);
  assert.equal(alerts.length, 2);
  assert.deepEqual(detectInBatchRecallContradictions(candidates, 0), []);
});

test("queue alerts only include contradicts and needs-user pairs the recall touched", () => {
  const base = { verdict: "contradicts", confidence: 0.9, rationale: "both say the opposite about installs" };
  const saved = [
    { pairId: "p-hit", memoryIds: ["m-1", "m-2"], ...base },
    { pairId: "p-verdict", memoryIds: ["m-1", "m-3"], ...base, verdict: "duplicate" },
    { pairId: "p-unrelated", memoryIds: ["m-8", "m-9"], ...base },
  ];
  // SAFETY: the saved-pairs queue is a hand-built fixture that only needs the fields collectRecallContradictionAlerts reads.
  const got = collectRecallContradictionAlerts({
    memoryDir: "/tmp/unused-saved-pairs-replace-the-read",
    savedPairs: saved as never,
    recalledResults: [{ id: "m-1", snippet: "some snippet" }],
    query: "",
  });
  assert.deepEqual(
    got.map((a) => a.id),
    ["p-hit"]
  );
  assert.equal(got[0].source, "review-queue");
});

test("a queue pair also matches when the query alone names its conflict", () => {
  const saved = [
    {
      pairId: "p-q",
      memoryIds: ["x-1", "x-2"],
      verdict: "needs-user",
      confidence: 0.8,
      rationale: "deployment cadence disagrees between runbooks",
    },
  ];
  // SAFETY: the saved-pairs queue is a hand-built fixture that only needs the fields collectRecallContradictionAlerts reads.
  const got = collectRecallContradictionAlerts({
    memoryDir: "/tmp/unused-saved-pairs-replace-the-read",
    savedPairs: saved as never,
    recalledResults: [],
    query: "deployment cadence",
  });
  assert.equal(got.length, 1);
  assert.match(got[0].reason, /deployment cadence disagrees/);
});

test("a broken review queue read never fails recall", () => {
  // a regular file where the queue directory belongs: existsSync passes, so listPairs reaches a failing readdirSync
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remnic-broken-queue-"));
  try {
    fs.mkdirSync(path.join(dir, ".review"));
    fs.writeFileSync(path.join(dir, ".review", "contradictions"), "not a directory");
    const got = collectRecallContradictionAlerts({
      memoryDir: dir,
      recalledResults: pair(ALWAYS, NEVER),
      query: "",
    });
    assert.equal(got.length, 1); // the live-conflict detection still ran
    assert.equal(got[0].source, "live-conflict");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queue alerts fill the cap first and the same pair never appears twice", () => {
  const saved = [
    {
      pairId: "p-1",
      memoryIds: ["m-1", "m-2"],
      verdict: "contradicts",
      confidence: 0.95,
      rationale: "conflicting install steps",
    },
  ];
  // SAFETY: the saved-pairs queue is a hand-built fixture that only needs the fields collectRecallContradictionAlerts reads.
  const got = collectRecallContradictionAlerts({
    memoryDir: "/tmp/unused-saved-pairs-replace-the-read",
    savedPairs: saved as never,
    // the recalled candidates are exactly the queue pair's memories, with live-conflict
    // snippets: the live detector would find the same pair, and the queue wins
    recalledResults: [
      { id: "m-1", snippet: "Always use pnpm for installs in the service repo" },
      { id: "m-2", snippet: "Never use pnpm for installs in the service repo" },
    ],
    query: "",
  });
  assert.equal(got.length, 1);
  assert.equal(got[0].source, "review-queue"); // m-1::m-2 seen, so the live twin was dropped
});

test("alerts come back confidence-descending with the id as the deterministic tie-break", () => {
  const saved = [
    { pairId: "p-b", memoryIds: ["b-1", "b-2"], verdict: "contradicts", confidence: 0.9, rationale: "r" },
    { pairId: "p-a", memoryIds: ["a-1", "a-2"], verdict: "contradicts", confidence: 0.9, rationale: "r" },
    { pairId: "p-c", memoryIds: ["c-1", "c-2"], verdict: "contradicts", confidence: 0.95, rationale: "r" },
  ];
  // SAFETY: the saved-pairs queue is a hand-built fixture that only needs the fields collectRecallContradictionAlerts reads.
  const got = collectRecallContradictionAlerts({
    memoryDir: "/tmp/unused-saved-pairs-replace-the-read",
    savedPairs: saved as never,
    // empty snippets: recalled ids satisfy the context match without adding live conflicts
    recalledResults: [
      { id: "b-1", snippet: "" },
      { id: "a-1", snippet: "" },
      { id: "c-1", snippet: "" },
    ],
    query: "",
  });
  assert.deepEqual(
    got.map((a) => a.id),
    ["p-c", "p-a", "p-b"]
  ); // 0.95 first; the 0.9 pair is id-ordered
});

test("the rendered section is null when empty and lists both claims otherwise", () => {
  assert.equal(formatContradictionAlertsSection([]), null);
  // SAFETY: the saved-pairs queue is a hand-built fixture that only needs the fields collectRecallContradictionAlerts reads.
  const alerts = collectRecallContradictionAlerts({
    memoryDir: "/tmp/unused-saved-pairs-replace-the-read",
    savedPairs: [
      {
        pairId: "p-1",
        memoryIds: ["m-1", "m-2"],
        verdict: "contradicts",
        confidence: 0.9,
        rationale: "conflicting install steps",
      },
    ] as never,
    recalledResults: [{ id: "m-1", snippet: "kept snippet text" }],
    query: "",
  });
  const section = formatContradictionAlertsSection(alerts);
  assert.match(section ?? "", /^## Contradiction Alerts\n/);
  assert.match(section ?? "", /"kept snippet text" vs "m-2"/); // no snippet falls back to the id
  assert.match(section ?? "", /both preserved in history/);
});

test("the gate is off when disabled or when the recall is time-travelled", () => {
  const options = {
    enabled: true,
    recalledResults: pair(ALWAYS, NEVER),
    query: "",
  };
  assert.equal(maybeBuildContradictionAlertsSection({ ...options, enabled: false }), null);
  assert.equal(maybeBuildContradictionAlertsSection({ ...options, asOfMs: 1700000000000 }), null);
  assert.match(maybeBuildContradictionAlertsSection(options) ?? "", /^## Contradiction Alerts/);
});
