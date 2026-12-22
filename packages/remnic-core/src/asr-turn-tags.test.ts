import assert from "node:assert/strict";
import test from "node:test";

import {
  bufferTurnIdentityKey,
  bufferTurnsEqual,
  copyBufferTurn,
  isAbortedAsrTurn,
} from "./buffer-turn-helpers.js";
import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";
import type { LocalLlmChatCompletionOptions } from "./local-llm-helpers.js";
import { TurnIngestionCoordinator } from "./orchestration/turn-ingestion.js";
import type { BufferTurn, ExtractionResult } from "./types.js";

/**
 * Aborted speech-to-text turns (Workbooks #272, AmphionLive): a live ASR
 * bridge records turns that never finalised — a streaming hypothesis
 * (`asrPartial`) or an utterance cut off by barge-in / an early key release
 * (`asrInterrupted`). Those turns are real text but not committed speech, so
 * they must never reach long-term memory extraction.
 *
 * Two halves are pinned here: the tags survive the buffer identity contract
 * (copy / equality / identity key — a field missing from any of the three
 * silently breaks `clearAfterExtraction`), and extraction drops them.
 */

const TYPED_LINE = "The vendor contract was signed on Tuesday.";
const ABORTED_LINE = "so then the pricing tier we agreed";

const TYPED_TURN: BufferTurn = {
  role: "user",
  content: TYPED_LINE,
  timestamp: "2026-12-21T12:00:00.000Z",
};

const INTERRUPTED_TURN: BufferTurn = {
  role: "user",
  content: ABORTED_LINE,
  timestamp: "2026-12-21T12:00:05.000Z",
  asrInterrupted: true,
};

const PARTIAL_TURN: BufferTurn = {
  role: "user",
  content: ABORTED_LINE,
  timestamp: "2026-12-21T12:00:06.000Z",
  asrPartial: true,
};

const FIXTURE_EXTRACTION = {
  facts: [{ category: "fact", content: TYPED_LINE, confidence: 0.8, tags: [] }],
  profileUpdates: [],
  entities: [],
  questions: [],
};

type ChatMessage = { role: string; content: string };

const MODEL_REGISTRY_FIXTURE = {
  calculateContextSizes: () => ({
    maxInputChars: 8_000,
    maxOutputTokens: 1_000,
    description: "fixture",
  }),
};

/** Run the local-LLM path, returning the prompt the model saw + the result. */
async function runLocal(turns: BufferTurn[]): Promise<{ prompt: string; result: ExtractionResult }> {
  const engine = new ExtractionEngine(
    parseConfig({ localLlmEnabled: true, localLlmModel: "fixture-local", localLlmFallback: false }),
  );
  let prompt = "";
  const localLlm = {
    async chatCompletion(messages: ChatMessage[], _seen: LocalLlmChatCompletionOptions = {}) {
      prompt = messages[1]?.content ?? "";
      return { content: JSON.stringify(FIXTURE_EXTRACTION) };
    },
  };
  assert.equal(Reflect.set(engine, "localLlm", localLlm), true);
  assert.equal(Reflect.set(engine, "modelRegistry", MODEL_REGISTRY_FIXTURE), true);
  return { result: await engine.extract(turns), prompt };
}

test("the ASR tags survive copyBufferTurn", () => {
  const copy = copyBufferTurn(INTERRUPTED_TURN);

  assert.equal(copy.asrInterrupted, true);
  assert.equal(copyBufferTurn(PARTIAL_TURN).asrPartial, true);
  assert.equal(copyBufferTurn(TYPED_TURN).asrInterrupted, undefined);
});

test("bufferTurnsEqual keeps an aborted turn distinct from the same text typed", () => {
  assert.equal(bufferTurnsEqual(copyBufferTurn(INTERRUPTED_TURN), INTERRUPTED_TURN), true);
  assert.equal(bufferTurnsEqual(copyBufferTurn(PARTIAL_TURN), PARTIAL_TURN), true);
  assert.equal(bufferTurnsEqual(TYPED_TURN, INTERRUPTED_TURN), false);
  assert.equal(
    bufferTurnsEqual({ ...TYPED_TURN, content: ABORTED_LINE, timestamp: INTERRUPTED_TURN.timestamp }, INTERRUPTED_TURN),
    false,
  );
});

test("bufferTurnIdentityKey separates tagged turns from untagged ones", () => {
  assert.notEqual(bufferTurnIdentityKey(INTERRUPTED_TURN), bufferTurnIdentityKey({ ...INTERRUPTED_TURN, asrInterrupted: undefined }));
  assert.notEqual(bufferTurnIdentityKey(PARTIAL_TURN), bufferTurnIdentityKey({ ...PARTIAL_TURN, asrPartial: undefined }));
  assert.equal(bufferTurnIdentityKey(INTERRUPTED_TURN), bufferTurnIdentityKey(copyBufferTurn(INTERRUPTED_TURN)));
});

test("isAbortedAsrTurn covers both tags and nothing else", () => {
  assert.equal(isAbortedAsrTurn(INTERRUPTED_TURN), true);
  assert.equal(isAbortedAsrTurn(PARTIAL_TURN), true);
  assert.equal(isAbortedAsrTurn(TYPED_TURN), false);
  assert.equal(isAbortedAsrTurn({ ...TYPED_TURN, asrPartial: false, asrInterrupted: false }), false);
});

test("an interrupted ASR turn never reaches the model", async () => {
  const { prompt } = await runLocal([TYPED_TURN, INTERRUPTED_TURN]);

  assert.match(prompt, /vendor contract was signed/);
  assert.doesNotMatch(prompt, /pricing tier we agreed/);
});

test("a partial ASR turn never reaches the model", async () => {
  const { prompt } = await runLocal([TYPED_TURN, PARTIAL_TURN]);

  assert.match(prompt, /vendor contract was signed/);
  assert.doesNotMatch(prompt, /pricing tier we agreed/);
});

test("extraction skips entirely when every turn is aborted", async () => {
  const { prompt, result } = await runLocal([INTERRUPTED_TURN, PARTIAL_TURN]);

  assert.equal(prompt, "", "no model call for aborted-only turns");
  assert.deepEqual(result, { facts: [], profileUpdates: [], entities: [], questions: [] });
});

test("processTurn stamps the ASR tags from ingest options", async () => {
  const queued: BufferTurn[][] = [];
  // SAFETY: ingestion double — processTurn reads only config,
  // buffer.addTurnWithOutcome and queueBufferedExtraction from this bundle, and
  // the assistant role skips the instant-rule promote path entirely.
  const deps = {
    config: parseConfig({}),
    buffer: {
      addTurnWithOutcome: async (_key: string, turn: BufferTurn) => ({
        decision: "trigger",
        extractionTurns: [turn],
      }),
    },
    queueBufferedExtraction: async (turns: BufferTurn[]) => {
      queued.push(turns);
    },
  } as never;
  const coordinator = new TurnIngestionCoordinator(deps);

  await coordinator.processTurn("assistant", ABORTED_LINE, "asr-session", { asrInterrupted: true });
  await coordinator.processTurn("assistant", TYPED_LINE, "asr-session", {});

  assert.equal(queued.length, 2);
  assert.equal(queued[0]?.[0]?.asrInterrupted, true);
  assert.equal(queued[1]?.[0]?.asrInterrupted, undefined);
  assert.equal(queued[1]?.[0]?.asrPartial, undefined);
});
