import assert from "node:assert/strict";
import test from "node:test";

import { BufferAdmissionRefusedError } from "./buffer-admission.js";
import { BufferPendingSizeRefusedError, PendingCharBudget, pendingChars } from "./buffer-pending-budget.js";
import type { BufferStorage } from "./buffer-persistence.js";
import { SmartBuffer } from "./buffer.js";
import { parseConfig } from "./config.js";
import type { BufferState, BufferTurn } from "./types.js";

function makeBuffer(maxPendingChars: number) {
  const storage = {
    async loadBuffer(): Promise<BufferState> {
      return { turns: [], lastExtractionAt: null, extractionCount: 0 };
    },
    async saveBuffer(): Promise<void> {},
  };
  // SAFETY: loadBuffer/saveBuffer are the whole surface the buffer touches here.
  return new SmartBuffer(parseConfig({ bufferSaveDebounceMs: 0 }), storage as BufferStorage, null, {
    maxPendingChars,
  });
}

function turn(sessionKey: string, content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-04-12T12:00:00.000Z", sessionKey };
}

test("every admission path refuses at the size budget and drops nothing", async () => {
  const buffer = makeBuffer(100);
  await buffer.addTurnWithOutcome("a", turn("a", "x".repeat(60)));

  await assert.rejects(
    buffer.addTurnWithOutcome("b", turn("b", "y".repeat(41))),
    (error: Error) =>
      error instanceof BufferPendingSizeRefusedError &&
      // The HTTP and MCP surfaces classify retryable refusals by this name.
      error instanceof BufferAdmissionRefusedError &&
      error.name === "BufferAdmissionRefusedError",
  );
  assert.equal(await buffer.addTurnBounded("b", turn("b", "y".repeat(41))), null);
  const reasons: string[] = [];
  assert.equal(
    await buffer.addTurnsBounded(
      [
        { bufferKey: "b", turns: [turn("b", "y".repeat(20))] },
        { bufferKey: "c", turns: [turn("c", "z".repeat(21))] },
      ],
      (refusal) => reasons.push(refusal.reason),
    ),
    null,
  );
  assert.deepEqual(reasons, ["pending_size_cap"]);
  assert.equal(buffer.getTurns("a").length, 1);
  assert.equal(buffer.getTurns("b").length, 0);

  // Exactly at the budget is still admitted.
  assert.ok(await buffer.addTurnBounded("b", turn("b", "y".repeat(40))));
});

test("a checked turn that is never recorded takes no budget", () => {
  const budget = new PendingCharBudget(100);
  const state: BufferState = { turns: [turn("a", "x".repeat(60))], lastExtractionAt: null, extractionCount: 0 };
  assert.equal(budget.refuses(state, [turn("b", "y".repeat(30))]), false);
  // A later cap refused that batch, so the next capture still has 40 characters.
  assert.equal(budget.refuses(state, [turn("a", "z".repeat(40))]), false);
});

test("raw payloads and message parts count toward the budget", () => {
  const state: BufferState = {
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: {
      a: {
        turns: [{ ...turn("a", "12345"), rawContent: { blocks: [{ text: "1234567890" }] } }],
        retainedTurns: [turn("a", "123")],
        lastExtractionAt: null,
        extractionCount: 0,
      },
    },
  };
  assert.equal(pendingChars(state), 8 + JSON.stringify([{ blocks: [{ text: "1234567890" }] }, undefined]).length);
});

test("the backlog snapshot does not wait behind a stalled save", async () => {
  const release = Promise.withResolvers<void>();
  let stall = false;
  const storage = {
    async loadBuffer(): Promise<BufferState> {
      return { turns: [], lastExtractionAt: null, extractionCount: 0 };
    },
    async saveBuffer(): Promise<void> {
      if (stall) await release.promise;
    },
  };
  // SAFETY: loadBuffer/saveBuffer are the whole surface the buffer touches here.
  const buffer = new SmartBuffer(parseConfig({ bufferSaveDebounceMs: 0 }), storage as BufferStorage);
  await buffer.load();
  stall = true;
  const pending = buffer.addTurnWithOutcome("a", turn("a", "slow"));
  await new Promise((resolve) => setImmediate(resolve));
  const snapshot = await buffer.getBufferSnapshot();
  assert.equal(snapshot.pendingTurnCount, 1);
  release.resolve();
  await pending;
});

test("drained turns free budget without a recount on every capture", () => {
  let now = 0;
  const budget = new PendingCharBudget(10, () => now);
  const state: BufferState = { turns: [turn("a", "12345678")], lastExtractionAt: null, extractionCount: 0 };
  assert.equal(budget.refuses(state, [turn("a", "123")]), true);
  state.turns = [];
  assert.equal(budget.refuses(state, [turn("a", "123")]), true, "within the recount interval");
  now = 1_000;
  assert.equal(budget.refuses(state, [turn("a", "123")]), false);
});
