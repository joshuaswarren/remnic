import assert from "node:assert/strict";
import test from "node:test";
import { EngramAccessService } from "./access-service.js";
import { SmartBuffer } from "./buffer.js";
import { wireBacklogScheduler } from "./orchestration/backlog-scheduler.js";
import { Orchestrator } from "./orchestrator.js";
import { StorageManager } from "./storage.js";
import { cleanupDir, makeLifecycleConfig, mkTempMemoryDir, singleFactResult, stubExtraction } from "./testing/orchestrator-lite.js";
import type { BufferEntryState, BufferTurn } from "./types.js";

function turn(sessionKey: string, index: number): BufferTurn & { sessionKey: string } {
  return {
    sessionKey, role: "user", timestamp: new Date(1_700_000_000_000 + index).toISOString(),
    content: `The observation for ${sessionKey} has sequence number ${index}.`,
  };
}

const background = { triggerMode: "every_n", bufferMaxTurns: 100, extractionQueueConcurrency: 1 };

test("observe: 4,000 occupied WAL session entries accept a new session without eviction or duplicate replay", async () => {
  const memoryDir = await mkTempMemoryDir("observe-full-wal");
  const owner = new Orchestrator(makeLifecycleConfig(memoryDir, {
    ...background, bufferSessionWalEnabled: true, bufferMaxSessions: 4000,
  }));
  try {
    // SmartBuffer also reserves the legacy default entry. Seed before its lazy load.
    const entries: Record<string, BufferEntryState> = {};
    for (let i = 1; i < 4000; i++) {
      const key = `occupied:${i}`;
      entries[key] = {
        turns: [{ ...turn(key, i), acceptedCapture: true, writeNamespaceOverride: owner.config.defaultNamespace }],
        extractionCount: 0, lastExtractionAt: null,
      };
    }
    await owner.storage.saveBuffer({ entries, turns: [], lastExtractionAt: null, extractionCount: 0 });
    await owner.buffer.load();
    assert.equal(owner.buffer.entryCounts().size, 4000);
    const service = new EngramAccessService(owner);
    const request = {
      sessionKey: "pi:new", idempotencyKey: "full-buffer-retry",
      messages: [{ role: "user" as const, content: "new observation while the worker is down" }],
    };
    assert.equal((await service.observe(request)).accepted, 1);
    assert.equal((await service.observe(request)).accepted, 1);
    assert.equal(owner.buffer.entryCounts().size, 4000);
    assert.equal((await owner.buffer.getBufferSnapshot()).pendingTurnCount, 3999);
    assert.equal(owner.buffer.getTurns("pi:new").length, 0);
    assert.equal(owner.buffer.ingress.snapshot().totals.refused.turns, 0);
    const claims = owner.storage.bufferDrainClaims();
    const listed = await claims.list();
    assert.equal(listed.length, 1);
    const pending = await claims.load(listed[0].key);
    assert.equal(pending?.overflowSessionKey, request.sessionKey);
    assert.deepEqual(pending?.entry.turns.map((t) => t.content), [request.messages[0].content]);
    assert.equal(pending?.entry.turns[0].acceptedCapture, true);
    assert.equal(pending?.entry.turns[0].writeNamespaceOverride, owner.config.defaultNamespace);
  } finally {
    await owner.destroy();
    await cleanupDir(memoryDir);
  }
});

test("observe: a long session spills bounded chunks, restarts with full live backlog and automatically drains every occurrence", async () => {
  const memoryDir = await mkTempMemoryDir("observe-burst");
  const config = makeLifecycleConfig(memoryDir, {
    ...background, bufferMaxSessions: 3, bufferMaxTurnsPerSession: 64, consolidateEveryN: 10000,
  });
  let owner = new Orchestrator(config);
  try {
    const hot = "pi:long";
    const expected = Array.from({ length: 4161 }, (_, i) => turn(hot, i));
    const peer = turn("pi:peer", 0);
    const ingest = (turns: typeof expected, key: string) => owner.ingestReplayBatch(
      turns.map((t) => ({ ...t, source: "openclaw" as const })),
      { extractionMode: "buffered", archiveLcm: false, writeNamespaceOverride: config.defaultNamespace,
        principalOverride: "pi", bufferAdmissionIdempotencyKey: key },
    );
    // No scheduler running yet: model a stalled worker and a full, pre-fix live buffer.
    await ingest(expected.slice(0, 64), "resident");
    await ingest([peer], "peer");
    await ingest(expected.slice(64), "overflow");
    await owner.buffer.flushPendingSave({ throwOnFailure: true });
    assert.equal(owner.buffer.ingress.snapshot().totals.accepted.turns, expected.length + 1);
    assert.equal(owner.buffer.ingress.snapshot().totals.refused.turns, 0);
    assert.equal(owner.buffer.entryCounts().size, 3);
    assert.equal(owner.buffer.getTurns(hot).length, 64);
    await owner.destroy();

    owner = new Orchestrator(config);
    await owner.buffer.load();
    assert.equal((await owner.buffer.getBufferSnapshot()).pendingTurnCount, 65, "restart does not rehydrate spilled turns");
    await ingest(expected.slice(64), "overflow"); // scoped admission key survives restart
    const store = owner.storage.bufferDrainClaims();
    const pending = await store.list();
    assert.equal(pending.reduce((n, claim) => n + claim.turnCount, 0), 4097);
    assert.ok(pending.every((claim) => claim.turnCount > 0 && claim.turnCount <= 64));
    const calls = stubExtraction(owner, (turns) => singleFactResult(`Extracted ${turns[0].content}`));
    const scheduler = wireBacklogScheduler(owner, { pollMs: 3_600_000 });
    scheduler.start();
    try {
      for (let pass = 0; pass < 12; pass++) {
        await scheduler.tickForTest();
        await scheduler.settleForTest();
        if (scheduler.snapshot().counters.processed === pending.length + 2) break;
      }
      assert.equal(scheduler.snapshot().counters.failed, 0);
      assert.equal(scheduler.snapshot().counters.processed, pending.length + 2);
      assert.equal((await owner.buffer.getBufferSnapshot()).pendingTurnCount, 0);
      assert.ok(calls.every((batch) => batch.length <= 64));
      assert.ok(calls.slice(0, 4).flat().some((t) => t.sessionKey === peer.sessionKey), "peer makes progress early");
      const seen = calls.flat();
      assert.equal(seen.length, expected.length + 1);
      assert.deepEqual(seen.map((t) => t.content).sort(), [...expected, peer].map((t) => t.content).sort());
      assert.ok(seen.every((t) => t.sessionKey === hot || t.sessionKey === peer.sessionKey));
      assert.deepEqual((await store.list()).map((claim) => claim.turnCount), [0, 0], "only live tombstones remain");
    } finally {
      await scheduler.stop();
    }
  } finally {
    await owner.destroy();
    await cleanupDir(memoryDir);
  }
});

test("observe: a full character budget spills repeated identical occurrences without touching live state", async () => {
  const memoryDir = await mkTempMemoryDir("observe-char-bound");
  try {
    const config = makeLifecycleConfig(memoryDir, background);
    const storage = new StorageManager(memoryDir);
    const buffer = new SmartBuffer(config, storage, null, { maxPendingChars: 1 });
    const item = { ...turn("pi:hot", 1), acceptedCapture: true, writeNamespaceOverride: "work", principalOverride: "alice" };
    const batch = [{ bufferKey: "pi:hot", turns: [item] }];
    for (let i = 0; i < 5; i++) assert.deepEqual(await buffer.addTurnsBounded(batch), []);
    assert.equal((await buffer.getBufferSnapshot()).pendingTurnCount, 0);
    const claims = storage.bufferDrainClaims();
    const files = await claims.list();
    assert.equal(files.length, 1, "small consecutive overflows share a bounded tail");
    const claim = await claims.load(files[0].key);
    assert.deepEqual(claim?.entry.turns, Array(5).fill(item));
    assert.equal(buffer.ingress.snapshot().totals.accepted.turns, 5);
    assert.equal(buffer.ingress.snapshot().totals.refused.turns, 0);
  } finally {
    await cleanupDir(memoryDir);
  }
});
