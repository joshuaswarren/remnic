import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import test from "node:test";
import { z } from "zod";
import { EngramAccessHttpServer } from "./access-http.js";
import { EngramAccessService } from "./access-service.js";
import type { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import { ContentHashIndex } from "./storage/content-hash-index.js";
import type { PluginConfig } from "./types.js";

function captureService(host: Pick<Orchestrator, "getStorage"> & { config: Partial<PluginConfig> }) {
  // SAFETY: this fixture exercises only unscoped memory_store and live, which require config and getStorage.
  return new EngramAccessService(host as Orchestrator);
}

test("concurrent HTTP fact captures keep the listener live and acknowledge durable writes", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-post-load-"));
  const storage = new StorageManager(memoryDir);
  const service = captureService({
    config: { memoryDir, namespacesEnabled: false, defaultNamespace: "global", namespacePolicies: [] },
    getStorage: async () => storage,
  });
  const server = new EngramAccessHttpServer({
    service, host: "127.0.0.1", port: 0, authToken: "test-token",
  });
  const { host, port } = await server.start();
  const base = `http://${host}:${port}/engram/v1`;
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
  const stored = z.object({
    status: z.literal("stored"),
    memoryId: z.string().min(1),
    idempotencyReplay: z.boolean().optional(),
  });
  const burstLimitMs = 30_000;
  const probeLimitMs = 2_000;
  const post = async (i: number) => {
    const content = `Synthetic capture number ${i} for the write load test`;
    const response = await fetch(`${base}/memories`, {
      method: "POST", headers, signal: AbortSignal.timeout(burstLimitMs),
      body: JSON.stringify({ content, category: "fact", namespace: "global", idempotencyKey: `capture-${i}` }),
    });
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload));
    const body = stored.parse(payload);
    return { content, id: body.memoryId, replay: body.idempotencyReplay };
  };
  const lag = monitorEventLoopDelay({ resolution: 10 });
  try {
    const index = await storage.getAuthoritativeFactHashIndex();
    // Seed the index, not thousands of unrelated markdown files. A full
    // reparse used to run once per POST inside the per-directory fact lock.
    for (let i = 0; i < 32_768; i++) index.addFact(`existing synthetic row ${i}`);
    await index.saveMergingWithDisk();
    const file = path.join(memoryDir, "state", "fact-hashes.txt");
    const prefix = await readFile(file);
    const publish = index.saveMergingWithDisk.bind(index);
    const probes: { status: number; acknowledged: number; elapsedMs: number }[] = [];
    let acknowledged = 0;
    const probeLive = async () => {
      const start = performance.now();
      const live = await fetch(`${base}/live`, { headers, signal: AbortSignal.timeout(probeLimitMs) });
      await live.text();
      probes.push({ status: live.status, acknowledged, elapsedMs: performance.now() - start });
    };
    index.saveMergingWithDisk = async () => {
      // Start the clock before publish so a synchronous stall counts against the probe.
      await Promise.all([probeLive(), publish()]);
    };
    lag.enable();
    const started = performance.now();
    const writes = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const written = await post(i);
      acknowledged++;
      return written;
    }));
    const elapsed = performance.now() - started;
    lag.disable();
    t.diagnostic(`8 concurrent POSTs: ${elapsed.toFixed(0)} ms, max event-loop delay ${(lag.max / 1e6).toFixed(1)} ms`);
    assert.equal(probes.length, writes.length, "probe each publish in the burst");
    assert.equal(probes[0].acknowledged, 0, "listener responds before the first acknowledgement");
    for (const { status, elapsedMs } of probes) {
      assert.equal(status, 200);
      assert.ok(elapsedMs < probeLimitMs, `/live took ${elapsedMs.toFixed(1)} ms during publish`);
    }
    assert.ok(elapsed < burstLimitMs, "the burst must finish within a client timeout");
    const published = await readFile(file);
    assert.ok(published.subarray(0, prefix.length).equals(prefix), "existing rows must not be rebuilt per POST");
    const disk = new ContentHashIndex(path.dirname(file));
    await disk.load();
    const reopened = new StorageManager(memoryDir);
    const files = await reopened.readAllMemories();
    assert.equal(files.length, writes.length);
    for (const { id, content } of writes) {
      assert.equal(files.find((m) => m.frontmatter.id === id)?.content, content);
      assert.ok(disk.has(content));
    }
    const retry = await post(0);
    assert.equal(retry.replay, true);
    assert.equal(retry.id, writes[0].id);
  } finally {
    lag.disable();
    await server.stop();
    await rm(memoryDir, { recursive: true, force: true });
  }
});
