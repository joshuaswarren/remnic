/**
 * P0 2026-12-20 (live remnic-server saturation): every keyed observe
 * re-read and JSON.parsed the WHOLE access-idempotency state file, because
 * reload({forceRefresh:true}) only skipped when the file was strictly older
 * than the last load. At 512 entries / 382 KB that was ~16 ms of synchronous
 * parse per request on the event loop, which is what starved GET /health and
 * POST /recall. reload now keeps the in-memory snapshot while the file's
 * mtime, size, ctime, dev and inode are all unchanged; a write by another
 * process still re-reads.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { AccessIdempotencyStore, setAccessIdempotencyTestHooks } from "./access-idempotency.js";

type StoredIdempotencyEntry = {
  recordedAt: string;
  requestHash: string;
  response: { ok: string };
};
type StoredIdempotencyState = Record<string, StoredIdempotencyEntry>;

test("an unchanged state file is not re-read on every get", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-idem-cache-"));
  let reads = 0;
  setAccessIdempotencyTestHooks({ onReloadRead: () => { reads += 1; } });
  try {
    const store = new AccessIdempotencyStore(memoryDir);
    await store.put("k", "hash-k", { ok: true });
    const afterPut = reads;

    for (let i = 0; i < 5; i += 1) {
      const got = await store.get("k", "hash-k");
      assert.equal(got.conflict, false, `get ${i} is not a conflict`);
      assert.deepEqual(got.response, { ok: true }, `get ${i} still serves the stored response`);
    }

    assert.equal(reads, afterPut, "five gets on an unchanged file re-read nothing");
  } finally {
    setAccessIdempotencyTestHooks(null);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a state file another process rewrote is still re-read", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-idem-cache-external-"));
  setAccessIdempotencyTestHooks(null);
  try {
    const store = new AccessIdempotencyStore(memoryDir);
    await store.put("k", "hash-k", { ok: true });

    // Another writer (a second remnic process, or a CLI) adds its own key.
    const statePath = join(memoryDir, "state", "access-idempotency.json");
    // SAFETY: `put` just wrote this state file, so every key holds an entry of this shape; the test adds one more entry in the same shape.
    const onDisk = JSON.parse(readFileSync(statePath, "utf-8")) as StoredIdempotencyState;
    onDisk.other = {
      recordedAt: new Date().toISOString(),
      requestHash: "hash-other",
      response: { ok: "other" },
    };
    writeFileSync(statePath, JSON.stringify(onDisk, null, 2), "utf-8");

    const got = await store.get("other", "hash-other");
    assert.equal(got.conflict, false);
    assert.deepEqual(got.response, { ok: "other" }, "the externally written key is visible");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("an atomic same-size same-mtime replacement re-reads a warmed cache", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-idem-atomic-replace-"));
  let reads = 0;
  setAccessIdempotencyTestHooks({ onReloadRead: () => { reads += 1; } });
  try {
    const store = new AccessIdempotencyStore(memoryDir);
    await store.put("k", "hash-a", { ok: "aaaaaaaaaa" });
    const readsAfterPut = reads;
    await store.get("k", "hash-a");
    assert.equal(reads, readsAfterPut, "warm get skips disk read when the snapshot is unchanged");

    const statePath = join(memoryDir, "state", "access-idempotency.json");
    const before = readFileSync(statePath, "utf8");
    // The swap must keep mtime AND size identical so only dev/ino/ctime can
    // explain the forced re-read. Pin to a whole second: libuv converts
    // utimesSync's Date to float64 seconds, so sub-second milliseconds can
    // round to .999 on readback. Re-warm the cache so the loaded snapshot
    // carries that pinned mtime.
    const pinnedMtimeMs = Math.floor(statSync(statePath).mtimeMs / 1000) * 1000;
    const pinnedDate = new Date(pinnedMtimeMs);
    utimesSync(statePath, pinnedDate, pinnedDate);
    await store.get("k", "hash-a");
    const readsAfterPin = reads;
    await store.get("k", "hash-a");
    assert.equal(reads, readsAfterPin, "warm get skips disk read when the snapshot is unchanged");

    const replacement = before
      .replaceAll("hash-a", "hash-b")
      .replaceAll("aaaaaaaaaa", "bbbbbbbbbb");
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(before), "same byte length");

    const tempPath = `${statePath}.${process.pid}.peer.tmp`;
    writeFileSync(tempPath, replacement, "utf8");
    utimesSync(tempPath, pinnedDate, pinnedDate);
    renameSync(tempPath, statePath);
    assert.equal(statSync(statePath).mtimeMs, pinnedMtimeMs, "replacement keeps the pinned mtime");

    const stale = await store.get("k", "hash-a");
    assert.equal(
      stale.conflict,
      true,
      "peer swap at equal mtime/size must not replay the warmed hash-a response",
    );
    assert.ok(reads > readsAfterPin, "dev/ino/ctime change forces a re-read");

    const fresh = await store.get("k", "hash-b");
    assert.equal(fresh.conflict, false);
    assert.deepEqual(fresh.response, { ok: "bbbbbbbbbb" });
  } finally {
    setAccessIdempotencyTestHooks(null);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a failed flush cannot replay unpersisted writes or forget pruned durable keys", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-idem-flush-fail-"));
  try {
    const statePath = join(memoryDir, "state", "access-idempotency.json");
    mkdirSync(dirname(statePath), { recursive: true });
    // Seed past the 512-entry cap: the failed put below prunes the two oldest
    // durable keys from memory while the file on disk keeps all 513.
    const seed: StoredIdempotencyState = {};
    for (let i = 0; i < 513; i += 1) {
      seed[`key-${i}`] = {
        recordedAt: new Date(1_700_000_000_000 + i * 1_000).toISOString(),
        requestHash: `hash-${i}`,
        response: { ok: `durable-${i}` },
      };
    }
    writeFileSync(statePath, JSON.stringify(seed), "utf8");

    const store = new AccessIdempotencyStore(memoryDir);
    const warm = await store.get("key-0", "hash-0");
    assert.equal(warm.conflict, false);

    setAccessIdempotencyTestHooks({
      beforeFlushWrite: () => {
        throw new Error("disk full");
      },
    });
    await assert.rejects(store.put("unpersisted", "hash-new", { ok: "ghost" }), /disk full/);
    setAccessIdempotencyTestHooks(null);

    const ghost = await store.get("unpersisted", "hash-new");
    assert.equal(ghost.conflict, false);
    assert.equal(
      ghost.response,
      undefined,
      "a key whose flush failed must not replay a response that was never persisted",
    );
    const durable = await store.get("key-0", "hash-0");
    assert.deepEqual(
      durable.response,
      { ok: "durable-0" },
      "the durable key the failed put pruned from memory is re-read from disk",
    );
  } finally {
    setAccessIdempotencyTestHooks(null);
    rmSync(memoryDir, { recursive: true, force: true });
  }
});

test("a same-key different-payload get is still a conflict after the cache is warm", async () => {
  const memoryDir = mkdtempSync(join(tmpdir(), "remnic-idem-cache-conflict-"));
  try {
    const store = new AccessIdempotencyStore(memoryDir);
    await store.put("k", "hash-k", { ok: true });
    await store.get("k", "hash-k");

    const conflict = await store.get("k", "hash-other");
    assert.equal(conflict.conflict, true, "the #1649 reuse conflict survives the cached snapshot");
  } finally {
    rmSync(memoryDir, { recursive: true, force: true });
  }
});
