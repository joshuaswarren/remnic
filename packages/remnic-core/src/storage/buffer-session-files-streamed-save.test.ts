/**
 * Streamed session-file writes (extraction buffer bound, wFN 2026-12-08).
 *
 * Why: `BufferSessionFiles.save` serialized the whole session entry with ONE
 * `JSON.stringify({ key, ...entry })` — a 139k-turn session (~500 bytes per
 * turn) built a 67.4 MB string in memory on every durability barrier (wFN
 * 2026-12-08 heap snapshot, session pi:01a250cf-…), and the drain-tombstone
 * rewrite rebuilt the same giant string. The fix streams the write chunk by
 * chunk (coalesced at or under 1 MiB) through an optional
 * `BufferFileIo.writeChunks` seam, mirroring #3792's `readChunks`; the real io
 * keeps the atomic tmp+rename contract via `writeMaybeEncryptedFileFromChunks`.
 *
 * Bounds pinned here:
 *   - saving a 139k-turn session never builds one string over the 1 MiB bound
 *     (injected writer records the largest string/chunk it was handed);
 *   - streamed bytes are byte-identical to the legacy whole-string serialization;
 *   - the streamed file loads back to the same entry (round trip);
 *   - the drain-tombstone rewrite streams too;
 *   - io doubles without writeChunks keep the legacy whole-string path.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BufferSessionFiles, bufferSessionFileName, type BufferFileIo } from "./buffer-session-files.js";
import { BufferDrainClaims } from "./buffer-drain-claims.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

// The serializer's coalescing bound (STREAM_CHUNK_BYTES in
// buffer-session-files.ts). Local copy so this suite runs unchanged against a
// pristine origin/main, where the behavior test must FAIL at the assertion.
const STREAM_CHUNK_BYTES = 1 << 20;

function turn(content: string, sessionKey = "pi:big"): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-01T00:00:00.000Z", sessionKey };
}

function bigEntry(turnCount: number, contentBytes = 400): BufferEntryState {
  return {
    turns: Array.from(
      { length: turnCount },
      (_, i) => turn(`t${i} ${"x".repeat(contentBytes)}`, `pi:big-${i}`),
    ),
    lastExtractionAt: null,
    extractionCount: 3,
    retainedTurns: [turn("retained", "pi:big-retained")],
  };
}

function canonicalEntry(): BufferEntryState {
  return {
    turns: [turn("hello", "pi:c-1"), turn("world", "pi:c-2")],
    lastExtractionAt: "2026-12-08T12:00:00.000Z",
    extractionCount: 2,
  };
}

/** Plain-fs io recording the largest string handed to write() and the largest
 *  chunk handed to writeChunks(). Whole-string recording is scoped to session
 *  files (`s-*.json`): claim-body/inbox writes legitimately use write(). */
class RecordingIo {
  largestWriteStringBytes = 0;
  writeCalls = 0;
  largestChunkBytes = 0;
  chunkCount = 0;

  async read(filePath: string): Promise<string> {
    return readFileSync(filePath, "utf8");
  }

  async write(filePath: string, content: string): Promise<void> {
    const name = path.basename(filePath);
    // Only OWNER session files (`<buffer>/s-*.json`) must stream; claim bodies
    // live in `<buffer>/drain/` and are the drainer's writes (#3792 scope).
    if (name.startsWith("s-") && filePath.endsWith(".json") && !path.dirname(filePath).endsWith("drain")) {
      this.largestWriteStringBytes = Math.max(this.largestWriteStringBytes, Buffer.byteLength(content));
    }
    this.writeCalls += 1;
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  async append(filePath: string, content: string): Promise<void> {
    mkdirSync(path.dirname(filePath), { recursive: true });
    appendFileSync(filePath, content);
  }

  async writeChunks(filePath: string, chunks: Iterable<string>): Promise<void> {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      for (const chunk of chunks) {
        this.largestChunkBytes = Math.max(this.largestChunkBytes, Buffer.byteLength(chunk, "utf8"));
        this.chunkCount += 1;
        appendFileSync(tmp, chunk);
      }
      renameSync(tmp, filePath);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

function newFiles(io: BufferFileIo) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-streamed-save-"));
  return {
    files: new BufferSessionFiles(stateDir, io),
    stateDir,
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

test("saving a 139k-turn session never builds one string over the 1 MiB bound", async () => {
  const io = new RecordingIo();
  const { files, cleanup } = newFiles(io);
  try {
    const entry = bigEntry(139_000);
    await files.save("pi:01a250cf-89a9", entry);

    assert.ok(
      io.largestChunkBytes > 0,
      "the session body must stream through writeChunks",
    );
    assert.ok(
      io.largestChunkBytes <= STREAM_CHUNK_BYTES,
      `largest chunk was ${io.largestChunkBytes} bytes; bound is ${STREAM_CHUNK_BYTES}`,
    );
    assert.equal(
      io.largestWriteStringBytes,
      0,
      `save() handed write() a whole ${io.largestWriteStringBytes}-byte string instead of streaming`,
    );
    assert.equal(io.writeCalls, 0, "the body must not take the whole-string path");

    const loaded = await files.load();
    const roundTripped = loaded.entries?.["pi:01a250cf-89a9"];
    assert.ok(roundTripped, "the streamed session file loads back");
    assert.equal(roundTripped.turns.length, 139_000);
    assert.deepEqual(roundTripped.turns[0], entry.turns[0]);
    assert.deepEqual(roundTripped.turns[138_999], entry.turns[138_999]);
    assert.deepEqual(roundTripped.retainedTurns, entry.retainedTurns);
    assert.equal(roundTripped.lastExtractionAt, null);
    assert.equal(roundTripped.extractionCount, 3);
  } finally {
    cleanup();
  }
});

test("streamed bytes are byte-identical to the legacy whole-string serialization", async () => {
  const io = new RecordingIo();
  const { files, stateDir, cleanup } = newFiles(io);
  try {
    const entry: BufferEntryState = { ...canonicalEntry(), retainedTurns: [turn("kept", "pi:c-0")] };
    await files.save("pi:canonical", entry);
    const onDisk = readFileSync(path.join(stateDir, "buffer", bufferSessionFileName("pi:canonical")), "utf8");
    assert.equal(onDisk, JSON.stringify({ key: "pi:canonical", ...entry }));
  } finally {
    cleanup();
  }
});

test("a chunk never spans two turns; a large turn may exceed the coalescing bound alone", async () => {
  const io = new RecordingIo();
  const { files, cleanup } = newFiles(io);
  try {
    const entry: BufferEntryState = {
      turns: [turn("x".repeat(3 * STREAM_CHUNK_BYTES), "pi:huge-1"), ...bigEntry(50).turns],
      lastExtractionAt: null,
      extractionCount: 0,
    };
    await files.save("pi:mixed", entry);
    // The one huge turn yields a chunk of its own size; every other chunk is
    // at or under the bound. No chunk may exceed bound + one turn.
    const perTurnCeiling = 3 * STREAM_CHUNK_BYTES + 4_096;
    assert.ok(io.largestChunkBytes <= perTurnCeiling, `largest chunk ${io.largestChunkBytes}`);
    assert.ok(io.chunkCount >= 2, "the entry streamed in multiple chunks");
    const loaded = await files.load();
    assert.equal(loaded.entries?.["pi:mixed"]?.turns.length, 51);
  } finally {
    cleanup();
  }
});

test("the drain-tombstone rewrite streams instead of building a whole-entry string", async () => {
  const io = new RecordingIo();
  const { files, stateDir, cleanup } = newFiles(io);
  const claims = new BufferDrainClaims(stateDir, io);
  try {
    await files.save("pi:tomb", bigEntry(4_000));
    const lease = {
      ownerId: "worker-1",
      pid: process.pid,
      host: hostname(),
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      leaseMs: 60_000,
    };
    assert.equal(await claims.claimFromSessionFile("pi:tomb", lease), "claimed");
    const loaded = await claims.load("pi:tomb");
    assert.ok(loaded);
    await claims.writeEntry("pi:tomb", lease.ownerId, { turns: [], lastExtractionAt: null, extractionCount: 0 }, loaded.entry);
    await claims.releaseLease("pi:tomb", lease.ownerId);

    const outcome = await files.save("pi:tomb", bigEntry(4_000));
    assert.equal(outcome.status, "saved", "the acked tombstone is consumed");
    assert.equal(io.largestWriteStringBytes, 0, "the tombstone rewrite must stream");
    assert.ok(io.largestChunkBytes > 0 && io.largestChunkBytes <= STREAM_CHUNK_BYTES);
    assert.equal((await claims.load("pi:tomb")) === null, true, "the tombstone is gone after the consume");
  } finally {
    cleanup();
  }
});

test("io without writeChunks keeps the legacy whole-string write", async () => {
  const recording = new RecordingIo();
  const legacy = {
    read: (p: string) => recording.read(p),
    write: (p: string, content: string) => recording.write(p, content),
    append: (p: string, content: string) => recording.append(p, content),
  };
  const { files, stateDir, cleanup } = newFiles(legacy);
  try {
    const entry = canonicalEntry();
    await files.save("pi:legacy", entry);
    const onDisk = readFileSync(path.join(stateDir, "buffer", bufferSessionFileName("pi:legacy")), "utf8");
    assert.equal(onDisk, JSON.stringify({ key: "pi:legacy", ...entry }));
    assert.equal(recording.largestWriteStringBytes > 0, true, "the fallback used the whole-string write");
    const loaded = await files.load();
    assert.equal(loaded.entries?.["pi:legacy"]?.turns.length, 2);
  } finally {
    cleanup();
  }
});
