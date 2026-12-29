import assert from "node:assert/strict";
import test from "node:test";

import {
  judgeContradictionPairs,
  type ContradictionJudgeClient,
  type ContradictionJudgeResult,
} from "./contradiction-judge.js";
import type { PluginConfig } from "../types.js";

/** A client that answers every pair key in the request, last pair first. */
function echoingClient(verdict: string): ContradictionJudgeClient {
  return {
    async chatCompletion(messages) {
      const keys = [...(messages[1]?.content ?? "").matchAll(/pairKey: "([^"]+)"/g)].map((match) => match[1]);
      return {
        content: JSON.stringify(
          keys.reverse().map((pairKey) => ({ pairKey, verdict, rationale: "Echoed for the test.", confidence: 0.9 })),
        ),
      };
    },
  };
}

// SAFETY: the judge reads no config field on the paths these tests take.
const config = {} as PluginConfig;

test("matching verdicts to a batch reads each pair a fixed number of times, not once per verdict", async () => {
  const pairCount = 120;
  let idReads = 0;
  const inputs = Array.from({ length: pairCount }, (_, index) => ({
    get memoryIdA() {
      idReads += 1;
      return `left-${index}`;
    },
    memoryIdB: `right-${index}`,
    textA: `Left statement number ${index}`,
    textB: `Right statement number ${index}`,
  }));

  const result = await judgeContradictionPairs(inputs, config, echoingClient("independent"), null, new Map());

  assert.equal(result.judged, pairCount);
  assert.equal(result.results.size, pairCount);
  assert.equal(result.results.get("left-7:right-7")?.verdict, "independent");
  // Walking the batch for every verdict read each id about pairCount times.
  assert.ok(idReads <= pairCount * 20, `read the first id of ${pairCount} pairs ${idReads} times`);
});

test("two inputs for one pair share the verdict, and it is remembered for the first one", async () => {
  const first = { memoryIdA: "a", memoryIdB: "b", textA: "Joshua uses pnpm", textB: "Joshua uses npm" };
  const second = { memoryIdA: "b", memoryIdB: "a", textA: "Joshua prefers tea", textB: "Joshua prefers coffee" };
  const cache = new Map<string, ContradictionJudgeResult>();

  const judged = await judgeContradictionPairs([first, second], config, echoingClient("contradicts"), null, cache);
  assert.equal(judged.results.get("a:b")?.verdict, "contradicts");
  assert.equal(cache.size, 1);

  const firstAgain = await judgeContradictionPairs([first], config, null, null, cache);
  assert.equal(firstAgain.cached, 1);
  assert.equal(firstAgain.results.get("a:b")?.verdict, "contradicts");

  const secondAgain = await judgeContradictionPairs([second], config, null, null, cache);
  assert.equal(secondAgain.cached, 0);
  assert.equal(secondAgain.results.get("a:b")?.verdict, "needs-user");
});
