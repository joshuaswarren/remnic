/** Run unchanged on both revisions: node --conditions=remnic-source --import tsx packages/remnic-core/scripts/bench-recall-http.ts */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EngramAccessHttpServer } from "../src/access-http.js";
import { EngramAccessService, type EngramAccessRecallResponse } from "../src/access-service.js";
import { parseConfig } from "../src/config.js";
import { rebuildMemoryProjection } from "../src/maintenance/rebuild-memory-projection.js";
import { Orchestrator } from "../src/orchestrator.js";

const memoryDir = await mkdtemp(path.join(tmpdir(), "recall-http-"));
const orchestrator = new Orchestrator(parseConfig({
  memoryDir, workspaceDir: path.join(memoryDir, "workspace"), qmdEnabled: false,
  embeddingFallbackEnabled: false, namespacesEnabled: false, sharedContextEnabled: false,
}));
const server = new EngramAccessHttpServer({
  service: new EngramAccessService(orchestrator), authToken: "fixture", port: 0,
  adminConsoleEnabled: false, recallFastPathTtlMs: 0,
});
try {
  // Stable IDs and timestamps make the ordered wire results comparable across processes.
  const dir = path.join(memoryDir, "facts", "2026-01-02");
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < 48; i++) {
    const id = `fact-1767312000000-${String(i).padStart(4, "0")}`;
    const parts = Array.from({ length: 16 }, (_, j) => `component${i * 16 + j}`);
    await writeFile(path.join(dir, `${id}.md`), `---
id: ${id}
category: fact
created: 2026-01-02T00:00:00.000Z
updated: 2026-01-02T00:00:00.000Z
source: synthetic
confidence: 0.9
tags: [launch]
---
Subject${i} reviews the launch protocol for group${i % 3} before release: ${parts.join(" ")}.
`);
  }
  // The hot cache deliberately won't reuse a file changed in the last two seconds.
  await delay(2_100);
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  const { port } = await server.start();
  const storage = await orchestrator.getStorage();
  await storage.readAllMemories();
  const read = storage.readMemoryByPath.bind(storage);
  let reads = 0;
  storage.readMemoryByPath = file => { reads++; return read(file); };
  for (const source of ["local_lexical", "local_fts5"]) {
    if (source === "local_fts5") await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
    const digest = createHash("sha256");
    const times: number[] = [];
    let totalReads = 0;
    for (let i = -6; i < 51; i++) {
      const query = `Which launch protocol does group${(i + 6) % 3} follow?`;
      reads = 0;
      const start = performance.now();
      const response = await fetch(`http://127.0.0.1:${port}/engram/v1/recall`, {
        method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
        body: JSON.stringify({ query, sessionKey: "benchmark", mode: "full", topK: 8 }),
      });
      assert.equal(response.status, 200);
      // SAFETY: the fixture owns the server and verifies the response below.
      const { memoryIds, results, context, sourcesUsed, fallbackUsed } = await response.json() as EngramAccessRecallResponse;
      const elapsed = performance.now() - start;
      assert.ok(sourcesUsed.includes(source), sourcesUsed.join(","));
      assert.equal(memoryIds.length, 8);
      assert.deepEqual(results.map(row => row.id), memoryIds);
      if (i < 0) continue;
      times.push(elapsed);
      totalReads += reads;
      digest.update(JSON.stringify({ memoryIds, results, context, sourcesUsed, fallbackUsed }).replaceAll(memoryDir, ""));
    }
    times.sort((a, b) => a - b);
    console.log(source, { p50Ms: times[25], p95Ms: times[48], readsPerRequest: totalReads / times.length, digest: digest.digest("hex") });
  }
} finally {
  await server.stop();
  await orchestrator.destroy();
  await rm(memoryDir, { recursive: true, force: true, maxRetries: 5 });
}
