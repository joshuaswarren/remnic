import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_ACTION_CHECK_CADENCE,
  DEFAULT_TRAJECTORY_WINDOW,
  NO_INTERVENTION_TAG,
  PROACTIVE_THOUGHT_VERDICTS,
  ProactiveMemorySidecar,
  formatContextForAction,
  isProactiveThoughtVerdict,
  mapVerdictToFeedback,
  toMemoryFeedbackPayload,
} from "./proactive-memory-sidecar.js";

function fixedClock(iso = "2026-12-26T02:00:00.000Z"): () => Date {
  let ms = Date.parse(iso);
  return () => {
    ms += 1_000;
    return new Date(ms);
  };
}

test("privateStatus is stored in B_t but NEVER emitted to <context_for_action>", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    sessionKey: "sess-1",
    now: fixedClock(),
  });
  sidecar.setPrivateStatus({
    summary: "INTERNAL_SECRET_PROGRESS_NOTE: suspecting SQLite WAL lock contention",
    activeRisks: ["PRIVATE_RISK_TOKEN_99"],
  });
  const quote = "    Always open SQLite archive connections with a busy timeout.\r\n";
  sidecar.upsertEntry({
    id: "k-wal",
    kind: "knowledge",
    namespace: "remnic",
    docId: "fact-wal-1",
    quote,
    summary: "SQLite archive connections require busy_timeout >= 5000ms",
    confidence: 0.95,
    updatedAt: "2026-12-20T00:00:00.000Z",
    tags: ["sqlite", "wal", "archive"],
  });

  const snap = sidecar.getBankSnapshot();
  assert.equal(snap.privateStatus?.summary.includes("INTERNAL_SECRET_PROGRESS_NOTE"), true);
  assert.equal(snap.knowledge.length, 1);
  assert.equal(snap.knowledge[0]?.quote, quote);

  const result = sidecar.evaluateIntervention({
    contextText: "debugging sqlite wal busy_timeout archive lock",
    trigger: "tool_failure",
  });
  assert.equal(result.intervened, true);
  assert.equal(result.promptBlock.includes("<context_for_action"), true);
  assert.equal(result.promptBlock.includes("fact-wal-1"), true);
  assert.equal(result.items[0]?.quote, quote);
  assert.equal(result.promptBlock.includes(`evidence: "${quote}"`), true);
  assert.equal(result.promptBlock.includes("INTERNAL_SECRET_PROGRESS_NOTE"), false);
  assert.equal(result.promptBlock.includes("PRIVATE_RISK_TOKEN_99"), false);
});

test("trajectory watch keeps k=8 rolling window and triggers on user_request, tool_failure, file_switch, and cadence=5", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    now: fixedClock(),
  });
  assert.equal(sidecar.trajectoryWindow, DEFAULT_TRAJECTORY_WINDOW);
  assert.equal(sidecar.actionCheckCadence, DEFAULT_ACTION_CHECK_CADENCE);

  const req = sidecar.observeEvent({ kind: "user_request", summary: "fix WAL lock" });
  assert.equal(req.shouldCheck, true);
  assert.equal(req.triggerReason, "user_request");

  // 4 routine tool_call events on the same file do not trigger; the 5th hits action_cadence.
  for (let i = 1; i <= 4; i += 1) {
    const decision = sidecar.observeEvent({
      kind: "tool_call",
      summary: `read step ${i}`,
      targetFile: "packages/remnic-core/src/storage.ts",
    });
    assert.equal(decision.shouldCheck, false);
    assert.equal(decision.actionsSinceLastCheck, i);
  }
  const fifth = sidecar.observeEvent({
    kind: "tool_call",
    summary: "read step 5",
    targetFile: "packages/remnic-core/src/storage.ts",
  });
  assert.equal(fifth.shouldCheck, true);
  assert.equal(fifth.triggerReason, "action_cadence");

  // Switching target file triggers file_switch immediately.
  const switched = sidecar.observeEvent({
    kind: "tool_call",
    summary: "open recall file",
    targetFile: "packages/remnic-core/src/recall.ts",
  });
  assert.equal(switched.shouldCheck, true);
  assert.equal(switched.triggerReason, "file_switch");

  // Tool failure triggers immediately and trims rolling window to k=8.
  for (let i = 0; i < 6; i += 1) {
    sidecar.observeEvent({ kind: "agent_reply", summary: `thought ${i}` });
  }
  const fail = sidecar.observeEvent({
    kind: "tool_failure",
    summary: "vitest failed",
    errorText: "SQLITE_BUSY",
  });
  assert.equal(fail.shouldCheck, true);
  assert.equal(fail.triggerReason, "tool_failure");
  assert.equal(sidecar.getRecentTrajectory().length, 8);
});

test("namespace and projectTag isolation block cross-tenant leakage", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "team-alpha",
    projectTag: "remnic",
    now: fixedClock(),
  });
  sidecar.upsertEntry({
    id: "other-ns",
    kind: "knowledge",
    namespace: "team-beta",
    docId: "fact-secret-beta",
    quote: "Beta production token rotation schedule.",
    summary: "Beta production token rotation schedule",
    confidence: 0.99,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });
  sidecar.upsertEntry({
    id: "other-project",
    kind: "knowledge",
    namespace: "team-alpha",
    projectTag: "other-repo",
    docId: "fact-other-proj",
    quote: "Other project token rotation schedule.",
    summary: "Other project token rotation schedule",
    confidence: 0.99,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });

  const result = sidecar.evaluateIntervention({
    contextText: "production token rotation schedule",
  });
  assert.equal(result.intervened, false);
  assert.equal(result.promptBlock, NO_INTERVENTION_TAG);
  assert.equal(result.suppressionReason, "namespace_mismatch");
  assert.equal(result.suppressionBreakdown.namespace_mismatch, 2);
});

test("silence filter suppresses repeats and low-relevance checks past >50% suppression target", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    minActionabilityScore: 0.6,
    now: fixedClock(),
  });
  sidecar.upsertEntry({
    id: "p-b4",
    kind: "procedural",
    namespace: "remnic",
    docId: "proc-b4-relay",
    quote: "Always send kernel mailing-list patches via b4 relay, never Gmail web compose.",
    summary: "Use b4 relay instead of Gmail web compose for netdev patches",
    confidence: 0.95,
    updatedAt: "2026-12-24T00:00:00.000Z",
    tags: ["netdev", "patches", "gmail", "b4"],
  });

  // Check 1: unrelated task -> suppressed as below_threshold.
  const unrelated = sidecar.evaluateIntervention({
    contextText: "adjusting CSS padding on dashboard footer",
    trigger: "file_switch",
  });
  assert.equal(unrelated.intervened, false);
  assert.equal(unrelated.promptBlock, NO_INTERVENTION_TAG);
  assert.equal(unrelated.suppressionReason, "below_threshold");

  // Check 2: relevant hit -> intervenes.
  const hit = sidecar.evaluateIntervention({
    contextText: "sending netdev kernel patches via gmail compose",
    trigger: "tool_failure",
  });
  assert.equal(hit.intervened, true);
  assert.equal(hit.items.length, 1);

  // Check 3: identical follow-up -> suppressed as duplicate_repeat.
  const repeat = sidecar.evaluateIntervention({
    contextText: "sending netdev kernel patches via gmail compose",
    trigger: "action_cadence",
  });
  assert.equal(repeat.intervened, false);
  assert.equal(repeat.promptBlock, NO_INTERVENTION_TAG);
  assert.equal(repeat.suppressionReason, "duplicate_repeat");

  const stats = sidecar.getSuppressionStats();
  assert.equal(stats.checksTotal, 3);
  assert.equal(stats.interventionsSent, 1);
  assert.equal(stats.suppressedTotal, 2);
  assert.equal(stats.suppressionRate > 0.5, true);
  assert.equal(stats.meetsSuppressionTarget, true);
  assert.equal(stats.byReason.duplicate_repeat, 1);
  assert.equal(stats.byReason.below_threshold, 1);
});

test("4-way agent verdict feedback updates stats, suppresses dismissed/outdated thoughts, and emits rewrite signal", () => {
  assert.deepEqual(PROACTIVE_THOUGHT_VERDICTS, ["used", "already_knew", "all_clear", "outdated"]);
  assert.equal(isProactiveThoughtVerdict("used"), true);
  assert.equal(isProactiveThoughtVerdict("ignored"), false);
  assert.equal(mapVerdictToFeedback("used").feedbackVote, "up");
  assert.equal(mapVerdictToFeedback("outdated").needsConsolidationRewrite, true);

  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    sessionKey: "sess-feedback",
    now: fixedClock(),
  });
  sidecar.upsertEntry({
    id: "k-1",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-1",
    quote: "Mac Studio has 128 GB RAM (126 GB usable).",
    summary: "Mac Studio memory spec is 128 GB",
    confidence: 0.9,
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  sidecar.upsertEntry({
    id: "k-2",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-2",
    quote: "Old default port was 4000.",
    summary: "Legacy proxy port 4000",
    confidence: 0.9,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  sidecar.upsertEntry({
    id: "p-3",
    kind: "procedural",
    namespace: "remnic",
    docId: "doc-3",
    quote: "Run pnpm build before publishing.",
    summary: "Run pnpm build before publishing",
    confidence: 0.9,
    updatedAt: "2026-12-20T00:00:00.000Z",
  });

  const scores = new Map<string, number>([
    ["k-1", 0.95],
    ["k-2", 0.9],
    ["p-3", 0.85],
  ]);
  const intervention = sidecar.evaluateIntervention({
    contextText: "check hardware specs and proxy port",
    scoreOverrides: scores,
  });
  assert.equal(intervention.intervened, true);
  assert.equal(intervention.items.length, 3);

  const t1 = intervention.items[0];
  const t2 = intervention.items[1];
  const t3 = intervention.items[2];
  assert.ok(t1);
  assert.ok(t2);
  assert.ok(t3);

  // 1. used -> positive feedback vote, helpful outcome, no rewrite.
  const v1 = sidecar.recordVerdict({ thoughtId: t1.thoughtId, verdict: "used" });
  assert.equal(v1.record.feedbackVote, "up");
  assert.equal(v1.record.utilityOutcome, "helpful");
  assert.equal(v1.feedbackPayload.memoryId, "doc-1");
  assert.equal(v1.feedbackPayload.vote, "up");
  assert.equal(v1.feedbackPayload.sessionKey, "sess-feedback");
  assert.equal(v1.rewriteSignal, undefined);

  // 2. outdated -> negative feedback vote, harmful outcome, removes entry, queues rewrite signal.
  const v2 = sidecar.recordVerdict({
    thoughtId: t2.thoughtId,
    verdict: "outdated",
    correctionNote: "Proxy port moved to 4399 on 2026-12-22",
  });
  assert.equal(v2.record.feedbackVote, "down");
  assert.equal(v2.record.utilityOutcome, "harmful");
  assert.equal(v2.record.needsConsolidationRewrite, true);
  assert.equal(v2.rewriteSignal?.docId, "doc-2");
  assert.equal(v2.rewriteSignal?.reason, "Proxy port moved to 4399 on 2026-12-22");
  assert.equal(sidecar.getPendingRewriteSignals().length, 1);
  assert.equal(sidecar.getBankSnapshot().knowledge.some((entry) => entry.id === t2.entryId), false);

  // Re-upserting the same outdated docId with the same evidence revision
  // stays suppressed in this session; suppression is attached to the
  // revision signature, not the bare docId.
  sidecar.upsertEntry({
    id: "k-2-readded",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-2",
    quote: "Old default port was 4000.",
    summary: "Legacy proxy port 4000",
    confidence: 0.99,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });
  const afterOutdated = sidecar.evaluateIntervention({
    contextText: "proxy port 4000",
    scoreOverrides: new Map<string, number>([["k-2-readded", 0.99]]),
  });
  assert.equal(afterOutdated.intervened, false);
  assert.equal(afterOutdated.suppressionReason, "duplicate_repeat");
  assert.equal(afterOutdated.suppressionBreakdown.outdated_suppressed, 1);

  // Duplicate verdict on the same thoughtId is rejected without inflating stats.
  assert.throws(() => sidecar.recordVerdict({ thoughtId: t1.thoughtId, verdict: "used" }), /already has a verdict/);

  // 3. already_knew -> negative vote, neutral outcome, dismissed in session.
  const v3 = sidecar.recordVerdict({ thoughtId: t3.thoughtId, verdict: "already_knew" });
  assert.equal(v3.record.feedbackVote, "down");
  assert.equal(v3.record.utilityOutcome, "neutral");
  assert.equal(v3.record.suppressInSession, true);

  // Verify standalone payload conversion matches.
  const payload = toMemoryFeedbackPayload(v1.record, "sess-override");
  assert.equal(payload.sessionKey, "sess-override");
  assert.equal(payload.vote, "up");

  // Verify 4-way stats: 1/3 used (~33.3% >= 25%), 1/3 noise, 1/3 outdated.
  const stats = sidecar.getVerdictStats();
  assert.equal(stats.total, 3);
  assert.equal(stats.counts.used, 1);
  assert.equal(stats.counts.already_knew, 1);
  assert.equal(stats.counts.all_clear, 0);
  assert.equal(stats.counts.outdated, 1);
  assert.equal(stats.meetsUsedRateTarget, true);
  assert.equal(Math.abs(stats.usedRate - 1 / 3) < 1e-9, true);
  assert.equal(Math.abs(stats.noiseRate - 1 / 3) < 1e-9, true);
  assert.equal(Math.abs(stats.outdatedRate - 1 / 3) < 1e-9, true);
});

test("formatContextForAction escapes XML special characters and returns <no_intervention/> when empty", () => {
  assert.equal(formatContextForAction("remnic", "chk-1", []), NO_INTERVENTION_TAG);
  const block = formatContextForAction('ns<"a">', "chk&1", [
    {
      thoughtId: "thought-1",
      entryId: "e-1",
      kind: "procedural",
      docId: "doc<1>",
      quote: 'Use "b4" & avoid <wrap>',
      summary: "Check <tags> & quotes",
      score: 0.9,
    },
  ]);
  assert.equal(block.includes('namespace="ns&lt;&quot;a&quot;&gt;"'), true);
  assert.equal(block.includes('check_id="chk&amp;1"'), true);
  assert.equal(block.includes("doc: doc&lt;1&gt;"), true);
  assert.equal(block.includes("&lt;wrap&gt;"), true);
});

test("delayed outdated verdict does not delete or suppress a replacement document on the same entryId", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    now: fixedClock(),
  });
  sidecar.upsertEntry({
    id: "slot-port",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-old",
    quote: "Old proxy port 4000.",
    summary: "Proxy port is 4000",
    confidence: 0.9,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const first = sidecar.evaluateIntervention({
    contextText: "proxy port 4000",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  assert.equal(first.intervened, true);
  const oldThought = first.items[0];
  assert.ok(oldThought);

  // Entry slot-port is updated to point to doc-new before delayed verdict arrives.
  sidecar.upsertEntry({
    id: "slot-port",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-new",
    quote: "Current proxy port is 4399.",
    summary: "Proxy port moved to 4399",
    confidence: 0.95,
    updatedAt: "2026-12-26T00:00:00.000Z",
  });

  sidecar.recordVerdict({ thoughtId: oldThought.thoughtId, verdict: "outdated" });
  const second = sidecar.evaluateIntervention({
    contextText: "proxy port 4399",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  assert.equal(second.intervened, true);
  assert.equal(second.items[0]?.docId, "doc-new");
});

test("delayed outdated verdict does not delete or suppress an in-place revision update", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    now: fixedClock(),
  });
  const original = {
    id: "slot-port",
    kind: "knowledge" as const,
    namespace: "remnic",
    docId: "doc-port",
    quote: "Old proxy port 4000.",
    summary: "Proxy port is 4000",
    confidence: 0.9,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  sidecar.upsertEntry(original);
  const first = sidecar.evaluateIntervention({
    contextText: "proxy port 4000",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  const oldThought = first.items[0];
  assert.ok(oldThought);

  // Same entryId AND docId, new content: the emitted revision is outdated but
  // the current bank entry is a newer revision of the same evidence.
  const revised = {
    ...original,
    quote: "Current proxy port is 4399.",
    summary: "Proxy port moved to 4399",
    confidence: 0.95,
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
  sidecar.upsertEntry(revised);

  const verdict = sidecar.recordVerdict({ thoughtId: oldThought.thoughtId, verdict: "outdated" });
  assert.equal(verdict.rewriteSignal?.docId, "doc-port");
  assert.deepEqual(sidecar.getBankSnapshot().knowledge, [revised]);

  const second = sidecar.evaluateIntervention({
    contextText: "proxy port 4399",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  assert.equal(second.intervened, true);
  assert.equal(second.items[0]?.docId, "doc-port");
  assert.equal(second.items[0]?.summary, "Proxy port moved to 4399");
});

test("outdated verdict before a rewrite keeps the corrected revision eligible", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    now: fixedClock(),
  });
  const original = {
    id: "slot-port",
    kind: "knowledge" as const,
    namespace: "remnic",
    docId: "doc-port",
    quote: "Old proxy port 4000.",
    summary: "Proxy port is 4000",
    confidence: 0.9,
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  sidecar.upsertEntry(original);
  const first = sidecar.evaluateIntervention({
    contextText: "proxy port 4000",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  const oldThought = first.items[0];
  assert.ok(oldThought);

  // Ordinary order: the verdict lands first, deleting the entry and
  // suppressing the judged revision's signature.
  const verdict = sidecar.recordVerdict({ thoughtId: oldThought.thoughtId, verdict: "outdated" });
  assert.equal(verdict.rewriteSignal?.docId, "doc-port");
  assert.equal(sidecar.getBankSnapshot().knowledge.length, 0);

  // The consolidation rewrite then installs the corrected revision under
  // the same docId. It is a different signature, so it must be eligible —
  // identical to the delayed-verdict ordering's outcome.
  const revised = {
    ...original,
    quote: "Current proxy port is 4399.",
    summary: "Proxy port moved to 4399",
    confidence: 0.95,
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
  sidecar.upsertEntry(revised);

  const second = sidecar.evaluateIntervention({
    contextText: "proxy port 4399",
    scoreOverrides: new Map<string, number>([["slot-port", 0.95]]),
  });
  assert.equal(second.intervened, true);
  assert.equal(second.items[0]?.docId, "doc-port");
  assert.equal(second.items[0]?.summary, "Proxy port moved to 4399");

  // The judged revision itself is still suppressed if re-ingested.
  sidecar.upsertEntry({ ...original, id: "slot-port-stale" });
  const third = sidecar.evaluateIntervention({
    contextText: "proxy port 4000",
    scoreOverrides: new Map<string, number>([["slot-port-stale", 0.99]]),
  });
  assert.equal(third.suppressionBreakdown.outdated_suppressed, 1);
});

test("a delayed outdated verdict preserves a replacement in another namespace or project", () => {
  const original = {
    id: "slot-route",
    kind: "knowledge" as const,
    namespace: "team-alpha",
    projectTag: "project-one",
    docId: "doc-route",
    quote: "Route builds to the spare runner.",
    summary: "Spare runner routing",
    confidence: 0.9,
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
  for (const scope of [
    { namespace: "team-beta", projectTag: "project-one" },
    { namespace: "team-alpha", projectTag: "project-two" },
  ]) {
    const sidecar = new ProactiveMemorySidecar({
      namespace: original.namespace,
      projectTag: original.projectTag,
      now: fixedClock(),
    });
    sidecar.upsertEntry(original);
    const [emitted] = sidecar.evaluateIntervention({
      contextText: "runner routing",
      scoreOverrides: new Map([[original.id, 0.95]]),
    }).items;
    assert.ok(emitted);

    const replacement = { ...original, ...scope };
    sidecar.upsertEntry(replacement);
    sidecar.recordVerdict({ thoughtId: emitted.thoughtId, verdict: "outdated" });

    assert.deepEqual(sidecar.getBankSnapshot().knowledge, [replacement]);
    assert.equal(sidecar.getPendingRewriteSignals()[0]?.namespace, original.namespace);
  }
});

test("changing a returned trajectory cannot change the next intervention", () => {
  const sidecar = new ProactiveMemorySidecar({ namespace: "remnic", now: fixedClock() });
  sidecar.upsertEntry({
    id: "sqlite-lock",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-lock",
    quote: "Use a SQLite busy timeout.",
    summary: "SQLite busy timeout",
    confidence: 1,
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  sidecar.observeEvent({ kind: "tool_call", summary: "css padding", toolName: "editor" });

  const [event] = sidecar.getRecentTrajectory();
  assert.ok(event);
  assert.equal(event.toolName, "editor");
  event.summary = "SQLite busy timeout";
  assert.equal(sidecar.getRecentTrajectory()[0]?.summary, "css padding");
  assert.equal(sidecar.evaluateIntervention({ contextText: "" }).intervened, false);
});

test("deduplication preserves distinct facts with the same relevance tokens", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    maxInterventionItems: 2,
    now: fixedClock(),
  });
  for (const [region, port] of [["EU", 80], ["US", 81]] as const) {
    sidecar.upsertEntry({
      id: `endpoint-${region}`,
      kind: "knowledge",
      namespace: "remnic",
      docId: "doc-endpoint",
      quote: `${region}: port ${port}.`,
      summary: "Service endpoints",
      confidence: 0.9,
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
  }

  const query = { contextText: "Service endpoints port" };
  assert.deepEqual(
    sidecar.evaluateIntervention(query).items.map((item) => item.quote),
    ["EU: port 80.", "US: port 81."],
  );
  assert.equal(sidecar.evaluateIntervention(query).suppressionReason, "duplicate_repeat");
});

test("a verdict can be retried when timestamp preparation fails", () => {
  const clock = fixedClock();
  let unavailable = false;
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    now: () => {
      if (unavailable) throw new Error("clock unavailable");
      return clock();
    },
  });
  sidecar.upsertEntry({
    id: "endpoint",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-endpoint",
    quote: "Use the internal proxy endpoint.",
    summary: "Proxy endpoint",
    confidence: 0.95,
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  const [item] = sidecar.evaluateIntervention({ contextText: "proxy endpoint" }).items;
  assert.ok(item);
  const verdict = {
    thoughtId: item.thoughtId,
    verdict: "outdated" as const,
    correctionNote: "Use the new endpoint",
  };
  unavailable = true;
  assert.throws(() => sidecar.recordVerdict(verdict), /clock unavailable/);
  assert.equal(sidecar.getVerdictStats().total, 0);
  assert.deepEqual(sidecar.getPendingRewriteSignals(), []);
  assert.equal(sidecar.getBankSnapshot().knowledge.length, 1);

  unavailable = false;
  assert.equal(sidecar.recordVerdict(verdict).rewriteSignal?.reason, "Use the new endpoint");
  assert.throws(() => sidecar.recordVerdict(verdict), /already has a verdict/);
});

test("intra-check duplicate signatures are deduplicated before applying maxInterventionItems and snapshots are cloned", () => {
  const sidecar = new ProactiveMemorySidecar({
    namespace: "remnic",
    maxInterventionItems: 2,
    now: fixedClock(),
  });
  sidecar.upsertEntry({
    id: "dup-a",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-dup",
    quote: "Same verified constraint.",
    summary: "Same verified constraint",
    confidence: 0.9,
    updatedAt: "2026-12-25T00:00:00.000Z",
    tags: ["tag-a"],
  });
  sidecar.upsertEntry({
    id: "dup-b",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-dup",
    quote: "Same verified constraint.",
    summary: "Same verified constraint",
    confidence: 0.85,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });
  sidecar.upsertEntry({
    id: "distinct-c",
    kind: "procedural",
    namespace: "remnic",
    docId: "doc-other",
    quote: "Distinct procedural fix.",
    summary: "Distinct procedural fix",
    confidence: 0.8,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });

  sidecar.upsertEntry({
    id: "distinct-d",
    kind: "knowledge",
    namespace: "remnic",
    docId: "doc-overflow",
    quote: "Alternate build route.",
    summary: "Alternate route",
    confidence: 0.8,
    updatedAt: "2026-12-25T00:00:00.000Z",
  });

  // Mutating the snapshot must not corrupt stored bank entries.
  const snap = sidecar.getBankSnapshot();
  const firstEntry = snap.knowledge[0];
  assert.ok(firstEntry);
  firstEntry.quote = "MUTATED";

  const result = sidecar.evaluateIntervention({
    contextText: "verified constraint procedural fix",
    scoreOverrides: new Map<string, number>([
      ["dup-a", 0.95],
      ["dup-b", 0.9],
      ["distinct-c", 0.85],
      ["distinct-d", 0.8],
    ]),
  });
  assert.equal(result.intervened, true);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0]?.entryId, "dup-a");
  assert.equal(result.items[0]?.quote, "Same verified constraint.");
  assert.equal(result.items[1]?.entryId, "distinct-c");
  assert.equal(result.suppressionBreakdown.duplicate_repeat, 1);
  assert.equal(result.suppressedCount, 1);
  assert.equal(result.limitExcludedCount, 1);
  assert.equal(sidecar.getSuppressionStats().suppressionRate, 0);
});
