import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { readMaybeEncryptedFile } from "./secure-store/secure-fs.js";
import { ContentHashIndex } from "./storage/content-hash-index.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-hash-append-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, "state");
  return { dir, state, file: path.join(state, "fact-hashes.txt") };
}

for (const encrypted of [false, true]) {
  test(`a new fact extends the published index without rebuilding existing rows (encrypted=${encrypted})`, async (t) => {
    const { dir, state, file } = await fixture(t);
    const key = encrypted ? Buffer.alloc(32, 42) : null;
    const index = new ContentHashIndex(state, () => key);
    index.addFact("first fact");
    await index.saveMergingWithDisk();
    const initial = await readMaybeEncryptedFile(file, key, dir);
    index.addFact("second fact");
    await index.saveMergingWithDisk();
    const second = ContentHashIndex.computeHash("second fact");
    assert.equal(await readMaybeEncryptedFile(file, key, dir), `${initial}${second}\n`);
    if (encrypted) assert.equal((await readFile(file)).includes(second), false);
    index.addFact("second fact");
    await index.saveMergingWithDisk();
    const rows = (await readMaybeEncryptedFile(file, key, dir)).trim().split("\n");
    assert.equal(rows.filter((row) => row === second).length, 1);
    assert.equal(index.hasPendingChanges, false);
    assert.ok(index.hasFact("first fact"));
    assert.ok(index.hasFact("second fact"));
  });
}

test("warm plaintext writes do not read the full index into JS, including after a locked rebuild", async (t) => {
  const { state } = await fixture(t);
  const readKey = t.mock.fn(() => null);
  const index = new ContentHashIndex(state, readKey, () => null);
  await index.rebuildUnderLock(async () => {
    index.clear();
    index.addFact("seed");
  });
  for (const content of ["first", "second", "first"]) {
    index.addFact(content);
    await index.saveMergingWithDisk();
  }
  assert.equal(readKey.mock.callCount(), 0);
  index.addFact("first");
  index.addFact("third");
  await index.saveMergingWithDisk();
  assert.equal(readKey.mock.callCount(), 1, "mixed batches use the full merge");
  const reader = new ContentHashIndex(state);
  await reader.load();
  assert.equal(reader.size, 4);
  assert.ok(reader.has("seed") && reader.has("third"));
});

test("turning encryption on after a plain publish never appends plaintext", async (t) => {
  const { dir, state, file } = await fixture(t);
  let key: Buffer | null = null;
  const index = new ContentHashIndex(state, () => key);
  index.addFact("plain");
  await index.saveMergingWithDisk();
  key = Buffer.alloc(32, 24);
  index.addFact("protected");
  await index.saveMergingWithDisk();
  const hash = ContentHashIndex.computeHash("protected");
  assert.equal((await readFile(file)).includes(hash), false);
  assert.ok((await readMaybeEncryptedFile(file, key, dir)).includes(hash));
  key = null;
  index.addFact("locked");
  await assert.rejects(index.saveMergingWithDisk(), /secure-store is locked/);
  assert.ok(index.hasPendingChanges);
});

test("a peer replacement between local additions must reconcile, not revive the old set", async (t) => {
  const { state } = await fixture(t);
  const writer = new ContentHashIndex(state);
  writer.add("archived");
  await writer.saveMergingWithDisk();
  const peer = new ContentHashIndex(state);
  peer.remove("archived");
  peer.add("new peer fact");
  await peer.saveMergingWithDisk();
  writer.add("new local fact");
  await writer.saveMergingWithDisk();
  const reader = new ContentHashIndex(state);
  await reader.load();
  for (const index of [writer, reader]) {
    assert.equal(index.has("archived"), false);
    assert.ok(index.has("new peer fact"));
    assert.ok(index.has("new local fact"));
  }
});

test("a change during a warm publish survives the next locked flush", async (t) => {
  const { state } = await fixture(t);
  let inject = false;
  const index = new ContentHashIndex(state, () => null, () => {
    if (inject) {
      inject = false;
      index.remove("seed");
      index.add("late");
    }
    return null;
  });
  index.add("seed");
  await index.saveMergingWithDisk();
  index.add("current");
  inject = true;
  await index.saveMergingWithDisk();
  await index.flushReconcileRetry();
  const reader = new ContentHashIndex(state);
  await reader.load();
  assert.ok(reader.has("current") && reader.has("late"));
  assert.equal(reader.has("seed"), false);
});

test("a failed addition stays dirty and a retry publishes all pending changes", async (t) => {
  const { state, file } = await fixture(t);
  let fail = false;
  const index = new ContentHashIndex(state, () => null, () => {
    if (fail) throw new Error("write key unavailable");
    return null;
  });
  index.add("initial");
  await index.saveMergingWithDisk();
  const before = await readFile(file);
  fail = true;
  index.add("pending");
  await assert.rejects(index.saveMergingWithDisk(), /write key unavailable/);
  assert.deepEqual(await readFile(file), before);
  assert.equal(index.hasPendingChanges, true);
  fail = false;
  index.remove("initial");
  index.add("late");
  await index.saveMergingWithDisk();
  const reader = new ContentHashIndex(state);
  await reader.load();
  assert.ok(reader.has("pending"));
  assert.ok(reader.has("late"));
  assert.equal(reader.has("initial"), false);
});
