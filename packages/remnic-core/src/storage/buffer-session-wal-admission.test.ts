/**
 * The observe admission ring persists as one small sealed row per key. It used
 * to be a single ~1.16 MB blob rewritten on every keyed observe, and each few
 * rewrites forced a WAL checkpoint on the server's main thread.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  recordBufferedAdmissionIdempotencyKey,
  BUFFER_ADMISSION_IDEMPOTENCY_CAP,
} from "../buffer-admission-idempotency.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import {
  decryptFileBody,
  encryptFileBody,
  filePathAad,
  isEncryptedFile,
  SecureStoreLockedError,
} from "../secure-store/secure-fs.js";
import type { BufferState } from "../types.js";
import { BufferSessionWal, type BufferSessionWalCrypto } from "./buffer-session-wal.js";

const plaintextCrypto: BufferSessionWalCrypto = {
  seal: (content) => Buffer.from(content),
  open: (blob) => Buffer.from(blob),
};

/** No legacy files in these tests, so reads report them missing. */
const io = { read: (file: string) => readFile(file, "utf8"), write: async () => {}, append: async () => {} };

function setup(t: TestContext) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-admission-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return {
    stateDir,
    dbPath: path.join(stateDir, "buffer", "sessions.sqlite"),
    open: (crypto = plaintextCrypto) => BufferSessionWal.open(stateDir, io, crypto),
  };
}

function ring(...keys: string[]): BufferState {
  const state: BufferState = { turns: [], lastExtractionAt: null, extractionCount: 0 };
  for (const key of keys) recordBufferedAdmissionIdempotencyKey(state, key, 1);
  return state;
}

async function loadedRing(wal: BufferSessionWal) {
  const { admissionIdempotency, admissionIdempotencyOrder } = await wal.load();
  return { counts: { ...admissionIdempotency }, order: admissionIdempotencyOrder };
}

test("one new key on a full ring writes a few pages, not the whole ring", async (t) => {
  const { dbPath, open } = setup(t);
  const wal = open();
  const long = (i: number) => `obs\u001fgeneralist\u001fprincipal\u001fsession-${i % 40}\u001e${"k".repeat(80)}-${i}`;
  const state = ring(...Array.from({ length: BUFFER_ADMISSION_IDEMPOTENCY_CAP }, (_, i) => long(i)));
  await wal.saveAdmissionIdempotency(state);

  const other = openBetterSqlite3(dbPath);
  other.pragma("wal_checkpoint(TRUNCATE)");
  recordBufferedAdmissionIdempotencyKey(state, long(9_999), 2);
  await wal.saveAdmissionIdempotency(state);
  const written = statSync(`${dbPath}-wal`).size;
  other.close();
  assert.ok(written < 64 * 1024, `one key wrote ${written} bytes`);

  const loaded = await loadedRing(open());
  assert.equal(loaded.order?.length, BUFFER_ADMISSION_IDEMPOTENCY_CAP);
  assert.equal(loaded.order?.[0], long(1), "the oldest key was evicted");
  assert.equal(loaded.order?.at(-1), long(9_999));
  assert.equal(loaded.counts[long(9_999)], 2);
});

test("a changed count persists without moving the key", async (t) => {
  const { open } = setup(t);
  const wal = open();
  const state = ring("a", "b");
  await wal.saveAdmissionIdempotency(state);
  recordBufferedAdmissionIdempotencyKey(state, "a", 7);
  await wal.saveAdmissionIdempotency(state);
  assert.deepEqual(await loadedRing(open()), { counts: { a: 7, b: 1 }, order: ["a", "b"] });
});

test("the last writer's ring wins when two processes share the store", async (t) => {
  const { open } = setup(t);
  const first = open();
  const second = open();
  const mine = ring("a", "b");
  await first.saveAdmissionIdempotency(mine);
  await second.saveAdmissionIdempotency(ring("x", "y"));
  recordBufferedAdmissionIdempotencyKey(mine, "c", 1);
  await first.saveAdmissionIdempotency(mine);
  assert.deepEqual(await loadedRing(open()), { counts: { a: 1, b: 1, c: 1 }, order: ["a", "b", "c"] });
});

test("a blob from the previous format is read, then replaced by rows on the next save", async (t) => {
  const { dbPath, open } = setup(t);
  const wal = open();
  const state = ring("current");
  await wal.saveAdmissionIdempotency(state);
  // A rollback to the previous build writes this blob; it is newer than the rows.
  const db = openBetterSqlite3(dbPath);
  t.after(() => db.close());
  db.prepare("INSERT INTO meta (key, value) VALUES ('_admission-idempotency', ?)").run(
    Buffer.from(JSON.stringify({ keys: { old1: 1, old2: 2 }, order: ["old1", "old2"] })),
  );
  assert.deepEqual(await loadedRing(open()), { counts: { old1: 1, old2: 2 }, order: ["old1", "old2"] });

  recordBufferedAdmissionIdempotencyKey(state, "next", 1);
  await wal.saveAdmissionIdempotency(state);
  assert.deepEqual(await loadedRing(open()), { counts: { current: 1, next: 1 }, order: ["current", "next"] });
  assert.equal(db.prepare("SELECT 1 FROM meta WHERE key = '_admission-idempotency'").get(), undefined);
});

test("an encrypted ring is not readable from disk and refuses a keyless reader", async (t) => {
  const { stateDir, dbPath, open } = setup(t);
  const key = Buffer.alloc(32, 7);
  const sealed = (k: Buffer | null): BufferSessionWalCrypto => ({
    seal: (content, aad) => encryptFileBody(content, key, filePathAad(aad, stateDir)),
    open: (blob, aad) => {
      if (k === null && isEncryptedFile(blob)) throw new SecureStoreLockedError("keyless");
      return decryptFileBody(blob, key, filePathAad(aad, stateDir));
    },
  });
  await open(sealed(key)).saveAdmissionIdempotency(ring("secret-session"));
  assert.deepEqual((await loadedRing(open(sealed(key)))).order, ["secret-session"]);
  await assert.rejects(open(sealed(null)).load(), SecureStoreLockedError);

  const db = openBetterSqlite3(dbPath, { readonly: true });
  t.after(() => db.close());
  // SAFETY: the query selects exactly one BLOB column.
  const rows = db.prepare("SELECT body FROM admission_keys").all() as { body: Buffer }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.body.includes("secret-session"), false);
});
