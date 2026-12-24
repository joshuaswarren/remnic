import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "../config.js";
import { FallbackLlmClient } from "../fallback-llm.js";
import { StorageManager } from "../storage.js";
import { makeTempDir } from "../testing/tmp-dir.js";
import type { MemoryFile } from "../types.js";
import type { ContradictionVerdict } from "./contradiction-judge.js";
import { computePairId, listPairs, readPair, resolvePair, type ContradictionPair } from "./contradiction-review.js";
import { runContradictionScan, type ScanResult } from "./contradiction-scan.js";

function memory(id: string, content = `content for ${id}`): MemoryFile {
  return {
    path: `/tmp/${id}.md`,
    content,
    frontmatter: {
      id,
      category: "fact",
      created: "2026-05-17T00:00:00.000Z",
      updated: "2026-05-17T00:00:00.000Z",
      source: "test",
      confidence: 0.9,
      confidenceTier: "explicit",
      tags: [],
      entityRef: "entity:shared",
    },
  };
}

/** One scan directory, and a judge that records the pair keys of every call. */
async function scanHarness(maxPairsPerRun: number, cooldownDays = 14) {
  const dir = await makeTempDir("contradiction-queue-walk-");
  const config = parseConfig({
    memoryDir: dir,
    contradictionScan: { enabled: true, maxPairsPerRun, cooldownDays, topicOverlapFloor: 0.5, similarityFloor: 0.8 },
  });
  const judgeCalls: string[][] = [];
  const judge = (verdict: ContradictionVerdict, confidence = 0.9): FallbackLlmClient => {
    const client = new FallbackLlmClient();
    client.chatCompletion = async (messages) => {
      const keys = [...(messages[1]?.content ?? "").matchAll(/pairKey: "([^"]+)"/g)].map((match) => match[1]);
      judgeCalls.push(keys);
      return {
        modelUsed: "test",
        content: JSON.stringify(keys.map((pairKey) => ({ pairKey, verdict, rationale: "From the test judge.", confidence }))),
      };
    };
    return client;
  };
  const scan = async (corpus: MemoryFile[], fallbackLlm: FallbackLlmClient | null): Promise<ScanResult> => {
    // The scan reads the corpus through this one method.
    const storage = new StorageManager(dir);
    storage.readAllMemories = async () => corpus;
    return runContradictionScan({ storage, config, memoryDir: dir, localLlm: null, fallbackLlm });
  };
  const storePair = (pair: Omit<ContradictionPair, "pairId">): void => {
    const pairId = computePairId(pair.memoryIds[0], pair.memoryIds[1]);
    const queueDir = path.join(dir, ".review", "contradictions");
    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(path.join(queueDir, `${pairId}.json`), JSON.stringify({ ...pair, pairId }), "utf-8");
  };
  return { dir, judgeCalls, judge, scan, storePair };
}

test("a scan moves past pairs whose verdict waits for the user, and reaches every pair", async () => {
  const { dir, judgeCalls, judge, scan } = await scanHarness(2);
  const corpus = ["m1", "m2", "m3", "m4"].map((id) => memory(id));

  for (let run = 0; run < 3; run += 1) await scan(corpus, judge("contradicts"));

  // Before, every run judged m1:m2 and m1:m3 again and never reached the other four.
  assert.deepEqual(judgeCalls, [
    ["m1:m2", "m1:m3"],
    ["m1:m4", "m2:m3"],
    ["m2:m4", "m3:m4"],
  ]);
  assert.equal(listPairs(dir, { filter: "unresolved" }).total, 6);

  const idle = await scan(corpus, judge("contradicts"));
  assert.equal(judgeCalls.length, 3, "nothing is left to judge");
  assert.deepEqual(
    { candidates: idle.candidates, judged: idle.judged, queued: idle.queued, cooledDown: idle.cooledDown },
    { candidates: 0, judged: 0, queued: 0, cooledDown: 0 },
  );
});

test("a waiting pair is judged again when one of its memories has changed", async () => {
  const { dir, judgeCalls, judge, scan } = await scanHarness(10);
  const first = memory("m1", "The build runs on pnpm");
  const second = memory("m2", "The build runs on npm");

  await scan([first, second], judge("contradicts", 0.9));
  await scan([first, memory("m2", "The build runs on pnpm since May")], judge("duplicates", 0.6));

  assert.deepEqual(judgeCalls, [["m1:m2"], ["m1:m2"]]);
  assert.equal(readPair(dir, computePairId("m1", "m2"))?.verdict, "duplicates");
});

test("a pair the user settled is not judged again after its cooldown", async () => {
  // A cooldown of zero days stands for a cooldown that is over.
  const { dir, judgeCalls, judge, scan } = await scanHarness(10, 0);
  const corpus = [memory("m1"), memory("m2")];

  await scan(corpus, judge("contradicts"));
  assert.ok(resolvePair(dir, computePairId("m1", "m2"), "keep-a"));
  await scan(corpus, judge("contradicts"));
  // The user's answer stands even when a memory of the pair is edited later.
  await scan([memory("m1"), memory("m2", "edited after the answer")], judge("contradicts"));

  assert.deepEqual(judgeCalls, [["m1:m2"]]);
  assert.equal(readPair(dir, computePairId("m1", "m2"))?.resolution, "keep-a");
});

test("a pair the judge could not reach is judged again on the next run", async () => {
  const { dir, judgeCalls, judge, scan } = await scanHarness(10);
  const corpus = [memory("m1"), memory("m2")];

  // No model: the pair is queued for the user with no confidence.
  await scan(corpus, null);
  const standIn = readPair(dir, computePairId("m1", "m2"));
  assert.deepEqual([standIn?.verdict, standIn?.confidence], ["needs-user", 0]);

  await scan(corpus, judge("contradicts", 0.9));

  assert.deepEqual(judgeCalls, [["m1:m2"]]);
  assert.equal(readPair(dir, computePairId("m1", "m2"))?.verdict, "contradicts");
});

test("a model's own needs-user verdict with no confidence waits for the user like any other verdict", async () => {
  const { dir, judgeCalls, judge, scan } = await scanHarness(1);
  const corpus = ["m1", "m2", "m3"].map((id) => memory(id));

  for (let run = 0; run < 3; run += 1) await scan(corpus, judge("needs-user", 0));

  // Read as a failed call, the first pair would be judged on every run and hold the cap of one.
  assert.deepEqual(judgeCalls, [["m1:m2"], ["m1:m3"], ["m2:m3"]]);
  assert.equal(listPairs(dir, { filter: "unresolved" }).total, 3);
});

test("a stand-in gives way to a model's verdict, even one with no confidence", async () => {
  const { dir, judgeCalls, judge, scan } = await scanHarness(10);
  const corpus = [memory("m1"), memory("m2")];

  await scan(corpus, null);
  await scan(corpus, judge("needs-user", 0));
  // Kept, the stand-in would send the pair to the judge on every run.
  await scan(corpus, judge("needs-user", 0));

  assert.deepEqual(judgeCalls, [["m1:m2"]]);
  assert.equal(readPair(dir, computePairId("m1", "m2"))?.rationale, "From the test judge.");
});

test("a waiting verdict stored without content hashes is judged once more, and the new verdict takes its place", async () => {
  const { dir, judgeCalls, judge, scan, storePair } = await scanHarness(10);
  const corpus = [memory("m1"), memory("m2")];
  // An entry from before the queue stored hashes: nothing shows which text the verdict was reached on.
  storePair({
    memoryIds: ["m1", "m2"],
    verdict: "contradicts",
    rationale: "stored",
    confidence: 0.9,
    detectedAt: "2026-01-01T00:00:00.000Z",
  });

  await scan(corpus, judge("duplicates", 0.5));
  await scan(corpus, judge("duplicates", 0.5));

  assert.deepEqual(judgeCalls, [["m1:m2"]]);
  const refreshed = readPair(dir, computePairId("m1", "m2"));
  assert.equal(refreshed?.verdict, "duplicates");
  assert.deepEqual(Object.keys(refreshed?.memoryContentHashes ?? {}).sort(), ["m1", "m2"]);
});

test("a waiting verdict stored without content hashes outlasts a run in which no model classified its pair", async (t) => {
  // What the judge got back for the pair. In each case it writes a stand-in, and a stand-in is no verdict.
  const replies: Array<[string, string | null]> = [
    ["no model answers", null],
    ["the reply does not parse", "I cannot classify these."],
    ["the reply leaves the pair out", "[]"],
    ["the reply supplies an unsupported verdict", '[{"pairKey":"m1:m2","verdict":"unknown","confidence":1}]'],
    ["the reply omits the verdict field", '[{"pairKey":"m1:m2","confidence":1}]'],
  ];
  for (const [name, content] of replies) {
    await t.test(name, async () => {
      const { dir, judgeCalls, judge, scan, storePair } = await scanHarness(10);
      const corpus = [memory("m1"), memory("m2")];
      storePair({
        memoryIds: ["m1", "m2"],
        verdict: "contradicts",
        rationale: "stored",
        confidence: 0.9,
        detectedAt: "2026-01-01T00:00:00.000Z",
      });
      let judgeWithoutVerdict: FallbackLlmClient | null = null;
      if (content !== null) {
        judgeWithoutVerdict = new FallbackLlmClient();
        judgeWithoutVerdict.chatCompletion = async () => ({ modelUsed: "test", content });
      }

      await scan(corpus, judgeWithoutVerdict);

      // Replaced, the user read "LLM call failed" where the model's verdict and its reasons had been.
      const kept = readPair(dir, computePairId("m1", "m2"));
      assert.deepEqual(
        [kept?.verdict, kept?.rationale, kept?.confidence, kept?.detectedAt],
        ["contradicts", "stored", 0.9, "2026-01-01T00:00:00.000Z"],
      );

      // The pair is judged again once a model answers, and that verdict takes its place.
      await scan(corpus, judge("duplicates", 0.5));
      assert.deepEqual(judgeCalls, [["m1:m2"]]);
      assert.equal(readPair(dir, computePairId("m1", "m2"))?.verdict, "duplicates");
    });
  }
});

test("a scan that walks past thousands of queued pairs lets other work run meanwhile", async () => {
  const { judgeCalls, judge, scan, storePair } = await scanHarness(1);
  const ids = Array.from({ length: 100 }, (_, index) => `m${String(index).padStart(3, "0")}`);
  // The walk must outlast one 8 ms slice. Reading 4,000 queue files takes several times that.
  const now = new Date().toISOString();
  let stored = 0;
  for (let low = 0; low < ids.length && stored < 4_000; low += 1) {
    for (let high = low + 1; high < ids.length && stored < 4_000; high += 1) {
      storePair({
        memoryIds: [ids[low], ids[high]],
        verdict: "independent",
        rationale: "stored",
        confidence: 0.9,
        detectedAt: now,
        lastReviewedAt: now,
      });
      stored += 1;
    }
  }

  let scanOver = false;
  let ranDuringScan = false;
  setImmediate(() => {
    ranDuringScan = !scanOver;
  });
  const result = await scan(ids.map((id) => memory(id)), judge("independent"));
  scanOver = true;

  assert.equal(result.cooledDown, 4_000);
  assert.equal(judgeCalls.length, 1);
  assert.equal(ranDuringScan, true, "work queued before the scan waited until the scan was over");
});

test("pairs that were always judged again still are: both-valid and deferred, once their wait is over", async () => {
  const { judgeCalls, judge, scan, storePair } = await scanHarness(10, 14);
  const longAgo = "2026-01-01T00:00:00.000Z";
  storePair({
    memoryIds: ["m1", "m2"],
    verdict: "contradicts",
    rationale: "stored",
    confidence: 0.9,
    detectedAt: longAgo,
    lastReviewedAt: longAgo,
    resolution: "both-valid",
  });
  storePair({
    memoryIds: ["m1", "m3"],
    verdict: "needs-user",
    rationale: "stored",
    confidence: 0.5,
    detectedAt: longAgo,
    lastReviewedAt: longAgo,
    resolution: "needs-more-context",
  });
  storePair({
    memoryIds: ["m2", "m3"],
    verdict: "independent",
    rationale: "stored",
    confidence: 0.9,
    detectedAt: longAgo,
    lastReviewedAt: longAgo,
  });

  await scan(["m1", "m2", "m3"].map((id) => memory(id)), judge("independent"));

  assert.deepEqual(judgeCalls, [["m1:m2", "m1:m3", "m2:m3"]]);
});
