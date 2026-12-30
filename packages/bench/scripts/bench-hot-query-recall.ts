/** Run: REMNIC_RECALL_QMD_MS=4000 node --conditions=remnic-source --import tsx packages/bench/scripts/bench-hot-query-recall.ts */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

import { EngramAccessHttpServer, EngramAccessService, Orchestrator, parseConfig, registerHostEmbeddingProvider } from "@remnic/core";
import { rebuildMemoryProjection } from "@remnic/core/maintenance/rebuild-memory-projection";

// The cold request must finish its simulated 1.5 s embedding, not time out into a fallback.
assert.ok(Number(process.env.REMNIC_RECALL_QMD_MS) >= 4000, "Set REMNIC_RECALL_QMD_MS=4000");
const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-hot-query-"));
const semanticQuery = "xylophone nebula";
const recallResult = z.object({ memoryIds: z.array(z.string()), sourcesUsed: z.array(z.string()) });
let queryCalls = 0;
const unregister = registerHostEmbeddingProvider(memoryDir, {
  id: "bench", dimensions: 4,
  async embed(text, options) {
    if (options?.inputType === "query" && text === semanticQuery) {
      queryCalls++;
      await sleep(1500, undefined, { signal: options.signal });
    }
    return [1, 0, 0, 0];
  },
});
const orchestrator = new Orchestrator(parseConfig({
  memoryDir, workspaceDir: path.join(memoryDir, "workspace"), namespacesEnabled: false,
  searchBackend: "orama", oramaEmbeddingDimension: 4, qmdEnabled: true, qmdSearchStrategy: "lex-vec",
  embeddingFallbackEnabled: true, hostEmbeddingProviderEnabled: true, recallEnrichmentDeadlineMs: 4000,
}));
const server = new EngramAccessHttpServer({
  service: new EngramAccessService(orchestrator), port: 0, authToken: "bench-token",
  adminConsoleEnabled: false, recallFastPathTtlMs: 0,
});
try {
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const { id } = await orchestrator.storage.writeMemory("fact", "Citrine launch port is 8312.", { source: "conversation" });
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  assert.ok(await orchestrator.qmd.probe());
  await orchestrator.qmd.update();
  await orchestrator.qmd.embed();
  const { port } = await server.start();
  async function measure(query: string, source: string) {
    const samples: number[] = [];
    let coldCalls = 0;
    const before = queryCalls;
    for (let i = 0; i <= 20; i++) {
      const start = performance.now();
      const response = await fetch(`http://127.0.0.1:${port}/engram/v1/recall`, {
        method: "POST", headers: { authorization: "Bearer bench-token", "content-type": "application/json" },
        // One result under a limit of two prevents a full QMD bundle from masking vector reuse.
        body: JSON.stringify({ query, mode: "full", topK: 2, sessionKey: "bench", deadlineMs: 5000 }),
        signal: AbortSignal.timeout(6000),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-engram-recall-fast-path"), "miss");
      const body = recallResult.parse(await response.json());
      samples.push(performance.now() - start);
      if (i === 0) coldCalls = queryCalls - before;
      assert.deepEqual(body.memoryIds, [id]);
      assert.ok(body.sourcesUsed.includes(source));
    }
    const coldMs = samples.shift();
    samples.sort((a, b) => a - b);
    const p95Ms = samples[18];
    const warmCalls = queryCalls - before - coldCalls;
    console.log(JSON.stringify({ source, coldMs, warmRuns: samples.length, p50Ms: samples[9], p95Ms, coldCalls, warmCalls }));
    if (p95Ms >= 100 || warmCalls !== 0) process.exitCode = 1;
    if (query === semanticQuery) assert.equal(coldCalls, 1);
  }
  await measure(semanticQuery, "hot_qmd");
  orchestrator.qmd.isAvailable = () => false;
  orchestrator.qmd.probe = async () => false;
  await measure("Citrine launch", "local_fts5");
} finally {
  await server.stop();
  await orchestrator.destroy();
  unregister();
  await rm(memoryDir, { recursive: true, force: true });
}
