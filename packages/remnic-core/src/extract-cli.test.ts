/**
 * Tests for `extract-cli.ts` (issue #3555 + PR #3668 review round).
 *
 * The CLI extract command must drain the keys real captures buffer under.
 * Turn 1 review: getTurns() with no key reads the "default" entry, but real
 * captures buffer under their session key, so extract reported an empty
 * buffer while sessions held turns. The helper now enumerates the buffer's
 * per-key counts (the backlog scheduler's liveBufferCounts convention) and
 * drains each key with runExtraction({ bufferKey: key }) — the flush
 * convention (clearAfterExtraction targets the passed bufferKey).
 *
 * Scenarios covered:
 *   1. No buffered keys: kind "empty", runExtraction never called.
 *   2. Turns buffered under a real session key: extracted per key with
 *      bufferKey set to that key and the force-flush options.
 *   3. A skipped (failed) extraction is reported in failed so the CLI can
 *      exit nonzero; completed keys still count as drained.
 *   4. A thrown extraction is contained per key; later keys still drain.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { type ExtractCliOrchestrator, forceExtractBufferedTurns } from "./extract-cli.js";
import type { BufferTurn, PluginConfig } from "./types.js";

function turn(sessionKey: string, text: string): BufferTurn {
  return {
    sessionKey,
    role: "user",
    content: text,
    timestamp: "2026-11-22T02:30:00Z",
  };
}

type StubOptions = Parameters<ExtractCliOrchestrator["runExtraction"]>[1];

interface StubState {
  runExtractionCalls: Array<{
    turns: BufferTurn[];
    options: StubOptions;
  }>;
}

interface StubKey {
  turns: BufferTurn[];
  result?: { status: string; persistedCount: number; reason?: string };
  throw?: unknown;
}

/** A stub buffer whose turns live under real session keys, like live captures.
 *  `config` mirrors the orchestrator's plugin config (captureMode gate). */
function stubOrchestrator(
  keys: ReadonlyArray<readonly [string, StubKey]>,
  state: StubState,
  // SAFETY: the stub exercises only the captureMode read; the full
  // PluginConfig surface is irrelevant to these units.
  config: ExtractCliOrchestrator["config"] = { captureMode: "implicit" } as unknown as PluginConfig,
) {
  const byKey = new Map(keys);
  const counts = new Map(
    keys.map(
      ([key, entry]) =>
        [key, { turns: entry.turns.length, retainedTurns: 0 }] as const,
    ),
  );
  return {
    config,
    buffer: {
      load: async () => {},
      entryCounts: () => counts,
      getTurns: (bufferKey?: string) => (byKey.get(bufferKey ?? "default")?.turns ?? []),
    },
    runExtraction: async (calledTurns: BufferTurn[], options?: StubOptions) => {
      state.runExtractionCalls.push({ turns: calledTurns, options });
      const key = String(options?.bufferKey ?? "default");
      const entry = byKey.get(key);
      if (entry?.throw !== undefined) throw entry.throw;
      return entry?.result ?? { status: "completed", persistedCount: calledTurns.length };
    },
  };
}

// ─── 1. Nothing buffered anywhere: no extraction call ────────────────────────

test("forceExtractBufferedTurns returns empty and does not call runExtraction", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const outcome = await forceExtractBufferedTurns(stubOrchestrator([], state));
  assert.equal(outcome.kind, "empty");
  assert.equal(state.runExtractionCalls.length, 0);
});

// ─── 2. Turns buffered under a real session key are drained per key ──────────

test("extract drains a session-keyed buffer entry with bufferKey set (PR 3668 review)", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const sessionTurns = [turn("wAY:s1", "remember the deploy window")];
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator([["wAY:s1", { turns: sessionTurns }]], state),
  );
  assert.equal(outcome.kind, "run", "a session-keyed entry must not read as empty");
  assert.equal(state.runExtractionCalls.length, 1);
  const call = state.runExtractionCalls[0];
  assert.deepEqual(
    call.turns.map((t) => t.sessionKey),
    ["wAY:s1"],
  );
  assert.equal(call.turns[0], sessionTurns[0], "the same turn object flows through the scope group");
  assert.equal(call.options?.bufferKey, "wAY:s1");
  assert.equal(call.options?.forceExtractionAttempt, true);
  assert.equal(call.options?.skipCharThreshold, true);
  assert.equal(call.options?.clearMatchingTurns, true, "per-group runs must clear by identity, not prefix");
  assert.equal(call.options?.skipUserTurnThreshold, true);
  assert.equal(outcome.drained, 1);
  assert.equal(outcome.turns, 1);
  assert.equal(outcome.persistedCount, 1);
  assert.deepEqual(outcome.failed, []);
});

// ─── 3. A skipped extraction is reported as failed ───────────────────────────

test("a skipped extraction lands in failed; completed keys count as drained", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator(
      [
        ["wAY:s1", { turns: [turn("wAY:s1", "a")] }],
        ["wAY:s2", {
          turns: [turn("wAY:s2", "b"), turn("wAY:s2", "c")],
          result: { status: "skipped", persistedCount: 0, reason: "circuit_breaker_open" },
        }],
      ],
      state,
    ),
  );
  assert.equal(outcome.kind, "run");
  assert.equal(outcome.drained, 1);
  assert.equal(outcome.turns, 3);
  assert.equal(outcome.persistedCount, 1);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].key, "wAY:s2");
  assert.equal(outcome.failed[0].status, "skipped");
  assert.equal(outcome.failed[0].reason, "circuit_breaker_open");
});

// ─── 4. A thrown extraction is contained per key ─────────────────────────────

test("a thrown extraction is contained per key; later keys still drain", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator(
      [
        ["wAY:bad", { turns: [turn("wAY:bad", "x")], throw: new Error("provider down") }],
        ["wAY:ok", { turns: [turn("wAY:ok", "y")] }],
      ],
      state,
    ),
  );
  assert.equal(state.runExtractionCalls.length, 2, "both keys must be attempted");
  assert.equal(outcome.drained, 1);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].key, "wAY:bad");
  assert.match(String(outcome.failed[0].error), /provider down/);
});

// ─── 5. Scope-pinned turns extract under their own pins ──────────────────────

test("turns with different scope pins extract as separate groups (coderabbit 3668)", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const plain = turn("wAY:s1", "plain turn");
  const pinned: BufferTurn = {
    ...turn("wAY:s1", "pinned turn"),
    writeNamespaceOverride: "client-a",
    principalOverride: "bot-1",
  };
  // SAFETY: partial config covers exactly what the re-auth boundary reads —
  // namespaces on and a policy granting bot-1 write on client-a.
  const nsConfig = {
    captureMode: "implicit",
    namespacesEnabled: true,
    defaultNamespace: "default",
    namespacePolicies: [{ name: "client-a", readPrincipals: ["bot-1"], writePrincipals: ["bot-1"] }],
  } as unknown as PluginConfig;
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator([["wAY:s1", { turns: [plain, pinned] }]], state, nsConfig),
  );
  assert.equal(outcome.kind, "run");
  assert.equal(state.runExtractionCalls.length, 2, "each scope group gets its own runExtraction");
  const byTurns = [...state.runExtractionCalls].sort((a, b) => a.turns.length - b.turns.length);
  for (const call of state.runExtractionCalls) assert.equal(call.options?.bufferKey, "wAY:s1");
  const pinnedCall = state.runExtractionCalls.find((c) => c.turns[0] === pinned);
  assert.equal(pinnedCall?.options?.writeNamespaceOverride, "client-a");
  assert.equal(pinnedCall?.options?.principalOverride, "bot-1");
  const plainCall = state.runExtractionCalls.find((c) => c.turns[0] === plain);
  assert.equal(plainCall?.options?.writeNamespaceOverride, undefined);
  assert.equal(outcome.drained, 1);
  assert.equal(outcome.persistedCount, 2);
});

// ─── 6. captureMode=explicit retains ordinary groups ─────────────────────────

test("explicit capture mode retains ordinary groups, drains accepted captures", async () => {
  const state: StubState = { runExtractionCalls: [] };
  const ordinary = turn("wAY:s1", "ordinary turn");
  const accepted: BufferTurn = { ...turn("wAY:s1", "accepted capture"), acceptedCapture: true };
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator([["wAY:s1", { turns: [ordinary, accepted] }]], state, { captureMode: "explicit" } as unknown as PluginConfig),
  );
  assert.equal(state.runExtractionCalls.length, 1, "only the accepted group extracts");
  assert.equal(state.runExtractionCalls[0].turns[0], accepted);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].status, "skipped");
  assert.equal(outcome.failed[0].reason, "capture_mode_explicit");
  assert.equal(outcome.drained, 0, "a key with retained groups never counts as drained");
});

// ─── 7. A revoked pin is refused by the real authority boundary ──────────────

test("a revoked pinned namespace is refused at call time and retained", async () => {
  const state: StubState = { runExtractionCalls: [] };
  // SAFETY: partial config covers exactly the fields the re-authorization
  // boundary reads (namespaces on, no policies, implicit capture).
  const config = {
    captureMode: "implicit",
    namespacesEnabled: true,
    defaultNamespace: "default",
    namespacePolicies: [],
  } as unknown as PluginConfig;
  const outcome = await forceExtractBufferedTurns(
    stubOrchestrator(
      [["wAY:s1", { turns: [{ ...turn("wAY:s1", "pinned"), writeNamespaceOverride: "revoked-ns" }] }]],
      state,
      config,
    ),
  );
  assert.equal(state.runExtractionCalls.length, 0, "revoked pin must never reach runExtraction");
  assert.equal(outcome.drained, 0);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failed[0].status, "skipped");
  assert.equal(outcome.failed[0].reason, "namespace_write_revoked");
});
