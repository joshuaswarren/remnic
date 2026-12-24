import assert from "node:assert/strict";
import test from "node:test";

import {
  isJudgeStandIn,
  judgeContradictionPairs,
  type ContradictionJudgeClient,
  type ContradictionJudgeInput,
  type ContradictionJudgeResult,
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

test("the judge reads the start of a memory longer than half a call, so no request is over the bound", async () => {
  const calls: JudgeCall[] = [];
  const inputs = [...pairs(1), ...pairs(1, 20_000), ...pairs(1)].map((pair, index) => ({
    ...pair,
    memoryIdA: `left-${index}`,
    memoryIdB: `right-${index}`,
  }));

  const result = await judgeContradictionPairs(inputs, config, recordingClient(calls), null, new Map());

  // The long pair fills a call by itself: 8,000 characters of each memory, not 20,000.
  assert.deepEqual(calls.map((call) => call.keys), [["left-0:right-0"], ["left-1:right-1"], ["left-2:right-2"]]);
  assert.ok(calls[1].promptChars > 16_000 && calls[1].promptChars < 16_300, `a prompt of ${calls[1].promptChars} characters`);
  assert.equal(result.judged, 3);
});

test("a stand-in for a pair no model classified is told apart from a model's own needs-user verdict", async () => {
  const two = pairs(2);
  const answering = (content: string | null): ContradictionJudgeClient => ({
    async chatCompletion() {
      return content === null ? null : { content };
    },
  });
  const ownVerdict = { pairKey: "left-0:right-0", verdict: "needs-user", rationale: "Not enough to decide.", confidence: 0 };

  const noReply = await judgeContradictionPairs(two, config, answering(null), null, new Map());
  const unparsed = await judgeContradictionPairs(two, config, answering("not JSON"), null, new Map());
  const oneAnswered = await judgeContradictionPairs(two, config, answering(JSON.stringify([ownVerdict])), null, new Map());

  for (const result of [...noReply.results.values(), ...unparsed.results.values()]) {
    assert.equal(isJudgeStandIn(result), true, result.rationale);
  }
  const own = oneAnswered.results.get("left-0:right-0");
  const omitted = oneAnswered.results.get("left-1:right-1");
  assert.ok(own && omitted);
  assert.deepEqual([own.verdict, own.confidence, isJudgeStandIn(own)], ["needs-user", 0, false]);
  assert.equal(isJudgeStandIn(omitted), true, omitted.rationale);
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

test("a stand-in is not remembered, so a pair the reply left out is asked again", async () => {
  const shared = new Map<string, ContradictionJudgeResult>();
  // Distinct texts: the cache is keyed by content, so texts shared across
  // pairs would serve one pair's verdict to the other.
  const two: ContradictionJudgeInput[] = [
    { memoryIdA: "left-0", memoryIdB: "right-0", textA: "alpha one", textB: "beta one" },
    { memoryIdA: "left-1", memoryIdB: "right-1", textA: "alpha two", textB: "beta two" },
  ];
  const omittingSecond: ContradictionJudgeClient = {
    async chatCompletion(messages) {
      const keys = [...(messages[1]?.content ?? "").matchAll(/pairKey: "([^"]+)"/g)].map((match) => match[1]);
      return {
        content: JSON.stringify(
          keys
            .slice(0, 1)
            .map((pairKey) => ({ pairKey, verdict: "independent", rationale: "answered", confidence: 0.9 })),
        ),
      };
    },
  };

  const first = await judgeContradictionPairs(two, config, omittingSecond, null, shared);
  assert.equal(first.results.get("left-1:right-1")?.rationale, "LLM response omitted this pair");
  assert.equal(shared.size, 1, "only a verdict a model reached is remembered");

  const calls: JudgeCall[] = [];
  const second = await judgeContradictionPairs(two, config, recordingClient(calls), null, shared);
  assert.equal(second.cached, 1, "the answered pair is served from the cache");
  assert.equal(second.judged, 1, "the pair the reply left out is asked again");
  assert.equal(second.results.get("left-1:right-1")?.verdict, "independent");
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
