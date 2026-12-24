import assert from "node:assert/strict";
import test from "node:test";

import {
  judgeContradictionPairs,
  type ContradictionJudgeClient,
  type ContradictionJudgeInput,
} from "./contradiction-judge.js";
import { FallbackLlmClient } from "../fallback-llm.js";
import type { PluginConfig } from "../types.js";

// SAFETY: the judge reads no config field on the paths these tests take.
const config = {} as PluginConfig;

interface JudgeCall {
  keys: string[];
  promptChars: number;
}

/** A client that records each request and answers the calls `answers` allows. */
function recordingClient(calls: JudgeCall[], answers: (callNumber: number) => boolean = () => true): ContradictionJudgeClient {
  return {
    async chatCompletion(messages) {
      const prompt = messages[1]?.content ?? "";
      const keys = [...prompt.matchAll(/pairKey: "([^"]+)"/g)].map((match) => match[1]);
      calls.push({ keys, promptChars: prompt.length });
      if (!answers(calls.length)) return null;
      return {
        content: JSON.stringify(
          keys.map((pairKey) => ({ pairKey, verdict: "independent", rationale: "Echoed for the test.", confidence: 0.9 })),
        ),
      };
    },
  };
}

function pairs(count: number, textChars = 40): ContradictionJudgeInput[] {
  return Array.from({ length: count }, (_, index) => ({
    memoryIdA: `left-${index}`,
    memoryIdB: `right-${index}`,
    textA: "a".repeat(textChars),
    textB: "b".repeat(textChars),
  }));
}

test("the judge sends a long list of pairs in calls of at most 20", async () => {
  const calls: JudgeCall[] = [];

  const result = await judgeContradictionPairs(pairs(45), config, recordingClient(calls), null, new Map());

  assert.deepEqual(calls.map((call) => call.keys.length), [20, 20, 5]);
  assert.equal(calls[1]?.keys[0], "left-20:right-20");
  assert.equal(result.judged, 45);
  assert.equal(result.results.size, 45);
  assert.equal(result.results.get("left-44:right-44")?.verdict, "independent");
});

test("one judge call carries at most 16,000 characters of memory text", async () => {
  const calls: JudgeCall[] = [];

  // Each pair holds 6,000 characters, so two fit in a call and three do not.
  const result = await judgeContradictionPairs(pairs(5, 3_000), config, recordingClient(calls), null, new Map());

  assert.deepEqual(calls.map((call) => call.keys.length), [2, 2, 1]);
  for (const call of calls) assert.ok(call.promptChars < 16_000, `a prompt of ${call.promptChars} characters`);
  assert.equal(result.judged, 5);
});

test("a pair longer than a whole call goes in a call of its own", async () => {
  const calls: JudgeCall[] = [];
  const inputs = [...pairs(1), ...pairs(1, 20_000), ...pairs(1)].map((pair, index) => ({
    ...pair,
    memoryIdA: `left-${index}`,
    memoryIdB: `right-${index}`,
  }));

  const result = await judgeContradictionPairs(inputs, config, recordingClient(calls), null, new Map());

  assert.deepEqual(calls.map((call) => call.keys), [["left-0:right-0"], ["left-1:right-1"], ["left-2:right-2"]]);
  assert.equal(result.judged, 3);
});

test("two inputs for one pair are judged once, however far apart they are in the list", async () => {
  const calls: JudgeCall[] = [];
  const again = { memoryIdA: "right-0", memoryIdB: "left-0", textA: "other text", textB: "for the same pair" };

  const result = await judgeContradictionPairs([...pairs(21), again], config, recordingClient(calls), null, new Map());

  assert.deepEqual(calls.map((call) => call.keys.length), [20, 1]);
  assert.equal(calls.flatMap((call) => call.keys).filter((key) => key === "left-0:right-0").length, 1);
  assert.equal(result.results.size, 21);
  assert.equal(result.judged, 21);
});

test("a call with no reply ends the calls, and every pair left needs the user", async () => {
  const calls: JudgeCall[] = [];
  // The first call is answered; the second is not.
  const client = recordingClient(calls, (callNumber) => callNumber === 1);

  const result = await judgeContradictionPairs(pairs(65), config, client, null, new Map());

  assert.equal(calls.length, 2, "the model is not asked again after a call it did not answer");
  assert.equal(result.results.size, 65);
  assert.equal(result.results.get("left-19:right-19")?.verdict, "independent");
  for (const index of [20, 39, 40, 64]) {
    const unanswered = result.results.get(`left-${index}:right-${index}`);
    assert.equal(unanswered?.verdict, "needs-user", `pair ${index}`);
    assert.equal(unanswered?.confidence, 0, `pair ${index}`);
    assert.equal(unanswered?.rationale, "LLM call failed; requires manual review", `pair ${index}`);
  }
});

test("a call the local model does not answer goes to the fallback before the calls end", async () => {
  const localCalls: JudgeCall[] = [];
  let fallbackCalls = 0;
  const fallback = new FallbackLlmClient();
  fallback.chatCompletion = async (messages) => {
    fallbackCalls += 1;
    const keys = [...(messages[1]?.content ?? "").matchAll(/pairKey: "([^"]+)"/g)].map((match) => match[1]);
    return {
      modelUsed: "test",
      content: JSON.stringify(
        keys.map((pairKey) => ({ pairKey, verdict: "contradicts", rationale: "From the fallback.", confidence: 0.8 })),
      ),
    };
  };

  const result = await judgeContradictionPairs(
    pairs(25),
    config,
    recordingClient(localCalls, () => false),
    fallback,
    new Map(),
  );

  assert.equal(localCalls.length, 2);
  assert.equal(fallbackCalls, 2);
  assert.equal(result.judged, 25);
  assert.equal(result.results.get("left-24:right-24")?.verdict, "contradicts");
});
