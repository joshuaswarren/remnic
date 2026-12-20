/**
 * P0 2026-12-20 (jarvis-ml remnic-server saturation): every keyed observe
 * re-read and JSON.parsed the WHOLE access-idempotency state file, because
 * reload({forceRefresh:true}) only skipped when the file was strictly older
 * than the last load. At 512 entries / 382 KB that was ~16 ms of synchronous
 * parse per request on the event loop, which is what starved GET /health and
 * POST /recall. reload now keeps the in-memory snapshot while the file's
 * mtime AND size are unchanged; a write by another process still re-reads.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AccessIdempotencyStore, setAccessIdempotencyTestHooks } from "./access-idempotency.js";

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
    const onDisk = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, unknown>;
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
