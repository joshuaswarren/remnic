import assert from "node:assert/strict";
import test from "node:test";
import { hostname, tmpdir } from "node:os";
import { appendFile, mkdir, readFile, readdir, rm, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { SmartBuffer } from "../buffer.js";
import { StorageManager } from "../storage.js";
import { cleanupDir, makeLifecycleConfig, mkTempMemoryDir } from "../testing/orchestrator-lite.js";
import type { BufferTurn } from "../types.js";
import { BufferDrainClaims, type DrainClaimFile } from "./buffer-drain-claims.js";
import { ObserveOverflow } from "./observe-overflow.js";

const session = "pi:overflow";
const item: BufferTurn = {
  sessionKey: session, role: "user", content: "the same occurrence", timestamp: "2026-01-01T00:00:00Z",
  acceptedCapture: true, writeNamespaceOverride: "team", principalOverride: "alice",
};

test("overflow: 4,101 individual admits pack into bounded segments without collapsing identical occurrences", async () => {
  const overflow = new ObserveOverflow();
  const bodies = new Map<string, DrainClaimFile>();
  for (let i = 0; i < 4101; i++) {
    await overflow.spill([{ bufferKey: session, turn: item }], 40, async (claim) => {
      assert.ok(!bodies.has(claim.key));
      bodies.set(claim.key, claim);
    }, async (tail, original, turns) => {
      const claim = bodies.get(tail.key);
      assert.ok(claim);
      assert.equal(original, session);
      assert.equal(claim.entry.turns.length, tail.count);
      claim.entry.turns.push(...turns);
      return true;
    }, tmpdir());
  }
  assert.equal(bodies.size, 103);
  const sizes = [...bodies.values()].map((body) => body.entry.turns.length);
  assert.equal(Math.max(...sizes), 40);
  assert.equal(sizes.reduce((sum, n) => sum + n, 0), 4101);
});

test("overflow: UTF-8 payload bound, isolated sessions and one oversize turn with no truncation", async (t) => {
  const dir = await mkTempMemoryDir("spill-size");
  t.after(() => cleanupDir(dir));
  const overflow = new ObserveOverflow();
  const bodies: DrainClaimFile[] = [];
  const large = { ...item, content: "界".repeat(200_000) };
  const huge = { ...item, content: "界".repeat(500_000) };
  await overflow.spill([
    ...[large, large, huge, item].map((turn) => ({ bufferKey: session, turn })),
    { bufferKey: "peer", turn: { ...item, sessionKey: "peer" } },
  ], 2000, async (claim) => { bodies.push(claim); }, async () => assert.fail("segments must not merge"), dir);
  assert.deepEqual(bodies.map((c) => c.entry.turns.length), [1, 1, 1, 1, 1]);
  assert.equal(bodies[2].entry.turns[0].content, huge.content);
  assert.equal(bodies[4].overflowSessionKey, "peer");
});

test("overflow: a leased tail is immutable, late observes rotate, and ack cannot clear the successor", async () => {
  const memoryDir = await mkTempMemoryDir("spill-lease");
  try {
    const claims = new StorageManager(memoryDir).bufferDrainClaims();
    const additions = [{ bufferKey: session, turn: item }];
    await claims.spillObserve(additions, 32);
    const [{ key }] = await claims.list();
    const now = new Date().toISOString();
    const ownerId = "test-worker";
    assert.equal(await claims.adopt(key, {
      ownerId, pid: process.pid, host: hostname(), acquiredAt: now, heartbeatAt: now, leaseMs: 60_000,
    }), "adopted");
    await claims.spillObserve(additions, 32);
    const first = await claims.load(key);
    assert.ok(first);
    assert.equal(first.entry.turns.length, 1);
    assert.equal((await claims.list()).length, 2);
    await claims.writeEntry(key, ownerId, { ...first.entry, turns: [] }, first.entry);
    assert.equal((await claims.load(key))?.overflowSessionKey, session);
    assert.equal(await claims.ack(key, ownerId), "acked");
    assert.equal(claims.isClaimed(key), false);
    assert.deepEqual((await claims.list()).map((c) => c.turnCount), [1]);
  } finally {
    await cleanupDir(memoryDir);
  }
});

test("overflow: partial batch stays invisible to discovery and failure on the second segment is retryable", async (t) => {
  const dir = await mkTempMemoryDir("spill-partial");
  t.after(() => cleanupDir(dir));
  let writes = 0;
  const claims = new BufferDrainClaims(dir, {
    read: (file) => readFile(file, "utf8"),
    append: (file, content) => appendFile(file, content),
    write: async (file, content) => {
      if (++writes === 2) {
        assert.deepEqual((await claims.listPage(undefined, 10)).entries, [], "no worker can claim the first segment");
        throw new Error("second write failed");
      }
      await writeFile(file, content);
    },
  });
  const buffer = new SmartBuffer(makeLifecycleConfig(dir, { bufferMaxTurnsPerSession: 2 }), {
    loadBuffer: async () => ({ turns: [], lastExtractionAt: null, extractionCount: 0 }),
    saveBuffer: async () => {},
    bufferDrainClaims: () => claims,
  });
  const batch = [{ bufferKey: session, turns: [item, item, item] }];
  await assert.rejects(buffer.addTurnsBoundedForObserveReplay(batch, "partial"), /second write failed/);
  assert.deepEqual(await claims.list(), []);
  // A completed rollback leaves no abort fence behind: the retry path stays clean.
  assert.equal((await readdir(path.join(dir, "buffer", "drain"))).some((f) => f.endsWith(".aborted")), false);
  assert.deepEqual(await buffer.addTurnsBoundedForObserveReplay(batch, "partial"), []);
  assert.equal(await buffer.addTurnsBoundedForObserveReplay(batch, "partial"), "duplicate");
  assert.deepEqual((await claims.list()).map((c) => c.turnCount).sort(), [1, 2]);
});

test("overflow: a resumed tail writer rotates after a worker drains its original", async (t) => {
  const dir = await mkTempMemoryDir("spill-resume");
  t.after(() => cleanupDir(dir));
  const io = {
    read: (file: string) => readFile(file, "utf8"),
    append: (file: string, text: string) => appendFile(file, text),
    write: (file: string, text: string) => writeFile(file, text),
  };
  const worker = new BufferDrainClaims(dir, io);
  const writer = new BufferDrainClaims(dir, {
    ...io,
    stage: async (file, text, finalPath) => {
      await writeFile(file, text);
      await unlink(`${finalPath}.lock`);
      const [{ key }] = await worker.list();
      const now = new Date().toISOString();
      const ownerId = "replacement";
      assert.equal(await worker.adopt(key, {
        ownerId, pid: process.pid, host: hostname(), acquiredAt: now, heartbeatAt: now, leaseMs: 60_000,
      }), "adopted");
      const old = await worker.load(key);
      assert.ok(old);
      await worker.writeEntry(key, ownerId, { ...old.entry, turns: [] }, old.entry);
      assert.equal(await worker.ack(key, ownerId), "acked");
    },
  });
  await writer.spillObserve([{ bufferKey: session, turn: item }], 8);
  const [{ key: original }] = await worker.list();
  const next = { ...item, content: "new occurrence" };
  await writer.spillObserve([{ bufferKey: session, turn: next }], 8);
  assert.equal(await worker.load(original), null);
  const pending = await worker.list();
  assert.deepEqual(pending.map((claim) => claim.turnCount), [1]);
  assert.deepEqual((await worker.load(pending[0].key))?.entry.turns, [next]);
});

test("overflow: neither lock loss nor failed cleanup publishes a rejected prefix", async (t) => {
  const dir = await mkTempMemoryDir("spill-fence");
  t.after(() => cleanupDir(dir));
  const drain = path.join(dir, "buffer", "drain");
  const io = {
    read: (file: string) => readFile(file, "utf8"),
    append: (file: string, text: string) => appendFile(file, text),
    write: (file: string, text: string) => writeFile(file, text),
  };
  const reader = new BufferDrainClaims(dir, io);
  let first = "";
  let writes = 0;
  const writer = new BufferDrainClaims(dir, {
    ...io,
    write: async (file, text) => {
      if (++writes === 1) first = file;
      if (writes === 3) {
        const lock = (await readdir(drain)).find((name) => name.endsWith(".pending"));
        assert.ok(lock);
        await unlink(path.join(drain, lock));
        assert.deepEqual(await reader.list(), []);
        await unlink(`${first}.count`);
        await mkdir(`${first}.count`);
        throw new Error("last segment failed");
      }
      await writeFile(file, text);
    },
  });
  const batch = [item, item, item].map((turn) => ({ bufferKey: session, turn }));
  const key = "rejected-prefix";
  await assert.rejects(writer.spillObserve(batch, 1, writer.spillReceipt(key)), /last segment failed/);
  assert.deepEqual((await reader.listPage(undefined, 8)).entries, []);
  assert.ok((await readdir(drain)).some((name) => name.endsWith(".spill")));
  await rm(`${first}.count`, { recursive: true });
  const restarted = new BufferDrainClaims(dir, io);
  assert.deepEqual(await restarted.list(), []);
  assert.deepEqual((await readdir(drain)).filter((name) => /\.(aborted|spill|json|count)$/.test(name)), []);
  await restarted.spillObserve(batch, 1, restarted.spillReceipt(key));
  assert.deepEqual((await restarted.list()).map((claim) => claim.turnCount), [1, 1, 1]);
});

test("overflow: restart discovers segments left behind a crashed publisher's stale heartbeat", async (t) => {
  const dir = await mkTempMemoryDir("spill-recovery");
  t.after(() => cleanupDir(dir));
  const store = new StorageManager(dir).bufferDrainClaims();
  await store.spillObserve([{ bufferKey: session, turn: item }, { bufferKey: session, turn: item }], 1);
  const [{ key }] = await store.list();
  const drain = path.join(dir, "state", "buffer", "drain");
  const batch = key.split(":")[1];
  const marker = path.join(drain, `${batch}.pending`);
  const staging = path.join(drain, `${batch}.staging`);
  // Crash after the last body reaches disk, before either marker is removed.
  await writeFile(staging, "");
  await writeFile(marker, `1234 abandoned-owner ${new Date().toISOString()}\n`);
  const restarted = new StorageManager(dir).bufferDrainClaims();
  assert.deepEqual((await restarted.listPage(undefined, 10)).entries, []);
  assert.equal(await restarted.load(key), null);
  const stale = new Date(Date.now() - 180_000);
  await utimes(marker, stale, stale);
  assert.deepEqual((await restarted.listPage(undefined, 10)).entries.map((c) => c.turnCount), [1, 1]);
  assert.equal((await restarted.load(key))?.entry.turns[0].content, item.content);
  assert.ok(!(await readdir(drain)).includes(`${batch}.staging`));
});

test("overflow: stale discovery cannot adopt a prefix and a recovered commit survives writer resumption", async (t) => {
  const dir = await mkTempMemoryDir("spill-recovery-race");
  t.after(() => cleanupDir(dir));
  const drain = path.join(dir, "buffer", "drain");
  const io = {
    read: (file: string) => readFile(file, "utf8"),
    append: (file: string, text: string) => appendFile(file, text),
    write: (file: string, text: string) => writeFile(file, text),
  };
  const worker = new BufferDrainClaims(dir, io);
  let writes = 0;
  const writer = new BufferDrainClaims(dir, {
    ...io,
    write: async (file, text) => {
      await writeFile(file, text);
      if (++writes === 1) {
        const { key } = z.object({ key: z.string() }).parse(JSON.parse(text));
        const marker = path.join(drain, `${key.split(":")[1]}.pending`);
        const stale = new Date(Date.now() - 180_000);
        await utimes(marker, stale, stale);
        const now = new Date().toISOString();
        assert.equal(await worker.adopt(key, {
          ownerId: "worker", pid: process.pid, host: hostname(), acquiredAt: now, heartbeatAt: now, leaseMs: 60_000,
        }), "busy");
        assert.equal(await worker.load(key), null);
      } else {
        assert.deepEqual((await worker.list()).map((c) => c.turnCount), [1, 1]);
      }
    },
  });
  await writer.spillObserve([item, item].map((turn) => ({ bufferKey: session, turn })), 1);
  assert.deepEqual((await worker.list()).map((c) => c.turnCount), [1, 1]);
});

test("overflow: an aborted batch stays invisible even after its publication marker goes stale", async (t) => {
  const dir = await mkTempMemoryDir("spill-aborted");
  t.after(() => cleanupDir(dir));
  const claims = new StorageManager(dir).bufferDrainClaims();
  await claims.spillObserve([{ bufferKey: session, turn: item }, { bufferKey: session, turn: item }], 1);
  const keys = (await claims.list()).map((c) => c.key);
  assert.equal(keys.length, 2);
  const batch = keys[0].split(":")[1];
  const drain = path.join(dir, "state", "buffer", "drain");
  // An interrupted rollback: bodies and the abort fence remain, and the
  // publication marker is stale enough for recovery to adopt it.
  await writeFile(path.join(drain, `${batch}.aborted`), "");
  const marker = path.join(drain, `${batch}.pending`);
  await writeFile(marker, `1234 abandoned-owner ${new Date().toISOString()}\n`);
  const stale = new Date(Date.now() - 180_000);
  await utimes(marker, stale, stale);
  assert.deepEqual((await claims.listPage(undefined, 10)).entries, []);
  assert.equal(await claims.load(keys[0]), null);
  await rm(path.join(drain, `${batch}.aborted`));
  assert.deepEqual((await claims.listPage(undefined, 10)).entries.map((c) => c.turnCount), [1, 1]);
});

test("overflow: losing the publication lock never exposes a prefix or duplicates it on retry", async (t) => {
  const dir = await mkTempMemoryDir("spill-superseded");
  t.after(() => cleanupDir(dir));
  let writes = 0;
  const claims: BufferDrainClaims = new BufferDrainClaims(dir, {
    read: (file) => readFile(file, "utf8"),
    append: (file, content) => appendFile(file, content),
    write: async (file, content) => {
      if (++writes === 2) {
        const drain = path.join(dir, "buffer", "drain");
        const marker = (await readdir(drain)).find((f) => f.endsWith(".pending"));
        assert.ok(marker);
        await unlink(path.join(drain, marker));
        assert.deepEqual(await claims.list(), []);
      }
      await writeFile(file, content);
    },
  });
  const buffer = new SmartBuffer(makeLifecycleConfig(dir, { bufferMaxTurnsPerSession: 2 }), {
    loadBuffer: async () => ({ turns: [], lastExtractionAt: null, extractionCount: 0 }),
    saveBuffer: async () => {},
    bufferDrainClaims: () => claims,
  });
  const batch = [{ bufferKey: session, turns: [item, item, item] }];
  const offer = () => buffer.addTurnsBoundedForObserveReplay(batch, "superseded");
  await assert.rejects(offer(), /lost observe overflow publication lock/);
  assert.deepEqual(await claims.list(), []);
  assert.deepEqual(await offer(), []);
  assert.equal(await offer(), "duplicate");
  assert.deepEqual((await claims.list()).map((c) => c.turnCount).sort(), [1, 2]);
});

test("overflow: an extend whose tail lock was reclaimed lands in a fresh segment instead", async (t) => {
  const dir = await mkTempMemoryDir("spill-tail-fence");
  t.after(() => cleanupDir(dir));
  let stolen = false;
  const claims = new BufferDrainClaims(dir, {
    read: async (file) => {
      const content = await readFile(file, "utf8");
      if (!stolen) return content;
      // The tail's mutation lock was broken while its body was being read:
      // another drainer owns the claim now.
      const drain = path.join(dir, "buffer", "drain");
      for (const name of (await readdir(drain)).filter((f) => f.endsWith(".lock"))) {
        await writeFile(path.join(drain, name), `9999 foreign-owner ${new Date().toISOString()}\n`);
      }
      stolen = false;
      return content;
    },
    append: (file, content) => appendFile(file, content),
    write: (file, content) => writeFile(file, content),
    stage: (file, content) => writeFile(file, content),
  });
  await claims.spillObserve([{ bufferKey: session, turn: item }], 8);
  stolen = true;
  await claims.spillObserve([{ bufferKey: session, turn: item }], 8);
  // The reclaimed tail keeps its one occurrence; the batch never touches it
  // and instead persists as its own segment.
  assert.deepEqual((await claims.list()).map((c) => c.turnCount), [1, 1]);
});

test("overflow: a dead publisher's uncommitted prefix is reclaimed before a keyed retry", async (t) => {
  const dir = await mkTempMemoryDir("spill-dead-publisher");
  t.after(() => cleanupDir(dir));
  const claims = new StorageManager(dir).bufferDrainClaims();
  const additions = [item, item].map((turn) => ({ bufferKey: session, turn }));
  await claims.spillObserve(additions, 1);
  const [{ key }] = await claims.list();
  const batch = key.split(":")[1];
  const drain = path.join(dir, "state", "buffer", "drain");
  const staging = path.join(drain, `${batch}.staging`);
  const receipt = claims.spillReceipt("dead-publisher");
  await claims.release(`observe-overflow:${batch}:0`);
  const record = { batch, turns: 2, receipt: path.basename(receipt.file) };
  await writeFile(staging, JSON.stringify({ ...record, publisher: { host: hostname(), pid: process.pid } }));
  await receipt.reserve(staging, batch);
  await assert.rejects(receipt.recover(), /publication still in progress/);
  assert.deepEqual(await claims.list(), []);
  await writeFile(staging, JSON.stringify({ ...record, publisher: { host: hostname(), pid: 2_147_483_647 } }));
  const restarted = new StorageManager(dir).bufferDrainClaims();
  assert.equal(await restarted.spillReceipt("dead-publisher").recover(), undefined);
  assert.deepEqual((await readdir(drain)).filter((name) => /\.(staging|aborted|spill|json|count)$/.test(name)), []);
  await restarted.spillObserve(additions, 1, restarted.spillReceipt("dead-publisher"));
  assert.deepEqual((await restarted.list()).map((c) => c.turnCount), [1, 1]);
});

test("overflow: a competing publisher cannot forget the first publisher's receipt", async (t) => {
  const dir = await mkTempMemoryDir("spill-contender");
  t.after(() => cleanupDir(dir));
  const claims = new StorageManager(dir).bufferDrainClaims();
  const key = "shared";
  const batch = [{ bufferKey: session, turn: item }];
  await claims.spillObserve(batch, 1, claims.spillReceipt(key));
  await assert.rejects(claims.spillObserve(batch, 1, claims.spillReceipt(key)), { code: "EEXIST" });
  assert.equal(await claims.spillReceipt(key).recover(), 1);
  assert.equal((await claims.list()).length, 1);
});

test("overflow: a retry cannot acknowledge an unfinished or rolled back keyed batch", async (t) => {
  const dir = await mkTempMemoryDir("spill-rollback");
  t.after(() => cleanupDir(dir));
  const claims = new StorageManager(dir).bufferDrainClaims();
  const overflow = new ObserveOverflow();
  const drain = path.join(dir, "state", "buffer", "drain");
  const key = "retry-after-rollback";
  const batch = [{ bufferKey: session, turn: item }];
  await assert.rejects(overflow.spill(batch, 1, async () => {
    await assert.rejects(claims.spillReceipt(key).recover(), /publication still in progress/);
    throw new Error("body write interrupted");
  }, async () => false, drain, claims.spillReceipt(key)), /body write interrupted/);
  assert.equal(await claims.spillReceipt(key).recover(), undefined);
  await claims.spillObserve(batch, 1, claims.spillReceipt(key));
  assert.equal(await claims.spillReceipt(key).recover(), 1);
  assert.equal((await claims.list()).length, 1);
});

for (const total of [1, 3]) {
  test(`overflow: ${total} turns survive a failed admission save and replay with a free slot`, async (t) => {
    const dir = await mkTempMemoryDir("spill-receipt");
    t.after(() => cleanupDir(dir));
    const durable = new StorageManager(dir);
    const config = makeLifecycleConfig(dir, { bufferMaxSessions: 1, bufferMaxTurnsPerSession: 2 });
    let fail = true;
    const owner = new SmartBuffer(config, {
      loadBuffer: () => durable.loadBuffer(),
      saveBuffer: (state) => durable.saveBuffer(state),
      saveBufferSession: (key, entry) => durable.saveBufferSession(key, entry),
      deleteBufferSession: (key) => durable.deleteBufferSession(key),
      bufferDrainClaims: () => durable.bufferDrainClaims(),
      async saveBufferAdmissionIdempotency(state) {
        if (fail) throw new Error("admission save failed");
        await durable.saveBufferAdmissionIdempotency(state);
      },
    });
    const batch = [{ bufferKey: session, turns: Array.from({ length: total }, () => item) }];
    const admit = (buffer: SmartBuffer) => buffer.addTurnsBoundedForObserveReplay(batch, "restart-key");
    assert.deepEqual(await admit(owner), []);
    await assert.rejects(owner.flushPendingSave({ throwOnFailure: true }), /admission save failed/);
    const fresh = new StorageManager(dir);
    const claims = fresh.bufferDrainClaims();
    const pending = await claims.list();
    assert.equal(pending.reduce((n, claim) => n + claim.turnCount, 0), total);
    if (total === 1) {
      const [{ key }] = pending;
      const lease = { ownerId: "worker", pid: process.pid, host: hostname(), leaseMs: 60_000 };
      const now = new Date().toISOString();
      assert.equal(await claims.adopt(key, { ...lease, acquiredAt: now, heartbeatAt: now }), "adopted");
      const claim = await claims.load(key);
      assert.ok(claim);
      await claims.writeEntry(key, lease.ownerId, { ...claim.entry, turns: [] }, claim.entry);
      assert.equal(await claims.ack(key, lease.ownerId), "acked");
    }
    const retry = new SmartBuffer(makeLifecycleConfig(dir), fresh);
    assert.equal(await admit(retry), "duplicate");
    assert.equal(retry.getTurns(session).length, 0);
    assert.equal((await claims.list()).reduce((n, claim) => n + claim.turnCount, 0), total === 1 ? 0 : total);
    await retry.flushPendingSave({ throwOnFailure: true });
    assert.equal((await fresh.loadBuffer()).admissionIdempotency?.["restart-key"], total);
    assert.equal(await claims.spillReceipt("restart-key").recover(), undefined);
    fail = false;
    await owner.flushPendingSave({ throwOnFailure: true });
    assert.equal(await admit(new SmartBuffer(config, new StorageManager(dir))), "duplicate");
  });
}

test("overflow: a storage error cannot publish a receipt; a concurrent retry commits only once", async () => {
  const memoryDir = await mkTempMemoryDir("spill-error");
  try {
    const config = makeLifecycleConfig(memoryDir, { bufferMaxSessions: 1 });
    const durable = new StorageManager(memoryDir);
    let broken = true;
    const buffer = new SmartBuffer(config, {
      loadBuffer: () => durable.loadBuffer(),
      saveBuffer: (state) => durable.saveBuffer(state),
      bufferDrainClaims: () => broken
        ? {
            coversLiveEntry: (key, entry) => durable.bufferDrainClaims().coversLiveEntry(key, entry),
            spillReceipt: (key) => durable.bufferDrainClaims().spillReceipt(key),
            async spillObserve() { throw new Error("write failed"); },
          }
        : durable.bufferDrainClaims(),
    });
    const offer = () => buffer.addTurnsBoundedForObserveReplay([{ bufferKey: session, turns: [item] }], "key");
    await assert.rejects(offer(), /write failed/);
    assert.equal(buffer.ingress.snapshot().totals.accepted.turns, 0);
    broken = false;
    assert.deepEqual(await Promise.all([offer(), offer()]), [[], "duplicate"]);
    assert.equal(buffer.ingress.snapshot().totals.accepted.turns, 1);
    assert.deepEqual((await durable.bufferDrainClaims().list()).map((c) => c.turnCount), [1]);
  } finally {
    await cleanupDir(memoryDir);
  }
});
