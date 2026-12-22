import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EngramAccessHttpServer } from "./access-http.js";
import { EngramAccessService, type EngramAccessRecallResponse } from "./access-service.js";
import { parseConfig } from "./config.js";
import { Orchestrator } from "./orchestrator.js";
import {
  INTERACTIVE_RECALL_MS,
  LOCAL_READ_MS_DEFAULT,
  QMD_MS_DEFAULT,
  resolveInteractiveBudgetCeilingMs,
} from "./orchestration/recall-interactive.js";

/**
 * Warm-index recall latency targets (sub-1s recall program, phase 2/3):
 * the interactive path must answer a warm recall — QMD index probed, recall
 * cache primed by an earlier identical request — in well under one second.
 * The assert bound is deliberately generous versus the 650 ms interactive
 * ceiling so a loaded CI runner fails only on real regressions, not jitter.
 */
const WARM_RECALL_TARGET_MS = 1_000;
/** Wall-clock bound that also absorbs HTTP + JSON overhead around the recall. */
const WARM_RECALL_ASSERT_MS = 2_500;
/** Realistic healthy QMD hybrid search latency (issue #3843 measured 44-160 ms live). */
const QMD_SEARCH_LATENCY_MS = 120;

async function fixture(t: test.TestContext) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-warm-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: true,
    qmdSearchStrategy: "lex", embeddingFallbackEnabled: false, namespacesEnabled: false,
  }));
  const server = new EngramAccessHttpServer({
    service: new EngramAccessService(orchestrator), authToken: "test-token", port: 0, adminConsoleEnabled: false,
  });
  t.after(async () => {
    await server.stop();
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  // initialize() recreates the QMD client (createSearchBackend), so every
  // stub must land AFTER init/deferredReady — the existing interactive-recall
  // test pins the same ordering.
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  orchestrator.qmd.isAvailable = () => true;
  const { id } = await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", {
    source: "conversation", tags: ["launch"],
  });
  // QMD hybrid search stub: real timer here is intentional — the test measures
  // a realistic healthy search latency on the cold path (deterministic fake
  // timers would not exercise the real abort/timeout budget machinery).
  const written = await orchestrator.storage.readAllMemories();
  const memory = written.find((m) => m.frontmatter.id === id);
  assert.ok(memory, "seeded memory must be readable");
  orchestrator.qmd.search = async () => {
    await new Promise((resolve) => { setTimeout(resolve, QMD_SEARCH_LATENCY_MS); });
    return [{ path: memory.path, docid: id, score: 1, snippet: memory.content }];
  };
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}/engram/v1/recall`;
  async function recall(query: string, options: { topK?: number; deadlineMs?: number } = {}): Promise<{ result: EngramAccessRecallResponse; elapsed: number }> {
    const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
    const start = performance.now();
    const req = request(url, {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ query, mode: "full", sessionKey: "warm", topK: options.topK ?? 1, deadlineMs: options.deadlineMs }));
    const response = await promise;
    assert.equal(response.statusCode, 200);
    // SAFETY: this is the typed HTTP recall route; assertions below verify its wire result.
    const result = await json(response) as EngramAccessRecallResponse;
    return { result, elapsed: performance.now() - start };
  }
  return { id, orchestrator, recall };
}

test("a warm interactive recall serves from the primed QMD cache inside the sub-1s target", async (t) => {
  const { id, recall } = await fixture(t);
  // The priming call runs the full cold path (QMD search + admission + cache
  // write). It uses a no-lexical-overlap query (the existing
  // recall-interactive.test.ts "partial QMD rows" pattern): with no local
  // token overlap the lexical sibling cannot win the race and cancel QMD, so
  // the hot path serves and the cache primes deterministically. The latency
  // assertion targets the WARM call, which runs on the default ceiling
  // exactly as production serves it.
  const cold = await recall("xylophone nebula", { topK: 2, deadlineMs: 30_000 });
  assert.ok(cold.result.sourcesUsed.includes("hot_qmd"), "cold recall primed the QMD cache");
  t.diagnostic(`cold recall: ${cold.elapsed.toFixed(1)} ms`);

  const warm = await recall("xylophone nebula", { topK: 2 });
  t.diagnostic(`warm recall: ${warm.elapsed.toFixed(1)} ms`);
  assert.ok(
    warm.elapsed < WARM_RECALL_ASSERT_MS,
    `warm recall took ${warm.elapsed.toFixed(1)} ms, must stay under ${WARM_RECALL_ASSERT_MS} ms (target ${WARM_RECALL_TARGET_MS} ms)`,
  );
  assert.deepEqual(warm.result.memoryIds, [id]);
  assert.ok(warm.result.sourcesUsed.includes("hot_qmd"), "warm recall serves the primed QMD rows");
  assert.equal(warm.result.fallbackUsed, false, "a warm recall must not degrade to fallback");
});

test("repeated warm recalls keep serving under the sub-1s target (steady-state budget)", async (t) => {
  const { id, recall } = await fixture(t);
  // Same no-overlap priming as test 1 (deterministic hot_qmd service), then
  // steady-state warm calls on the default ceiling.
  await recall("xylophone nebula", { topK: 2, deadlineMs: 30_000 }); // prime
  for (let i = 0; i < 3; i++) {
    const warm = await recall("xylophone nebula", { topK: 2 });
    t.diagnostic(`warm recall #${i + 1}: ${warm.elapsed.toFixed(1)} ms`);
    assert.deepEqual(warm.result.memoryIds, [id]);
    assert.ok(
      warm.elapsed < WARM_RECALL_ASSERT_MS,
      `steady-state warm recall #${i + 1} took ${warm.elapsed.toFixed(1)} ms, must stay under ${WARM_RECALL_ASSERT_MS} ms`,
    );
  }
});

test("the interactive ceiling math keeps the QMD + local-read budgets inside the sub-1s envelope", () => {
  const ceiling = resolveInteractiveBudgetCeilingMs();
  assert.equal(ceiling, QMD_MS_DEFAULT + LOCAL_READ_MS_DEFAULT,
    "default ceiling is the QMD + local-read budget sum (650 ms)");
  assert.ok(ceiling < WARM_RECALL_TARGET_MS,
    `default interactive ceiling ${ceiling} ms must fit inside the ${WARM_RECALL_TARGET_MS} ms warm target`);
  assert.ok(ceiling >= INTERACTIVE_RECALL_MS, "the ceiling never drops below the interactive reserve");
});

test("a raised env budget raises the ceiling per call without a re-import", (t) => {
  const priorQmd = process.env.REMNIC_RECALL_QMD_MS;
  const priorLocal = process.env.REMNIC_RECALL_LOCAL_READ_MS;
  t.after(() => {
    if (priorQmd === undefined) delete process.env.REMNIC_RECALL_QMD_MS;
    else process.env.REMNIC_RECALL_QMD_MS = priorQmd;
    if (priorLocal === undefined) delete process.env.REMNIC_RECALL_LOCAL_READ_MS;
    else process.env.REMNIC_RECALL_LOCAL_READ_MS = priorLocal;
  });
  const baseline = resolveInteractiveBudgetCeilingMs();
  process.env.REMNIC_RECALL_QMD_MS = "900";
  assert.equal(resolveInteractiveBudgetCeilingMs(), 900 + LOCAL_READ_MS_DEFAULT,
    "the ceiling tracks the env-resolved QMD budget");
  process.env.REMNIC_RECALL_LOCAL_READ_MS = "500";
  assert.equal(resolveInteractiveBudgetCeilingMs(), 1_400, "both budgets sum into the ceiling");
  delete process.env.REMNIC_RECALL_LOCAL_READ_MS;
  assert.equal(resolveInteractiveBudgetCeilingMs(), 1_150, "QMD override alone still raises the ceiling");
  delete process.env.REMNIC_RECALL_QMD_MS;
  assert.equal(resolveInteractiveBudgetCeilingMs(), baseline, "removing the override restores the default");
});
