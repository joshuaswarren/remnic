import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { parseRound, summarize } from "./recall-index-latency.js";

test("cold and warm samples are reported separately and the target is exclusive", () => {
  const rounds = [{ coldMs: 20, warmMs: [10, 11], phase2Ms: [2, 1] }];
  const result = summarize(rounds, 1000);
  assert.equal(result.passed, true);
  assert.deepEqual(result.coldStart.samples, [20]);
  assert.deepEqual(result.warmIndex.samples, [10, 11]);
  assert.equal(result.warmIndex.p95Ms, 11);
  assert.equal(summarize(rounds, 20).passed, false, "an exact 1000ms-style boundary is not under the target");
  assert.equal(summarize([{ coldMs: 20, warmMs: [1030], phase2Ms: [1] }], 1000).passed, false);
  assert.equal(summarize([], 1000).passed, false);
  assert.throws(() => parseRound('{"coldMs":20,"warmMs":[null],"phase2Ms":[1]}'));
  assert.throws(() => parseRound("{}"));
});

test("benchmark runs a real cold service and repeated warm recalls in a fresh process", () => {
  const child = spawnSync(process.execPath, [
    "--import", "tsx", "scripts/bench/recall-index-latency.ts", "--rounds=1", "--target-ms=10000",
  ], { encoding: "utf8", timeout: 120_000 });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const result = JSON.parse(child.stdout);
  assert.equal(result.benchmark, "phase2-3-recall-cold-warm-index-v1");
  assert.equal(result.coldStart.samples.length, 1);
  assert.equal(result.warmIndex.samples.length, 5);
  assert.equal(result.phase2AwaitMs.samples.length, 6);
  assert.equal(result.passed, true);
  for (const phase of [result.coldStart, result.warmIndex]) {
    assert.ok(phase.samples.every((value: number) => value > 0));
  }
});
