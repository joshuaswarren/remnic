/**
 * `npm run bench:recall-latency` measures fresh-process cold starts and then
 * sequential recalls reusing each service's warm index. QMD and embeddings are
 * disabled: this is the synthetic local-corpus Phase 2/3 prompt-time path, not
 * an LLM benchmark. The default gate is strictly below one second per recall.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { EngramAccessService } from "../../packages/remnic-core/src/access-service.js";
import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { Orchestrator } from "../../packages/remnic-core/src/orchestrator.js";
import { getRecallTimings } from "../../packages/remnic-core/src/recall-timings.js";
import { StorageManager } from "../../packages/remnic-core/src/storage.js";

const DEFAULT_TARGET_MS = 1000;

const RoundSchema = Type.Object({
  coldMs: Type.Number(), warmMs: Type.Array(Type.Number()), phase2Ms: Type.Array(Type.Number()),
});
type Round = Static<typeof RoundSchema>;

export function parseRound(text: string): Round {
  const result: unknown = JSON.parse(text);
  if (!Value.Check(RoundSchema, result)) throw new Error("benchmark child returned an invalid shape");
  if (![result.coldMs, ...result.warmMs, ...result.phase2Ms].every(Number.isFinite)) {
    throw new Error("benchmark child returned a non-finite duration");
  }
  return result;
}

export function summarize(rounds: Round[], targetMs: number) {
  const cold = rounds.map((round) => round.coldMs);
  const warm = rounds.flatMap((round) => round.warmMs);
  const phase2Ms = rounds.flatMap((round) => round.phase2Ms);
  const stats = (samples: number[]) => {
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      samples,
      p50Ms: sorted[Math.max(0, Math.ceil(sorted.length * 0.5) - 1)],
      p95Ms: sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)],
      maxMs: sorted.at(-1),
    };
  };
  const overBudget = [...cold, ...warm].filter((sample) => sample >= targetMs);
  return {
    benchmark: "phase2-3-recall-cold-warm-index-v1",
    targetMsExclusive: targetMs,
    coldStart: stats(cold),
    warmIndex: stats(warm),
    phase2AwaitMs: stats(phase2Ms),
    passed: cold.length > 0 && warm.length > 0 && phase2Ms.length > 0 && overBudget.length === 0,
  };
}

async function round(): Promise<Round> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-recall-latency-"));
  try {
    const seed = new StorageManager(memoryDir);
    for (let index = 0; index < 24; index += 1) {
      const name = index === 7 ? "Alice" : `Subject${index}`;
      const entityRef = await seed.writeEntity(name, "person", [`${name} uses the synthetic launch protocol.`]);
      await seed.writeMemory("fact", `${name} uses the synthetic launch protocol.`, { source: "synthetic-benchmark", entityRef });
    }
    const config = parseConfig({
      openaiApiKey: "benchmark-not-used",
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      initGateTimeoutMs: 1000,
    });
    const orchestrator = new Orchestrator(config);
    const service = new EngramAccessService(orchestrator);
    const request = { query: "What do you know about Alice?", sessionKey: "recall-latency-benchmark" };
    const recall = async () => {
      const started = performance.now();
      const response = await service.recall(request);
      assert.ok(response.context.includes("Alice uses the synthetic launch protocol."));
      return { elapsed: performance.now() - started, context: response.context };
    };
    const coldStarted = performance.now();
    await orchestrator.initialize();
    const cold = await recall();
    const coldMs = performance.now() - coldStarted;
    const warm = [];
    for (let index = 0; index < 5; index += 1) warm.push(await recall());
    assert.ok(warm.every((sample) => sample.context === cold.context), "warm recall changed the rendered result");
    const timings = getRecallTimings(config);
    // SAFETY: getRecallTimings sanitizes *Ms fields to finite numbers. Await legs
    // overlap, so report the longest active leg rather than summing them.
    const phase2Ms = timings.map((record) => Object.entries(record)
      .filter(([key]) => key.startsWith("phase2") && key.endsWith("Ms") && !key.includes("Total"))
      .reduce((maximum, [, value]) => Math.max(maximum, value as number), 0));
    return { coldMs, warmMs: warm.map((sample) => sample.elapsed), phase2Ms };
  } finally {
    await rm(memoryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes("--round")) {
    process.stdout.write(JSON.stringify(await round()));
  } else {
    const targetArgument = process.argv.find((argument) => argument.startsWith("--target-ms="));
    const targetMs = targetArgument ? Number(targetArgument.slice("--target-ms=".length)) : DEFAULT_TARGET_MS;
    const roundsArgument = process.argv.find((argument) => argument.startsWith("--rounds="));
    const rounds = roundsArgument ? Number(roundsArgument.slice("--rounds=".length)) : 3;
    assert.ok(Number.isFinite(targetMs) && targetMs > 0, "--target-ms must be positive");
    assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 100, "--rounds must be an integer from 1 to 100");
    const samples = Array.from({ length: rounds }, () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--round"], { encoding: "utf8", timeout: 90_000 });
      assert.equal(child.status, 0, child.stderr || child.stdout);
      return parseRound(child.stdout);
    });
    const result = summarize(samples, targetMs);
    console.log(JSON.stringify(result, null, 2));
    if (!result.passed) process.exitCode = 1;
  }
}
