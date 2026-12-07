/**
 * Per-session incremental buffer persistence (SmartBuffer layer).
 *
 * Pins the hot-path contract on top of the storage primitives tested in
 * storage-buffer-sessions.test.ts:
 *
 *   - a storage that exposes saveBufferSession/deleteBufferSession gets
 *     INCREMENTAL saves: only the sessions whose state actually changed are
 *     written, only on boundaries that need durability;
 *   - sessions whose state did not change are never rewritten;
 *   - eviction and resetToEmpty delete the corresponding session files;
 *   - a legacy storage (only loadBuffer/saveBuffer) keeps the exact old
 *     whole-state behavior — existing deployments and test doubles are
 *     unaffected.
 *
 * All saves flow through SmartBuffer's mutation chain, so there is exactly
 * one writer per session file.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { SmartBuffer, BufferAdmissionRefusedError } from "./buffer.js";
import { parseConfig } from "./config.js";
import { StorageManager } from "./storage.js";
import type { BufferEntryState, BufferState, BufferTurn } from "./types.js";

interface SessionFileRecord {
  entry: BufferEntryState;
  writeCount: number;
}

/**
 * Storage double implementing the incremental per-session surface. Records
 * per-session writes/deletes and whole-state saves separately so tests can
 * assert exactly which files the hot path touched.
 */
class IncrementalStorage {
  readonly sessions = new Map<string, SessionFileRecord>();
  readonly deleted: string[] = [];
  wholeStateSaves = 0;
  private initial: BufferState;

  constructor(initial: BufferState) {
    this.initial = initial;
  }

  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.initial);
  }

  async saveBuffer(state: BufferState): Promise<void> {
    this.wholeStateSaves += 1;
    this.initial = structuredClone(state);
  }

  async saveBufferSession(key: string, entry: BufferEntryState): Promise<void> {
    const record = this.sessions.get(key) ?? { entry, writeCount: 0 };
    record.entry = structuredClone(entry);
    record.writeCount += 1;
    this.sessions.set(key, record);
  }

  async deleteBufferSession(key: string): Promise<void> {
    this.deleted.push(key);
    this.sessions.delete(key);
  }
}

/**
 * Storage double implementing ONLY the legacy whole-state surface — every
 * pre-existing test double in the repo looks like this from SmartBuffer's
 * point of view, and must keep working unchanged.
 */
class LegacyOnlyStorage {
  wholeStateSaves = 0;
  lastSaved: BufferState | null = null;

  constructor(private initial: BufferState) {}

  async loadBuffer(): Promise<BufferState> {
    return structuredClone(this.initial);
  }

  async saveBuffer(state: BufferState): Promise<void> {
    this.wholeStateSaves += 1;
    this.lastSaved = structuredClone(state);
  }
}

function makeTurn(sessionKey: string, content: string): BufferTurn {
  return {
    role: "user",
    content,
    timestamp: "2026-10-29T12:00:00.000Z",
    sessionKey,
  };
}

function emptyState(): BufferState {
  return { turns: [], lastExtractionAt: null, extractionCount: 0 };
}

test("steady-state observe persists only the active session's file", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "alpha"));
  await buffer.flushPendingSave();
  assert.equal(storage.wholeStateSaves, 0, "hot path fell back to whole-state save");
  assert.equal(storage.sessions.get("thread-a")?.writeCount, 1);
  assert.equal(storage.sessions.get("thread-a")?.entry.turns[0]?.content, "alpha");

  await buffer.addTurn("thread-b", makeTurn("thread-b", "beta"));
  await buffer.flushPendingSave();
  assert.equal(storage.sessions.get("thread-b")?.writeCount, 1);
  // Session A's turn did NOT touch session A's file again.
  assert.equal(storage.sessions.get("thread-a")?.writeCount, 1, "unchanged session file was rewritten");
});

test("a second turn in the same session rewrites only that session's file", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "one"));
  await buffer.flushPendingSave();
  await buffer.addTurn("thread-a", makeTurn("thread-a", "two"));
  await buffer.flushPendingSave();

  const record = storage.sessions.get("thread-a");
  assert.equal(record?.writeCount, 2);
  assert.equal(record?.entry.turns.length, 2);
});

test("extraction-boundary turn persists inline and durably", async () => {
  const storage = new IncrementalStorage(emptyState());
  // bufferMaxTurns: 1 → the very first turn triggers extract_batch.
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 1 }), storage);

  const outcome = await buffer.addTurnWithOutcome("thread-a", makeTurn("thread-a", "trigger"));
  assert.equal(outcome.decision, "extract_batch");
  // Inline save already ran inside the mutation — no flush needed.
  assert.equal(storage.sessions.get("thread-a")?.writeCount, 1);
  assert.equal(storage.wholeStateSaves, 0, "extraction boundary fell back to whole-state save");
});

test("clearAfterExtraction persists the cleared session state", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "alpha"));
  await buffer.flushPendingSave();
  const before = storage.sessions.get("thread-a")?.writeCount ?? 0;

  await buffer.clearAfterExtraction("thread-a");
  const record = storage.sessions.get("thread-a");
  assert.equal(record?.writeCount, before + 1, "clearAfterExtraction did not persist the session");
  assert.equal(record?.entry.turns.length, 0);
  assert.equal(record?.entry.extractionCount, 1);
});

test("empty evicted sessions get their files deleted", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100, bufferMaxSessions: 4 }), storage);

  // Clear one persisted entry to make it genuinely empty. Accepted-capture
  // admission may reclaim this slot, but never a session with buffered turns.
  await buffer.addTurn("empty-old", makeTurn("empty-old", "will be extracted"));
  await buffer.flushPendingSave();
  await buffer.clearAfterExtraction("empty-old");
  await buffer.addTurnBounded("native-1", makeTurn("native-1", "native 1"));
  await buffer.addTurnBounded("native-2", makeTurn("native-2", "native 2"));
  await buffer.flushPendingSave();

  const accepted = await buffer.addTurnBounded("accepted", {
    ...makeTurn("accepted", "durable accepted"),
    acceptedCapture: true,
  });
  assert.notEqual(accepted, null, "empty entry should be reclaimed to admit accepted capture");
  await buffer.flushPendingSave();
  assert.ok(storage.deleted.includes("empty-old"), "reclaimed empty entry's file was not deleted");
  assert.equal(buffer.getTurns("native-1").length, 1);
  assert.equal(buffer.getTurns("native-2").length, 1);
});

test("the default entry cap leaves headroom for live sessions during backlog drains (#3303)", async () => {
  // w9C: live session captures were dropped when the extraction worker was busy
  // on a backlog doc and the 200-session default cap refused new sessions. The
  // default must leave enough headroom that live captures survive a backlog.
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  for (let i = 0; i < 200; i++) {
    await buffer.addTurnBounded(`backlog-${i}`, makeTurn(`backlog-${i}`, `backlog doc ${i}`));
  }
  await buffer.flushPendingSave();

  // A live session arriving while the backlog occupies 200 entries must be
  // admitted, not dropped.
  const outcome = await buffer.addTurnBounded("live-session", makeTurn("live-session", "live turn"));
  assert.notEqual(outcome, null, "a live session at the default cap must not be dropped");
});

test("resetToEmpty drops every session file on the next persist", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "alpha"));
  await buffer.flushPendingSave();
  buffer.resetToEmpty();
  await buffer.flushPendingSave();
  // resetToEmpty marks every known key for deletion; deleting a key whose
  // file never existed is an ENOENT no-op on real storage (covered in the
  // storage contract tests). The session that HAD a file must be gone.
  assert.ok(storage.deleted.includes("thread-a"));
  assert.equal(storage.sessions.size, 0);
});

test("retained turns survive the per-session persist", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "alpha"));
  await buffer.flushPendingSave();
  await buffer.retainDeferredTurns("thread-a", [makeTurn("thread-a", "alpha")], 5);
  await buffer.flushPendingSave();

  const record = storage.sessions.get("thread-a");
  assert.equal(record?.entry.retainedTurns?.length, 1, "retained turns were not persisted");
  assert.equal(record?.entry.retainedTurns?.[0]?.content, "alpha");
});

test("retained-only dead-letter clear persists the removal on session-capable storage (#3757)", async () => {
  const retained = makeTurn("thread-a", "judge-deferred copy");
  const storage = new IncrementalStorage({
    turns: [],
    lastExtractionAt: null,
    extractionCount: 0,
    entries: {
      "thread-a": { turns: [], retainedTurns: [retained], lastExtractionAt: null, extractionCount: 0 },
    },
  });
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  // The window contains only the retained copy — no live turn matches. The
  // removal must still mark the session dirty: per-session persist writes
  // only dirty keys, so a silent in-memory drop would resurrect the copies
  // on restart and re-poison the next extraction window.
  await buffer.clearAfterExtraction("thread-a", [retained], { dropRetainedTurns: true });

  const record = storage.sessions.get("thread-a");
  assert.ok(record, "retained-only removal never reached saveBufferSession — restart resurrects the copies");
  assert.equal(record.entry.retainedTurns, undefined, "dropped retained copies must not be persisted");
});

test("buffer state survives a restart through per-session files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "remnic-bufio-restart-"));
  try {
    const storage = new StorageManager(root);
    const config = parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 });
    const first = new SmartBuffer(config, storage);
    await first.addTurn("thread-a", makeTurn("thread-a", "alpha"));
    await first.addTurn("thread-b", makeTurn("thread-b", "beta"));
    await first.flushPendingSave();

    // A fresh process reads the buffer back from the per-session files.
    const second = new SmartBuffer(config, storage);
    await second.load();
    assert.equal(second.getTurns("thread-a").length, 1);
    assert.equal(second.getTurns("thread-a")[0]?.content, "alpha");
    assert.equal(second.getTurns("thread-b")[0]?.content, "beta");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy-only storage keeps the whole-state saveBuffer behavior", async () => {
  const storage = new LegacyOnlyStorage(emptyState());
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100 }), storage);

  await buffer.addTurn("thread-a", makeTurn("thread-a", "alpha"));
  await buffer.flushPendingSave();
  await buffer.addTurn("thread-b", makeTurn("thread-b", "beta"));
  await buffer.flushPendingSave();

  assert.ok(storage.wholeStateSaves >= 2, "legacy storage did not receive whole-state saves");
  assert.equal(storage.lastSaved?.entries?.["thread-a"]?.turns[0]?.content, "alpha");
  assert.equal(storage.lastSaved?.entries?.["thread-b"]?.turns[0]?.content, "beta");
});

test("durable capture at the entry cap is refused without evicting native backlog (COS-244c)", async () => {
  const storage = new IncrementalStorage(emptyState());
  const buffer = new SmartBuffer(
    parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100, bufferMaxSessions: 4 }),
    storage,
  );
  // default + 3 native sessions = 4 = cap.
  for (let i = 0; i < 3; i++) await buffer.addTurn(`native-${i}`, makeTurn(`native-${i}`, `native ${i}`));
  await buffer.flushPendingSave();

  const accepted = (key: string): BufferTurn => ({ ...makeTurn(key, "accepted"), acceptedCapture: true });
  assert.equal(await buffer.addTurnBounded("accepted-0", accepted("accepted-0")), null);
  await buffer.flushPendingSave();
  assert.equal(storage.deleted.length, 0, "accepted refusal must not evict native session files");
  for (let i = 0; i < 3; i++) {
    assert.ok(buffer.getTurns(`native-${i}`).some((turn) => turn.content === `native ${i}`));
  }
  assert.equal(buffer.getTurns("accepted-0").length, 0, "refused capture was never accepted");
});

test("at-cap admission evicts nothing when eviction cannot free a slot (COS-244c)", async () => {
  // Cap lowered below the accepted backlog: admission must refuse without dropping native work.
  const accepted = (key: string): BufferTurn => ({ ...makeTurn(key, "accepted"), acceptedCapture: true });
  const entry = (turn: BufferTurn): BufferEntryState => ({ turns: [turn], lastExtractionAt: null, extractionCount: 0 });
  const accKeys = ["acc-0", "acc-1", "acc-2", "acc-3"];
  const entries = Object.fromEntries([
    ["native", entry(makeTurn("native", "native"))],
    ...accKeys.map((key) => [key, entry(accepted(key))] as const),
  ]);
  const storage = new IncrementalStorage({ ...emptyState(), entries });
  const buffer = new SmartBuffer(parseConfig({ triggerMode: "every_n", bufferMaxTurns: 100, bufferMaxSessions: 4 }), storage);
  assert.equal(await buffer.addTurnBounded("new", accepted("new")), null);
  await buffer.flushPendingSave();
  assert.ok(!storage.deleted.includes("native"), "native entry evicted although admission was still refused");
});
