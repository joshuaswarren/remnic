/**
 * COS-825 — the observe durable-buffer flush is a subset barrier.
 *
 * `ingestReplayBatchBuffered` used to end with a full durability barrier
 * (`flushPendingSave({ throwOnFailure: true })` with no `allowDeferral`), so
 * every observe force-rewrote EVERY dirty session — including large sessions
 * rate-limited by #3389 — and forced the ~1.16 MB admission-idempotency file
 * past its coalescing interval. Under observe traffic that made the
 * durable-buffer stage 10-16 s per request.
 *
 * The fix: the flush forces exactly the sessions this observe admitted (their
 * turns must be durable before the 202) and lets everything else keep its
 * steady-state deferral with the armed retry.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { ingestReplayBatchBuffered } from "./orchestration/turn-ingestion-buffered.js";
import { SmartBuffer } from "./buffer.js";
import { parseConfig } from "./config.js";
import { BUFFER_SESSION_DEFER_MIN_BYTES } from "./buffer-persistence.js";
import type { BufferEntryState, BufferState, BufferTurn } from "./types.js";

const BIG_CONTENT = "x".repeat(BUFFER_SESSION_DEFER_MIN_BYTES);

function makeTurn(sessionKey: string, content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-12-02T12:00:00.000Z", sessionKey };
}

function bigEntry(): BufferEntryState {
  return { turns: [makeTurn("big", BIG_CONTENT)], lastExtractionAt: null, extractionCount: 0 };
}

function emptyState(): BufferState {
  return { turns: [], lastExtractionAt: null, extractionCount: 0 };
}

class CountingStorage {
  readonly writes = new Map<string, number>();
  private initial: BufferState;

  constructor(initial: BufferState) {
    this.initial = initial;
  }

  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.initial);
  }

  async saveBuffer(state: BufferState): Promise<void> {
    this.initial = structuredClone(state);
  }

  async saveBufferSession(key: string, _entry: BufferEntryState): Promise<void> {
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1);
  }

  async deleteBufferSession(): Promise<void> {}

  isBufferSessionClaimed(): boolean {
    return false;
  }

  writeCount(key: string): number {
    return this.writes.get(key) ?? 0;
  }
}

test("COS-825 the observe ingest does not force unrelated deferred sessions", async () => {
  const state = emptyState();
  state.entries = { big: bigEntry() };
  const storage = new CountingStorage(state);
  const buffer = new SmartBuffer(
    parseConfig({ triggerMode: "every_n", bufferMaxTurns: 1_000, bufferSaveDebounceMs: 0 }),
    storage,
  );

  await buffer.addTurn("big", makeTurn("big", "more")); // first write lands
  await buffer.addTurn("big", makeTurn("big", "more")); // large + recent: deferred
  assert.equal(storage.writeCount("big"), 1);

  await ingestReplayBatchBuffered(
    {
      config: parseConfig({ memoryDir: "/tmp/remnic-observe-flush" }),
      buffer,
      lcmEngine: null,
      queueBufferedExtraction: async () => {},
    },
    new Map([["small", [makeTurn("small", "tiny observe turn")]]]),
    { archiveLcm: false, writeNamespaceOverride: "test-ns" },
  );

  assert.ok(storage.writeCount("small") >= 1, "the admitted session is durable before the ack");
  assert.equal(storage.writeCount("big"), 1, "the unrelated large session was not forced by the observe");

  // The deferred tail still lands on a real barrier.
  await buffer.save();
  assert.equal(storage.writeCount("big"), 2, "a full barrier flushes the deferred session");
});

test("COS-825 the observe flush forces a recently-persisted large admitted session", async () => {
  // The review finding: deferral requires lastPersistedAt, so a never-persisted
  // admitted session always writes regardless of forceKeys. Admit into a large
  // session that WAS persisted within the defer interval — the forced path is
  // the only thing keeping its turns durable before the ack.
  const state = emptyState();
  state.entries = { hot: bigEntry() };
  const storage = new CountingStorage(state);
  const buffer = new SmartBuffer(
    parseConfig({ triggerMode: "every_n", bufferMaxTurns: 1_000, bufferSaveDebounceMs: 0 }),
    storage,
  );

  await buffer.addTurn("hot", makeTurn("hot", "more")); // first write lands (lastPersistedAt set)
  await buffer.addTurn("hot", makeTurn("hot", "more")); // large + recent: deferred, stays dirty
  assert.equal(storage.writeCount("hot"), 1);

  await ingestReplayBatchBuffered(
    {
      config: parseConfig({ memoryDir: "/tmp/remnic-observe-flush" }),
      buffer,
      lcmEngine: null,
      queueBufferedExtraction: async () => {},
    },
    new Map([["hot", [makeTurn("hot", "more observe turn")]]]),
    { archiveLcm: false, writeNamespaceOverride: "test-ns" },
  );

  assert.equal(storage.writeCount("hot"), 2, "the admitted turns of a large recent session are durable before the ack");
});
