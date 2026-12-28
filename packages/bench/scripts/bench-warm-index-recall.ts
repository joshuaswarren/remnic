/**
 * Warm-index recall latency benchmark (sub-1s recall program, phase 2/3).
 *
 * Measures the interactive recall path's WARM latency: QMD index probed,
 * recall cache primed by an earlier identical request. This is the budget
 * the OpenClaw plugin's active-memory surface and the /engram/v1/recall
 * interactive route pay on every repeat query, and the sub-1s program targets
 * < 1000 ms for it end-to-end.
 *
 * Deterministic: seeds a fixed corpus into a mkdtemp scratch store, primes
 * the cache with one cold recall, then times N warm recalls through the real
 * HTTP transport. No network, no LLM, no embeddings — the QMD backend is a
 * stub with a fixed realistic latency (issue #3843 measured 44-160 ms live).
 *
 * Run via tsx from the repo root:
 *   pnpm --filter @remnic/bench exec tsx scripts/bench-warm-index-recall.ts
 * or with overrides:
 *   WARM_RECALL_RUNS=50 WARM_RECALL_TARGET_MS=1000 \
 *     pnpm --filter @remnic/bench exec tsx scripts/bench-warm-index-recall.ts
 *
 * Prints one JSON object (p50/p95/max per-recall latencies + PASS/FAIL
 * against the target). Exits non-zero on FAIL so CI can gate on it. The
 * scratch store is removed on exit; no document paths are printed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  EngramAccessHttpServer,
  EngramAccessService,
  Orchestrator,
  parseConfig,
} from "@remnic/core";

const WARM_RECALL_RUNS = readPositiveInt("WARM_RECALL_RUNS", 10);
const WARM_RECALL_TARGET_MS = readPositiveInt("WARM_RECALL_TARGET_MS", 1_000);
/** Realistic healthy QMD hybrid search latency (issue #3843 live range 44-160 ms). */
const QMD_STUB_LATENCY_MS = readPositiveInt("BENCH_QMD_STUB_LATENCY_MS", 120);

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-warm-bench-"));
const orchestrator = new Orchestrator(parseConfig({
  memoryDir,
  workspaceDir: path.join(memoryDir, "workspace"),
  qmdEnabled: true,
  qmdSearchStrategy: "lex",
  embeddingFallbackEnabled: false,
  namespacesEnabled: false,
}));
const server = new EngramAccessHttpServer({
  service: new EngramAccessService(orchestrator),
  authToken: "bench-token",
  port: 0,
  adminConsoleEnabled: false,
});
try {
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  orchestrator.qmd.isAvailable = () => true;
  const { id } = await orchestrator.storage.writeMemory(
    "fact",
    "Citrine launch port is 8312.",
    { source: "conversation", tags: ["launch"] },
  );
  const written = await orchestrator.storage.readAllMemories();
  const memory = written.find((m) => m.frontmatter.id === id);
  if (!memory) throw new Error("bench: seeded memory missing after write");
  orchestrator.qmd.search = async () => {
    await new Promise((resolve) => { setTimeout(resolve, QMD_STUB_LATENCY_MS); });
    return [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  };
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}/engram/v1/recall`;
  // No-lexical-overlap query (the recall-interactive.test.ts "partial QMD
  // rows" pattern): the lexical sibling cannot win the race and cancel QMD,
  // so the cold call deterministically primes the warm-index cache.
  const query = "xylophone nebula";

  async function recall(): Promise<{ ok: boolean; elapsedMs: number }> {
    const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
    const start = performance.now();
    const req = request(url, {
      method: "POST",
      headers: { authorization: "Bearer bench-token", "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ query, mode: "full", sessionKey: "warm-bench", topK: 2, deadlineMs: 30_000 }));
    const response = await promise;
    if (response.statusCode !== 200) return { ok: false, elapsedMs: performance.now() - start };
    await json(response);
    return { ok: true, elapsedMs: performance.now() - start };
  }

  // Cold prime: runs the full search + admission + cache write.
  const cold = await recall();
  const warm: number[] = [];
  for (let i = 0; i < WARM_RECALL_RUNS; i++) {
    const result = await recall();
    if (!result.ok) throw new Error(`bench: warm recall #${i + 1} failed (HTTP != 200)`);
    warm.push(result.elapsedMs);
  }
  const sorted = [...warm].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const max = sorted[sorted.length - 1] ?? 0;
  const verdict = p95 < WARM_RECALL_TARGET_MS ? "PASS" : "FAIL";
  const report = {
    benchmark: "warm-index-recall",
    runs: WARM_RECALL_RUNS,
    targetMs: WARM_RECALL_TARGET_MS,
    qmdStubLatencyMs: QMD_STUB_LATENCY_MS,
    coldPrimeMs: Math.round(cold.elapsedMs),
    warmP50Ms: Math.round(p50),
    warmP95Ms: Math.round(p95),
    warmMaxMs: Math.round(max),
    verdict,
    measuredOn: "vm",
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (verdict === "FAIL") process.exitCode = 1;
} finally {
  await server.stop();
  await orchestrator.destroy();
  await rm(memoryDir, { recursive: true, force: true });
}
