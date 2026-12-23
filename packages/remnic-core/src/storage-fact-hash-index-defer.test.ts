import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { ContentHashIndex, FactHashIndexNotAuthoritativeError, StorageManager } from "./storage.js";
import {
  buildExplicitCaptureDedupKey,
  TombstoneBlockedCaptureIndex,
} from "./storage/tombstone-blocked-capture-index.js";
import {
  buildCapturePathLockIdentity,
  runTombstoneBlockedMutation,
  TombstoneBlockedCaptureWriteLock,
} from "./storage/tombstone-blocked-capture-mutation.js";
import { isEncryptedFile, SECURE_STORE_ENVELOPE_OVERHEAD_BYTES } from "./secure-store/secure-fs.js";
import type { MemoryFile } from "./types.js";

// Issue #1909 (Part B): writeMemory("fact") used to rewrite the whole
// fact-hash index (which grows with corpus size) on EVERY fact, even though
// the extraction persist path already batch-saves the authoritative superset
// once at the end. The
// `deferHashIndexSave` option marks the index dirty but skips the per-fact
// flush; single-write callers keep the immediate, crash-safe save.

async function withMemoryDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hash-defer-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("capture write locks combine streamed hashes in canonical order", async () => {
  await withMemoryDir(async (dir) => {
    const acquired: string[] = [];
    const lock = new TombstoneBlockedCaptureWriteLock({
      stateDir: dir,
      withHeldFileLock: (async (lockPath, _options, task) => {
        acquired.push(lockPath);
        return await task(true, { refresh: async () => true });
      }) as typeof import("./utils/serialize-mutations.js").withHeldFileLock,
    });

    await lock.withCaptureWriteLockAndHashes(async () => {}, "outer identity", ["0".repeat(64)]);

    assert.equal(acquired.length, 2);
    assert.deepEqual(acquired, [...acquired].sort());
    await assert.rejects(
      lock.withCaptureWriteLock(
        () => lock.withCaptureWriteLockHashes(async () => {}, ["0".repeat(64)]),
        "outer identity"
      ),
      /tombstone-blocked capture write lock remained busy/
    );
  });
});
test("active mutations recheck queued-review replacements inside coordinated identity locks", async () => {
  const pathname = "/memory/facts/active.md";
  const active = {
    path: pathname,
    content: "active content",
    frontmatter: { id: "active", category: "fact", status: "active" },
  } as MemoryFile;
  const queued = {
    path: pathname,
    content: "queued content",
    frontmatter: {
      id: "queued",
      category: "fact",
      status: "pending_review",
      tags: ["queued-review"],
      sourceConnector: "provider-a",
    },
  } as MemoryFile;
  const activeIdentity = buildExplicitCaptureDedupKey(
    active.content,
    active.frontmatter.category,
    active.frontmatter.sourceConnector
  );
  const queuedIdentity = buildExplicitCaptureDedupKey(
    queued.content,
    queued.frontmatter.category,
    queued.frontmatter.sourceConnector
  );
  let current = active;
  const lockIdentities: string[][] = [];
  let writes = 0;

  await runTombstoneBlockedMutation(
    {
      readCurrent: async () => current,
      isBlocked: () => false,
      isQueuedReview: (memory) => memory?.frontmatter.id === queued.frontmatter.id,
      memoryIdentity: (memory) => (memory.frontmatter.id === active.frontmatter.id ? activeIdentity : queuedIdentity),
      prepareWrite: async () => "marker",
      commitWrite: async () => {},
      discardWrite: async () => {},
      markUntrusted: () => {},
      writeStorageSecureFile: async () => {
        assert.equal(lockIdentities.length, 2);
        assert.ok(lockIdentities[1]?.includes(queuedIdentity));
        writes += 1;
      },
      withCaptureWriteLock: async (task, identity) => {
        const identities = Array.isArray(identity) ? [...identity] : [identity];
        lockIdentities.push(identities);
        if (lockIdentities.length === 1) current = queued;
        await task();
      },
      logWarning: () => {},
    },
    {
      blocked: false,
      pathname,
      fileContent: "replacement",
      identity: [
        buildCapturePathLockIdentity(pathname),
        activeIdentity,
        buildExplicitCaptureDedupKey("replacement", "fact", undefined),
      ],
      updateIndex: async () => {},
    }
  );

  assert.equal(writes, 1);
  assert.equal(lockIdentities.length, 2);
  assert.ok(lockIdentities[0]?.includes(activeIdentity));
  assert.ok(lockIdentities[0]?.includes(buildCapturePathLockIdentity(pathname)));
});

test("shared memory writes include their pathname in the capture lock union", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const captured: Array<string | readonly string[] | undefined> = [];
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      captured.push(identity);
      return await originalLock(task, identity);
    };
    try {
      const written = await storage.writeMemory("fact", "Every writer shares the deterministic pathname lock.", {
        source: "test",
      });
      const memory = await storage.getMemoryById(written.id);
      assert.ok(memory);
      const pathIdentity = buildCapturePathLockIdentity(memory.path);
      assert.ok(captured.some((identity) => (Array.isArray(identity) ? identity : [identity]).includes(pathIdentity)));
    } finally {
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
    }
  });
});

test("offline sync reserves a marker when its locked snapshot became blocked with the same identity", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const target = path.join(dir, "memory", "facts", "same-identity.md");
    const active = {
      path: target,
      content: "Same identity, different review state.",
      frontmatter: {
        id: "same-identity",
        category: "fact",
        status: "active",
        sourceConnector: "provider-a",
      },
    } as MemoryFile;
    const blocked = {
      ...active,
      frontmatter: {
        ...active.frontmatter,
        status: "pending_review",
        blockedBy: "same-identity-tombstone",
      },
    } as MemoryFile;
    let readCount = 0;
    let prepared = 0;
    const fakeIndex = {
      withCaptureWriteLock: async <T>(task: () => Promise<T>) => await task(),
      prepareWrite: async () => {
        prepared += 1;
        return "same-identity-marker";
      },
      commitWrite: async () => {},
      discardWrite: async () => {},
      markUntrusted: () => {},
    };
    const storageWithOverrides = storage as unknown as {
      readMemoryByPath: (pathname: string) => Promise<MemoryFile | null>;
      getTombstoneBlockedCaptureIndex: () => typeof fakeIndex;
      invalidateAfterOfflineSyncMutation: (pathname: string, marker?: string) => Promise<void>;
      runTombstoneBlockedOfflineSyncMutation: (
        pathname: string,
        after: MemoryFile | null,
        write: () => Promise<void>
      ) => Promise<void>;
    };
    const originalRead = storageWithOverrides.readMemoryByPath.bind(storage);
    const originalIndex = storageWithOverrides.getTombstoneBlockedCaptureIndex.bind(storage);
    const originalInvalidate = storageWithOverrides.invalidateAfterOfflineSyncMutation.bind(storage);
    storageWithOverrides.readMemoryByPath = async () => (readCount++ === 0 ? active : blocked);
    storageWithOverrides.getTombstoneBlockedCaptureIndex = () => fakeIndex;
    storageWithOverrides.invalidateAfterOfflineSyncMutation = async () => {};
    try {
      await storageWithOverrides.runTombstoneBlockedOfflineSyncMutation(target, active, async () => {});
      assert.equal(prepared, 1);
    } finally {
      storageWithOverrides.readMemoryByPath = originalRead;
      storageWithOverrides.getTombstoneBlockedCaptureIndex = originalIndex;
      storageWithOverrides.invalidateAfterOfflineSyncMutation = originalInvalidate;
    }
  });
});

test("deferred fact writes do NO per-fact index saves; a single flush persists all", async () => {
  await withMemoryDir(async (dir) => {
    const saveSpy = mock.method(ContentHashIndex.prototype, "save");
    try {
      const storage = new StorageManager(dir);

      // Write 10 facts with the defer flag — the per-fact hot path in
      // extraction persist. None of them should flush the index.
      for (let i = 0; i < 10; i += 1) {
        await storage.writeMemory("fact", `deferred fact number ${i}`, {
          source: "extraction",
          deferHashIndexSave: true,
        });
      }
      assert.equal(
        saveSpy.mock.callCount(),
        0,
        "deferred fact writes must not flush the index per fact (was 10 flushes)"
      );

      // All 10 hashes are live in the in-memory index (dirty), so same-session
      // dedup still works despite no disk flush.
      for (let i = 0; i < 10; i += 1) {
        assert.equal(await storage.hasFactContentHash(`deferred fact number ${i}`), true);
      }

      // One authoritative batch save (mirrors saveContentHashIndexes) persists
      // the whole superset in a single rewrite.
      saveSpy.mock.resetCalls();
      const index = await (
        storage as unknown as {
          getFactHashIndex: () => Promise<ContentHashIndex>;
        }
      ).getFactHashIndex.call(storage);
      await index.save();
      assert.equal(saveSpy.mock.callCount(), 1, "exactly one batch save, down from 10+");
    } finally {
      saveSpy.mock.restore();
    }

    // A fresh session (new StorageManager) sees every hash on disk.
    const reopened = new StorageManager(dir);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(
        await reopened.hasFactContentHash(`deferred fact number ${i}`),
        true,
        "batch-saved hashes survive into a new session"
      );
    }
  });
});

test("direct writeMemory('fact') without the flag persists the hash via the LOCKED reconcile", async () => {
  // PR #2016 thread SDyCk: a direct (non-deferred) fact write used to publish
  // fact-hashes.txt with the unlocked whole-file save(), which can clobber — or
  // be clobbered by — a peer's concurrent locked rebuild/reconcile. It now flushes
  // through the SAME cross-process locked reconcile the batch/append/rebuild paths
  // use (saveMergingWithDisk), never the unlocked save().
  await withMemoryDir(async (dir) => {
    const saveSpy = mock.method(ContentHashIndex.prototype, "save");
    const reconcileSpy = mock.method(ContentHashIndex.prototype, "saveMergingWithDisk");
    try {
      const storage = new StorageManager(dir);
      await storage.writeMemory("fact", "single write fact", { source: "manual" });
      assert.ok(
        reconcileSpy.mock.callCount() >= 1,
        "single-write callers flush via the locked reconcile (saveMergingWithDisk)"
      );
      assert.equal(saveSpy.mock.callCount(), 0, "the direct write must NOT use the unlocked whole-file save()");
      assert.equal(await storage.hasFactContentHash("single write fact"), true);
    } finally {
      saveSpy.mock.restore();
      reconcileSpy.mock.restore();
    }

    // No batch save was performed by the caller, yet a fresh session still finds
    // the hash — it was flushed at write time (crash-safe).
    const reopened = new StorageManager(dir);
    assert.equal(await reopened.hasFactContentHash("single write fact"), true);
  });
});

test("#2016 thread SDzOT: a fact hash added during the authoritative rebuild's corpus scan is not lost", async () => {
  // The rebuild used to build a fresh fact-only set and publish it with a
  // reassignment, dropping any concurrent in-process writeMemory that added to
  // the LIVE membership during the readAllMemories / readAllColdMemories
  // awaits. The fact-only partition on ContentHashIndex repopulates in place
  // (clear + add), so a concurrent add survives publication — exactly as the
  // shared index preserves concurrent adds by mutating its `hashes` set in place.
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    // One durable fact so the rebuild has corpus content to scan.
    await storage.writeMemory("fact", "alpha established fact", { source: "extraction" });

    const s = storage as unknown as {
      factHashIndex: ContentHashIndex | null;
      factHashIndexAuthoritative: boolean | null;
      readAllColdMemories: () => Promise<unknown[]>;
      ensureFactHashIndexAuthoritative: () => Promise<boolean>;
    };
    const sentinel = "sentinel-concurrent-fact-hash";
    const realCold = s.readAllColdMemories.bind(storage);
    let injected = false;
    // Interpose on the SECOND corpus await inside the rebuild (after clear()):
    // simulate a concurrent writeMemory adding a fact hash to the live
    // partition while the rebuild is mid-scan.
    s.readAllColdMemories = async () => {
      const res = await realCold();
      if (!injected) {
        injected = true;
        s.factHashIndex?.addFactByHash(sentinel);
      }
      return res;
    };

    // Force a fresh authoritative rebuild (clear -> scan -> publish).
    s.factHashIndexAuthoritative = null;
    assert.equal(await s.ensureFactHashIndexAuthoritative(), true, "rebuild published");

    assert.equal(
      s.factHashIndex?.hasFactByHash(sentinel),
      true,
      "a fact hash added during the rebuild scan must survive publication (lost under reassign)"
    );
    // The corpus fact is present too — the in-place repopulate did not drop it.
    assert.equal(await storage.hasFactContentHash("alpha established fact"), true);
  });
});

test("#2016 thread PRRT_kwDORJXyws6SEBri: a hash added during rebuildUnderLock's save() overwrite is not lost", async () => {
  // The plain overwrite save() materializes its body, then awaits disk. A
  // same-process add() that lands during that await used to be dropped: save()
  // unconditionally cleared `added` and set `dirty = false` after the write, so
  // the late hash lived only in memory (never in fact-hashes.txt) with no retry
  // armed. The delta-preserving consume now keeps late deltas pending and arms a
  // durable reconcile retry. We drive the exact interleave deterministically by
  // injecting the add() from the write-key provider, which save() invokes while
  // evaluating writeMaybeEncryptedFile's arguments — AFTER the overwrite body is
  // materialized but BEFORE the disk write resolves.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    const lateContent = "late-arriving-fact-body";
    const lateHash = ContentHashIndex.computeHash(lateContent);
    let idx!: ContentHashIndex;
    let injected = false;
    const injectingWriteKeyProvider = (): Buffer | null => {
      if (!injected) {
        injected = true;
        idx.add(lateContent);
      }
      return null;
    };
    idx = new ContentHashIndex(stateDir, () => null, injectingWriteKeyProvider);

    // Publish an authoritative rebuild under the lock; save() runs inside it.
    const published = await idx.rebuildUnderLock(async () => {
      idx.clear();
      idx.addByHash(ContentHashIndex.computeHash("corpus fact one"));
      idx.addByHash(ContentHashIndex.computeHash("corpus fact two"));
    });
    assert.equal(published, true, "rebuild published under the lock");
    assert.equal(injected, true, "the concurrent add fired during save()'s write window");

    // Drive the deferred reconcile retry inline. On the buggy source save()
    // cleared dirty and armed nothing, so this is a no-op and the late hash is
    // gone; on the fixed source it republishes the pending delta onto disk.
    await idx.flushReconcileRetry();

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(
      fresh.has(lateContent),
      "a hash added during the locked rebuild save must reach disk (lost under the unconditional clear)"
    );
    // The rebuilt corpus set survives too — the late-delta handling did not drop it.
    assert.ok(fresh.has("corpus fact one"), "corpus hash one survives the rebuild+reconcile");
    assert.ok(fresh.has("corpus fact two"), "corpus hash two survives the rebuild+reconcile");
    assert.equal(ContentHashIndex.computeHash(lateContent), lateHash);
  });
});

test("promotion-style immediate write survives restart even with fact-hashes.ready present", async () => {
  // Issue #1909 review finding 2: promotion writes (profile/shared) do NOT
  // register with the orchestrator's batch save (no addContentHashDedup), so
  // they must keep their immediate per-fact index save. If they deferred, the
  // hash would be absent from fact-hashes.txt and — with fact-hashes.ready
  // present — a restart would trust the on-disk index (no rebuild) and MISS the
  // hash, re-creating the promoted fact on the next extraction.
  await withMemoryDir(async (dir) => {
    // Warm the index authoritative and create the .ready marker (empty backfill).
    const warm = new StorageManager(dir);
    assert.equal(await warm.hasFactContentHash("nothing yet"), false);
    // Promotion-style write: no deferHashIndexSave → immediate index flush.
    await warm.writeMemory("fact", "promoted profile fact", { source: "extraction" });

    // A fresh session with .ready present trusts the on-disk index (no rebuild).
    const restarted = new StorageManager(dir);
    assert.equal(
      await restarted.hasFactContentHash("promoted profile fact"),
      true,
      "the promoted hash is on disk and found after restart — no duplicate re-creation"
    );
  });
});

test("durability: deferred writes with NO batch save are rebuildable from on-disk facts (fail-open)", async () => {
  await withMemoryDir(async (dir) => {
    // Simulate a crash mid-extraction: facts written with deferHashIndexSave but
    // the process dies before saveContentHashIndexes runs. The fact-hash file is
    // never written, but the fact .md files ARE on disk.
    {
      const storage = new StorageManager(dir);
      for (let i = 0; i < 5; i += 1) {
        await storage.writeMemory("fact", `crash fact ${i}`, {
          source: "extraction",
          deferHashIndexSave: true,
        });
      }
      // Intentionally no batch save — the crash window.
    }

    // A new session rebuilds the index authoritatively from the on-disk facts
    // (ensureFactHashIndexAuthoritative), so dedup is correct and no data is lost.
    const recovered = new StorageManager(dir);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(
        await recovered.hasFactContentHash(`crash fact ${i}`),
        true,
        "a lost hash is rebuilt from the durable fact corpus — never a data loss"
      );
    }
  });
});

test("concurrent deferred fact writes both land in the index (no lost update)", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await Promise.all([
      storage.writeMemory("fact", "concurrent alpha", {
        source: "extraction",
        deferHashIndexSave: true,
      }),
      storage.writeMemory("fact", "concurrent beta", {
        source: "extraction",
        deferHashIndexSave: true,
      }),
    ]);
    const index = await (
      storage as unknown as {
        getFactHashIndex: () => Promise<ContentHashIndex>;
      }
    ).getFactHashIndex.call(storage);
    await index.save();

    const reopened = new StorageManager(dir);
    assert.equal(await reopened.hasFactContentHash("concurrent alpha"), true);
    assert.equal(await reopened.hasFactContentHash("concurrent beta"), true);
  });
});

test("#1909 round 11: a deferred write with no batch save is rebuilt from the corpus on restart", async () => {
  // No fact-hashes.ready marker exists anymore — the fact-hash index is ALWAYS
  // rebuilt from the durable fact corpus on first use per process. So a deferred
  // write that never got flushed (crash before the batch save) is still deduped
  // after restart because the fact .md is on disk and the rebuild includes it.
  await withMemoryDir(async (dir) => {
    const readyPath = path.join(dir, "state", "fact-hashes.ready");
    const warm = new StorageManager(dir);
    await warm.writeMemory("fact", "windowed fact", {
      source: "extraction",
      deferHashIndexSave: true,
    });
    // CRASH: no batch save. Drop the instance.
    assert.equal(existsSync(readyPath), false, "no ready marker is ever written (round 11)");

    const restarted = new StorageManager(dir);
    assert.equal(
      await restarted.hasFactContentHash("windowed fact"),
      true,
      "the fact is rebuilt from the corpus — never lost from dedup"
    );
  });
});

test("#1909 round 11: the fact-hash ready marker is never written (always rebuild on start)", async () => {
  await withMemoryDir(async (dir) => {
    const readyPath = path.join(dir, "state", "fact-hashes.ready");
    const storage = new StorageManager(dir);
    await storage.writeMemory("fact", "a durable fact", { source: "manual" });
    assert.equal(await storage.hasFactContentHash("a durable fact"), true); // triggers rebuild
    assert.equal(existsSync(readyPath), false, "no ready marker written after a rebuild");

    // A fresh instance rebuilds authoritatively from the corpus and still dedups.
    const restarted = new StorageManager(dir);
    assert.equal(await restarted.hasFactContentHash("a durable fact"), true);
    assert.equal(existsSync(readyPath), false, "still no marker after the restart rebuild");
  });
});

test("#1909: saveMergingWithDisk unions with a concurrent writer instead of clobbering", async () => {
  // Review round 6 finding 2: two independent index instances (two processes)
  // that both snapshot an empty file must not clobber each other on save.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const a = new ContentHashIndex(stateDir);
    const b = new ContentHashIndex(stateDir);
    await a.load();
    await b.load();
    a.add("interleaved fact A");
    b.add("interleaved fact B");

    // Interleave the saves: a blind whole-file overwrite by B would drop A's
    // hash; the union-merge preserves both regardless of order.
    await a.saveMergingWithDisk();
    await b.saveMergingWithDisk();

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("interleaved fact A"), "A's hash preserved after B's concurrent save");
    assert.ok(fresh.has("interleaved fact B"), "B's hash preserved");
  });
});

test("#1909: concurrent (parallel) merge-saves serialize via the file lock — both survive", async () => {
  // Review round 7 finding 2: the per-file advisory lock serializes the
  // read-union→write window across truly concurrent writers (here two instances
  // saving in parallel), closing the TOCTOU where both read {prior} then both
  // atomically replace and one drop wins.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const a = new ContentHashIndex(stateDir);
    const b = new ContentHashIndex(stateDir);
    await a.load();
    await b.load();
    a.add("parallel fact A");
    b.add("parallel fact B");

    await Promise.all([a.saveMergingWithDisk(), b.saveMergingWithDisk()]);

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("parallel fact A"), "A survived the concurrent publish");
    assert.ok(fresh.has("parallel fact B"), "B survived the concurrent publish");
  });
});

test("#1909: removing a hash and reconcile-saving drops it from disk (no resurrection)", async () => {
  // Review round 7/8: a removal must never resurrect. The reconciling save is
  // removal-aware — it subtracts removed hashes from the latest on-disk state
  // rather than blindly unioning the pre-removal contents back in.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const idx = new ContentHashIndex(stateDir);
    await idx.load();
    idx.add("archived fact body");
    await idx.save();
    const mid = new ContentHashIndex(stateDir);
    await mid.load();
    assert.ok(mid.has("archived fact body"), "hash is on disk before archival");

    // Archival: remove + reconciling save (the production saveContentHashIndexes path).
    idx.remove("archived fact body");
    await idx.saveMergingWithDisk();

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.equal(
      fresh.has("archived fact body"),
      false,
      "removed hash stays gone → re-extraction of that content is allowed"
    );
  });
});

test("#1909: reconciling removal drops the removed hash AND preserves a concurrent append", async () => {
  // Review round 8 thread 3: removal and append batches serialize under the same
  // per-file lock and both reconcile with the latest on-disk state — so a removal
  // neither resurrects its own hash nor clobbers a concurrent extraction's append.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const seed = new ContentHashIndex(stateDir);
    await seed.load();
    seed.add("to be archived");
    await seed.save();

    // Remover loads {archived} and marks it removed (not yet published).
    const remover = new ContentHashIndex(stateDir);
    await remover.load();
    remover.remove("to be archived");

    // Concurrent appender (another instance) adds a new hash and publishes first.
    const appender = new ContentHashIndex(stateDir);
    await appender.load();
    appender.add("freshly appended");
    await appender.saveMergingWithDisk();

    // Remover reconciles against the now-updated disk: drops its removal, keeps
    // the concurrent append.
    await remover.saveMergingWithDisk();

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.equal(fresh.has("to be archived"), false, "removed hash dropped — no resurrection");
    assert.ok(fresh.has("freshly appended"), "concurrent append preserved — no clobber");
  });
});

test("#1909: saveMergingWithDisk is a no-op when the index is not dirty (dirty short-circuit)", async () => {
  // Review round 7 finding 3: a no-fact/deduped run must not re-read+rewrite the
  // whole fact-hashes.txt. An unmutated index skips the O(file) work entirely.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const seed = new ContentHashIndex(stateDir);
    await seed.load();
    seed.add("seed fact");
    await seed.save();

    // A fresh instance that only LOADS (adds nothing) is not dirty → merge-save
    // writes nothing. Prove it by making a foreign writer append, then a clean
    // merge-save must NOT clobber that foreign row.
    const clean = new ContentHashIndex(stateDir);
    await clean.load();
    const foreign = new ContentHashIndex(stateDir);
    await foreign.load();
    foreign.add("foreign fact");
    await foreign.save();

    await clean.saveMergingWithDisk(); // not dirty → must be a no-op

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("seed fact"));
    assert.ok(fresh.has("foreign fact"), "a non-dirty merge-save did not rewrite/clobber the file");
  });
});

// Issue #1909 review round 14: the markerless authoritative rebuild
// (ensureFactHashIndexAuthoritative) used to read ONLY the hot tier
// (readAllMemories). A fact or procedure demoted to the cold tier is still
// active, so a restart dropped its content-hash from the dedup index and the
// next extraction re-created the demoted memory. The rebuild now unions the hot
// AND cold tiers (readAllColdMemories), so hashes survive a hot/cold restart.

test("#1909: rebuild indexes ACTIVE cold-tier facts; a demoted fact's hash survives restart", async () => {
  await withMemoryDir(async (dir) => {
    StorageManager.clearAllStaticCaches();
    const storage = new StorageManager(dir);

    // Two facts: one stays hot, one is demoted to cold.
    await storage.writeMemory("fact", "hot tier fact stays put", { source: "manual" });
    await storage.writeMemory("fact", "cold tier fact was demoted", { source: "manual" });

    storage.invalidateAllMemoriesCacheForDir();
    const demoted = (await storage.readAllMemories()).find((m) => m.content.includes("cold tier fact was demoted"));
    assert.ok(demoted, "the fact to demote must be readable in hot before migration");
    await storage.migrateMemoryToTier(demoted!, "cold");

    // Simulate a process restart: drop every static/in-memory cache and open a
    // fresh StorageManager over the same baseDir. Its first dedup lookup forces
    // a full corpus rebuild with no marker to trust.
    StorageManager.clearAllStaticCaches();
    const reopened = new StorageManager(dir);

    // The cold-demoted fact must be confirmed present in the rebuilt index (this
    // FAILS on a hot-only rebuild), and the hot fact must still be present too.
    assert.equal(
      await reopened.hasFactContentHash("cold tier fact was demoted"),
      true,
      "a fact demoted to cold must survive the corpus rebuild (hot+cold union)"
    );
    assert.equal(
      await reopened.hasFactContentHash("hot tier fact stays put"),
      true,
      "the hot-tier fact must also survive the rebuild"
    );
  });
});

// PR #2016: when saveMergingWithDisk cannot acquire the cross-process lock in
// time, it used to resolve "successfully" while retaining the added hash ONLY
// in this process's memory — a silent gap. A long-lived peer that already built
// its authoritative in-memory index would never see the write, and no later
// save was guaranteed. The fix schedules a bounded, durable background retry
// that keeps re-attempting the locked publish until the addition lands.
//
// These tests hold the advisory lock deterministically (write the <index>.lock
// file with a fresh mtime so it is neither acquirable nor stale-breakable within
// the short test window) and use small injected lock/retry timings.
//
// ts-no-test-timers exception (same rationale as serialize-mutations.test.ts):
// the retry is driven by a REAL setTimeout coupled to withHeldFileLock's REAL
// filesystem mtime-staleness + poll loop — fake timers cannot advance the fs
// lock's platform clock, so time control here must be real. We never guess a
// duration: each test awaits the code's own `whenReconcileRetrySettled()`
// signal. The retry timer is `unref`'d in production so a pending retry never
// keeps a daemon alive, which means an awaiting test needs a ref'd keep-alive
// interval to hold the event loop open until that signal fires; it is cleared
// the instant the retry chain settles.

async function withRetryLoopAlive(run: () => Promise<void>): Promise<void> {
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await run();
  } finally {
    clearInterval(keepAlive);
  }
}

test("#2016: a lock-timed-out append is NOT silently dropped and eventually persists via durable retry", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, "fact-hashes.txt.lock");

    // A peer holds the lock: a fresh, non-stale lock file the acquirer cannot take.
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    const idx = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 50,
      pollMs: 10,
      retryBaseMs: 15,
      retryMaxAttempts: 5,
    });
    await idx.load();
    idx.add("deferred-under-contended-lock");

    // The batch save times out on the lock. It must NOT publish (peer's lock is
    // held) but MUST arm a durable retry instead of resolving as "complete".
    await idx.saveMergingWithDisk();
    assert.equal(idx.hasPendingReconcileRetry, true, "a durable retry must be armed after the lock timeout");

    // Disk is untouched while the lock is held — proves it did not write unlocked.
    const early = new ContentHashIndex(stateDir);
    await early.load();
    assert.equal(
      early.has("deferred-under-contended-lock"),
      false,
      "no unlocked publish while the peer holds the lock"
    );
    // In-memory dedup still works this session (dirty addition retained).
    assert.equal(idx.has("deferred-under-contended-lock"), true, "addition stays live in-memory");

    // The peer releases the lock; the background retry must then land the write.
    await rm(lockPath, { force: true });
    await withRetryLoopAlive(() => idx.whenReconcileRetrySettled());

    assert.equal(idx.hasPendingReconcileRetry, false, "retry chain settled after publishing");
    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(
      fresh.has("deferred-under-contended-lock"),
      "the deferred addition eventually reached disk via the durable retry"
    );
  });
});

test("#2016: exhausting retries under a permanently held lock is best-effort, never a fatal append failure", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, "fact-hashes.txt.lock");
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    const idx = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 25,
      pollMs: 10,
      retryBaseMs: 10,
      retryMaxAttempts: 2,
    });
    await idx.load();
    idx.add("never-persistable-while-locked");

    // The save resolves (best-effort) — a busy lock must never throw and turn a
    // durable-.md append into a fatal failure.
    await assert.doesNotReject(idx.saveMergingWithDisk());

    // Let the bounded retry chain run to exhaustion (lock is never released).
    await withRetryLoopAlive(() => idx.whenReconcileRetrySettled());

    assert.equal(
      idx.hasPendingReconcileRetry,
      false,
      "retries are bounded — the chain gives up, it does not spin forever"
    );
    // The addition is still held in-memory (dedup stays correct this session);
    // disk stays empty, so the corpus-rebuild-on-restart safety net covers it.
    assert.equal(idx.has("never-persistable-while-locked"), true, "addition retained in-memory after giving up");
    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.equal(
      fresh.has("never-persistable-while-locked"),
      false,
      "nothing written unlocked while the lock stayed held"
    );
  });
});

test("#2016: successive lock-timed-out saves do not stack duplicate retries (reentrancy guard)", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, "fact-hashes.txt.lock");
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    const idx = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 40,
      pollMs: 10,
      retryBaseMs: 500, // long enough that neither timed-out save fires the retry mid-test
      retryMaxAttempts: 5,
    });
    await idx.load();
    idx.add("first-deferred");
    await idx.saveMergingWithDisk();
    assert.equal(idx.hasPendingReconcileRetry, true, "first timeout arms exactly one retry");

    // A second timed-out save while a retry is already armed must be a no-op for
    // scheduling — the single armed timer is the reentrancy guard.
    idx.add("second-deferred");
    await idx.saveMergingWithDisk();
    assert.equal(idx.hasPendingReconcileRetry, true, "still exactly one retry armed (no duplicate/parallel retries)");

    // Release the lock and let the single retry drain BOTH deferred additions in
    // one locked publish.
    await rm(lockPath, { force: true });
    await withRetryLoopAlive(() => idx.whenReconcileRetrySettled());

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("first-deferred"), "first deferred addition persisted");
    assert.ok(fresh.has("second-deferred"), "second deferred addition persisted by the same single retry");
  });
});

// PR #2016 (startup hash-index rebuild race): ensureFactHashIndexAuthoritative
// used to run its corpus scan and publish with an UNLOCKED clear→scan→save().
// A peer process that committed a newer hash to fact-hashes.txt under the
// per-file lock — or landed a deferred reconcile-retry — in the window between
// the rebuild's corpus scan and its overwrite was silently clobbered, and the
// in-process authoritative flag then suppressed any further rebuild that
// session. The rebuild now runs its scan + publish under the SAME per-file lock
// the reconciling saves use (ContentHashIndex.rebuildUnderLock): a concurrent
// locked writer serializes against it and its addition is preserved (reconciled
// on top), and a contended lock defers the rebuild rather than publishing an
// unlocked overwrite. Same real-timer rationale as the retry tests above.

test("#2016: rebuildUnderLock publishes the rebuilt set under an uncontended lock", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const idx = new ContentHashIndex(stateDir);
    await idx.load();

    const published = await idx.rebuildUnderLock(async () => {
      idx.clear();
      idx.addByHash(ContentHashIndex.computeHash("rebuilt-fact"));
    });
    assert.equal(published, true, "rebuild published under an uncontended lock");

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("rebuilt-fact"), "the rebuilt hash reached disk under the lock");
  });
});

test("#2016: rebuildUnderLock refuses to publish while a peer holds the lock (no unlocked overwrite)", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    // A peer already committed a hash to disk.
    const peerHash = ContentHashIndex.computeHash("peer-committed-fact");
    await writeFile(path.join(stateDir, "fact-hashes.txt"), `# remnic-content-hash-index:v2\n${peerHash}\n`);
    // The peer holds the advisory lock (fresh, non-stale, not stale-breakable).
    const lockPath = path.join(stateDir, "fact-hashes.txt.lock");
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    const idx = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 50,
      pollMs: 10,
    });
    await idx.load();
    let populateRan = false;
    const published = await idx.rebuildUnderLock(async () => {
      populateRan = true;
      idx.clear();
      idx.addByHash(ContentHashIndex.computeHash("rebuild-would-clobber"));
    });
    assert.equal(published, false, "rebuild does not publish when the lock is contended");
    assert.equal(populateRan, false, "populate never runs without the lock — no half-cleared state");

    // Disk is untouched: the peer's committed hash is preserved and the
    // rebuild's set was NOT written unlocked.
    const disk = new ContentHashIndex(stateDir);
    await disk.load();
    assert.ok(disk.has("peer-committed-fact"), "peer's committed hash preserved (not clobbered)");
    assert.equal(disk.has("rebuild-would-clobber"), false, "no unlocked overwrite while the lock is held");
    // The rebuilder's in-memory index is non-destructive (still the loaded set).
    assert.ok(idx.has("peer-committed-fact"), "loaded set retained in-memory after a deferred rebuild");
  });
});

test("#2016: a rebuild serializes with a concurrent locked writer — the peer's addition is preserved, not clobbered", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });

    const rebuilder = new ContentHashIndex(stateDir);
    await rebuilder.load();
    const peer = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 50,
      pollMs: 10,
      retryBaseMs: 15,
      retryMaxAttempts: 5,
    });
    await peer.load();
    peer.add("peer-append-during-rebuild");

    let peerBlockedDuringRebuild = false;
    const published = await rebuilder.rebuildUnderLock(async () => {
      rebuilder.clear();
      rebuilder.addByHash(ContentHashIndex.computeHash("rebuilt-corpus-fact"));
      // While the rebuild holds the lock the peer's locked publish must NOT be
      // able to interleave: it times out and arms a durable retry instead of
      // writing. This is also the deadlock-freedom proof — the non-reentrant
      // file lock yields acquired=false rather than blocking forever.
      await peer.saveMergingWithDisk();
      peerBlockedDuringRebuild = peer.hasPendingReconcileRetry;
    });
    assert.equal(published, true, "the rebuild published under the lock");
    assert.equal(
      peerBlockedDuringRebuild,
      true,
      "the peer could not acquire the lock while the rebuild held it (serialized)"
    );

    // The peer's deferred retry lands after the rebuild releases the lock and
    // reconciles ON TOP of the freshly-published set — losing neither hash.
    await withRetryLoopAlive(() => peer.whenReconcileRetrySettled());

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("rebuilt-corpus-fact"), "the rebuild's set was published");
    assert.ok(
      fresh.has("peer-append-during-rebuild"),
      "the peer's concurrent addition survived — reconciled on top of the rebuild, never clobbered"
    );
  });
});

test("#2016: a peer's committed fact survives a fresh-session authoritative rebuild (multi-process)", async () => {
  await withMemoryDir(async (dir) => {
    // Process A: writes a fact (real .md + committed hash).
    const peer = new StorageManager(dir);
    await peer.writeMemory("fact", "durable multiprocess fact", { source: "extraction" });

    // Process B: a fresh session rebuilds authoritatively under the lock and
    // still dedups the peer's fact (corpus scan + locked publish through
    // ensureFactHashIndexAuthoritative → rebuildUnderLock).
    const rebuilder = new StorageManager(dir);
    assert.equal(
      await rebuilder.hasFactContentHash("durable multiprocess fact"),
      true,
      "the peer's fact is deduped after a fresh-session locked rebuild"
    );
  });
});

// PR #2016 findings 1-2 + 3: when the authoritative rebuild lock cannot be
// acquired, hasFactContentHash()/getAuthoritativeFactHashIndex() must NOT answer
// from the stale loaded snapshot as if it were authoritative; and a deferred
// lock-timeout append must be drainable inline at a short-lived writer's
// shutdown boundary rather than relying on the unref'd background timer.
//
// These tests hold the advisory lock deterministically (a fresh, non-stale
// <index>.lock the acquirer cannot take within the short window) and inject
// tight lock/retry budgets so the miss path is exercised without real
// multi-second waits. Same real-timer rationale as the retry tests above.

test("#2016 finding 1: a lock-contended miss is verified against the corpus, never a stale-snapshot false miss", async () => {
  await withMemoryDir(async (dir) => {
    // Process A writes a durable fact (.md corpus + fact-hashes.txt).
    const writer = new StorageManager(dir);
    await writer.writeMemory("fact", "durable fact under contention", { source: "extraction" });

    // Drop the on-disk hash index so a fresh session's LOADED snapshot is EMPTY,
    // but keep the durable .md — the corpus is now the only source of truth.
    await rm(path.join(dir, "state", "fact-hashes.txt"), { force: true });

    // A peer holds the rebuild lock so process B cannot become authoritative.
    const lockPath = path.join(dir, "state", "fact-hashes.txt.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    try {
      const reader = new StorageManager(dir);
      reader.factHashIndexLockOptions = { maxWaitMs: 40, pollMs: 10, retryMaxAttempts: 2, retryBaseMs: 10 };

      assert.equal(
        await reader.isFactContentHashAuthoritative(),
        false,
        "index cannot be authoritative while the peer holds the rebuild lock"
      );
      assert.equal(
        await reader.hasFactContentHash("durable fact under contention"),
        true,
        "a miss on the empty loaded snapshot is verified against the durable corpus — no false dedup miss"
      );
      assert.equal(
        await reader.hasFactContentHash("was never written anywhere"),
        false,
        "a genuine miss is still a miss under contention (corpus confirms absence)"
      );
    } finally {
      await rm(lockPath, { force: true });
    }
  });
});

test("#2016 finding 2: getAuthoritativeFactHashIndex fails explicitly instead of returning a non-authoritative index", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    storage.factHashIndexLockOptions = { maxWaitMs: 40, pollMs: 10, retryMaxAttempts: 2, retryBaseMs: 10 };
    const lockPath = path.join(dir, "state", "fact-hashes.txt.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    try {
      await assert.rejects(
        () => storage.getAuthoritativeFactHashIndex(),
        (err: unknown) => err instanceof FactHashIndexNotAuthoritativeError,
        "must throw rather than return a stale/non-authoritative index"
      );
      assert.equal(
        await storage.isFactContentHashAuthoritative(),
        false,
        "the non-authoritative state is propagated, not masked as authoritative"
      );
    } finally {
      await rm(lockPath, { force: true });
    }

    // Once the lock is free the rebuild publishes and the accessor returns.
    const idx = await storage.getAuthoritativeFactHashIndex();
    assert.ok(idx, "returns the authoritative index after the lock clears");
    assert.equal(await storage.isFactContentHashAuthoritative(), true);
  });
});

test("#2016 finding 3: flushReconcileRetry drains a deferred lock-timeout append to disk at shutdown", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const lockPath = path.join(stateDir, "fact-hashes.txt.lock");
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);

    const idx = new ContentHashIndex(stateDir, undefined, undefined, undefined, {
      maxWaitMs: 30,
      pollMs: 10,
      retryBaseMs: 10,
      retryMaxAttempts: 5,
    });
    await idx.load();
    idx.add("deferred-drained-on-shutdown");
    await idx.saveMergingWithDisk();
    assert.equal(idx.hasPendingReconcileRetry, true, "the lock timeout armed a background retry");

    // The peer releases the lock; a short-lived writer drains INLINE at its
    // shutdown boundary instead of relying on the unref'd background timer.
    await rm(lockPath, { force: true });
    await idx.flushReconcileRetry();

    assert.equal(idx.hasPendingReconcileRetry, false, "no lingering retry after the inline drain");
    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(
      fresh.has("deferred-drained-on-shutdown"),
      "the deferred hash reached disk via the inline shutdown drain"
    );
  });
});

test("#2016 fingerprint detects same-size same-mtime index replacement", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    const indexPath = path.join(stateDir, "fact-hashes.txt");
    await mkdir(stateDir, { recursive: true });
    const original = `${"a".repeat(64)}\n`;
    const replacement = `${"b".repeat(64)}\n`;
    const fixedSeconds = 1_700_000_000;
    await writeFile(indexPath, original, "utf8");
    await utimes(indexPath, fixedSeconds, fixedSeconds);

    const index = new ContentHashIndex(stateDir);
    await index.load();
    assert.equal(await index.isDiskFingerprintCurrent(), true);
    const baseline = await stat(indexPath);

    const replacementPath = `${indexPath}.replacement`;
    await writeFile(replacementPath, replacement, "utf8");
    await utimes(replacementPath, fixedSeconds, fixedSeconds);
    await rename(replacementPath, indexPath);
    const replaced = await stat(indexPath);
    assert.equal(replaced.size, baseline.size);
    assert.equal(replaced.mtimeMs, baseline.mtimeMs);
    assert.equal(await index.isDiskFingerprintCurrent(), false);
  });
});

// PR #2016 thread SDzOP: the storage-owned removal
// (removeFactContentHashesForMemories) and the approval re-add
// (addActiveFactContentHash) used to publish fact-hashes.txt with the unlocked
// whole-file save(). That republishes THIS instance's cached in-memory set, so a
// hash a peer appended to disk after this instance last synced — the exact
// concurrent-index window the reconcile path exists to close — is silently
// clobbered. Both paths now flush through the SAME cross-process locked,
// removal-aware reconcile (saveMergingWithDisk) the write/batch/rebuild paths
// use. This test reproduces the concurrent-append race deterministically: it
// re-baselines the cached index freshness fingerprint to the peer-advanced file
// so the removal keeps the authoritative fast path (no corpus rebuild) and its
// SAVE step alone is exercised — an unlocked save() drops the peer append, the
// locked reconcile keeps it.
test("#2016 thread SDzOP: a storage fact-hash removal reconciles under the lock, preserving a concurrent peer append", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    const storage = new StorageManager(dir);

    await storage.writeMemory("fact", "alpha stays active", { source: "manual" });
    await storage.writeMemory("fact", "beta gets archived", { source: "manual" });

    // Make the shared index authoritative and cached (the production hot path).
    assert.equal(await storage.hasFactContentHash("alpha stays active"), true);
    // Test-only access to storage/index internals: the shape is structurally
    // known and a runtime check would be meaningless here (private members).
    const storageInternals = storage as unknown as {
      getFactHashIndex: () => Promise<ContentHashIndex>;
      readAllMemories: () => Promise<MemoryFile[]>;
    };
    const idx = await storageInternals.getFactHashIndex.call(storage);

    // Archive beta off disk so the removal actually drops its hash (it is no
    // longer owned by an active corpus fact).
    const all = await storageInternals.readAllMemories.call(storage);
    const beta = all.find((m) => (m.content ?? "").includes("beta gets archived"));
    assert.ok(beta, "beta fact must exist in the corpus");
    await rm(beta!.path, { force: true });
    storage.invalidateAllMemoriesCacheForDir();

    // Concurrent index activity: a peer instance appends a NEW hash under the
    // cross-process lock. The storage's cached index does not know about it.
    const peer = new ContentHashIndex(stateDir);
    await peer.load();
    peer.add("peer concurrent append");
    await peer.saveMergingWithDisk();

    // Re-baseline the cached index freshness fingerprint to the peer-advanced
    // file so ensureFactHashIndexAuthoritative keeps the fast path (no rebuild),
    // isolating the removal's SAVE step — the exact code the reviewer flagged.
    const idxInternals = idx as unknown as {
      captureSyncedFingerprint: () => Promise<void>;
    };
    await idxInternals.captureSyncedFingerprint.call(idx);

    const saveSpy = mock.method(ContentHashIndex.prototype, "save");
    const reconcileSpy = mock.method(ContentHashIndex.prototype, "saveMergingWithDisk");
    try {
      await storage.removeFactContentHashesForMemories([beta!]);
      assert.ok(
        reconcileSpy.mock.callCount() >= 1,
        "the removal flushes via the locked reconcile (saveMergingWithDisk)"
      );
      assert.equal(saveSpy.mock.callCount(), 0, "the removal must NOT use the unlocked whole-file save()");
    } finally {
      saveSpy.mock.restore();
      reconcileSpy.mock.restore();
    }

    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("alpha stays active"), "the surviving fact's hash is intact");
    assert.equal(fresh.has("beta gets archived"), false, "the archived fact's hash is dropped — no resurrection");
    assert.ok(
      fresh.has("peer concurrent append"),
      "the concurrent peer append survives the removal (locked reconcile, not unlocked overwrite)"
    );
  });
});

// PR #2016 thread SD7Tj: the reconcile publish() snapshots this.added at its
// start, then read+rewrites fact-hashes.txt under the lock. A concurrent
// add()/remove() that lands during those disk awaits was silently dropped: the
// old publish cleared this.added/this.removed WHOLESALE and set dirty=false, so
// the mid-flight delta vanished from memory AND was never persisted. publish now
// consumes ONLY the deltas it published; late arrivals stay pending (dirty
// retained) and a bounded durable retry is re-armed to land them.
test("#2016 thread SD7Tj: a hash added while a reconcile save awaits disk is not lost", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });

    // The write-key provider is invoked synchronously at publish's write step —
    // AFTER publish has snapshotted this.added and BEFORE it consumes/clears it.
    // Injecting an add() there deterministically reproduces a concurrent add
    // landing in publish's mid-flight window, with no module mocking.
    let idx!: ContentHashIndex;
    let injected = false;
    const writeKeyProvider = (): Buffer | null => {
      if (!injected) {
        injected = true;
        idx.add("added-during-save");
      }
      return null;
    };
    idx = new ContentHashIndex(stateDir, () => null, writeKeyProvider, undefined, {
      maxWaitMs: 50,
      pollMs: 10,
      retryBaseMs: 10,
      retryMaxAttempts: 5,
    });
    await idx.load();
    idx.add("added-before-save");

    await idx.saveMergingWithDisk();

    // The pre-save addition published as expected.
    const afterFirst = new ContentHashIndex(stateDir);
    await afterFirst.load();
    assert.equal(afterFirst.has("added-before-save"), true, "the pre-save addition is on disk");

    // The mid-save addition must survive in-memory (old code wiped it via
    // `this.hashes = merged` + `this.added.clear()`).
    assert.equal(idx.has("added-during-save"), true, "mid-save addition retained in-memory");

    // ...and it must still be durably persistable — old code set dirty=false so
    // the drain below would be a no-op and the delta would be lost forever.
    await withRetryLoopAlive(() => idx.flushReconcileRetry());
    const fresh = new ContentHashIndex(stateDir);
    await fresh.load();
    assert.ok(fresh.has("added-before-save"), "pre-save addition still durable after drain");
    assert.ok(
      fresh.has("added-during-save"),
      "the mid-save addition reached disk — the mid-flight delta was preserved, not dropped"
    );
  });
});

// PR #2016 thread SD7Tk: a direct (non-deferred) writeMemory("fact") awaited
// saveMergingWithDisk, which on a lock timeout defers to an UNREF'd background
// retry and returns without publishing. writeMemory then returned as if the
// index were durable while the addition lived only in memory + a timer that a
// short-lived process can exit before it fires. writeMemory now drains that
// deferred retry inline (flushReconcileRetry) before returning, so a caller can
// never observe a lingering, exit-losable retry.
test("#2016 thread SD7Tk: a direct fact write drains its deferred hash retry before returning", async () => {
  await withMemoryDir(async (dir) => {
    const flushSpy = mock.method(ContentHashIndex.prototype, "flushReconcileRetry");
    const lockPath = path.join(dir, "state", "fact-hashes.txt.lock");
    await mkdir(path.dirname(lockPath), { recursive: true });
    // A peer holds the lock so the direct write's reconcile save times out and
    // defers to a background retry instead of publishing.
    await writeFile(lockPath, `99999 peer-owner ${new Date().toISOString()}\n`);
    try {
      const storage = new StorageManager(dir);
      storage.factHashIndexLockOptions = { maxWaitMs: 30, pollMs: 10, retryMaxAttempts: 2, retryBaseMs: 10 };

      await withRetryLoopAlive(async () => {
        await storage.writeMemory("fact", "direct-write-under-contended-lock", { source: "manual" });
      });

      // The direct write must have drained the deferred retry inline before
      // returning. Under the old code writeMemory awaited only
      // saveMergingWithDisk (which returned with the retry still armed) and never
      // called flushReconcileRetry — so this count was 0.
      assert.ok(
        flushSpy.mock.callCount() >= 1,
        "direct writeMemory drains the deferred hash retry (flushReconcileRetry) before returning"
      );
    } finally {
      flushSpy.mock.restore();
      await rm(lockPath, { force: true });
    }
  });
});
test("#2016 thread SD-nG: a direct re-add of a hash the local snapshot still holds but a peer removed republishes it durably", async () => {
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const CONTENT = "the reintroduced fact content";

    // Peer A registers the hash and publishes it to the shared on-disk index.
    const peerA = new ContentHashIndex(stateDir);
    await peerA.load();
    peerA.add(CONTENT);
    await peerA.saveMergingWithDisk();

    // Peer B loads the same on-disk index — its in-memory snapshot HOLDS the hash.
    const peerB = new ContentHashIndex(stateDir);
    await peerB.load();
    assert.equal(peerB.has(CONTENT), true, "B loaded the hash from disk");

    // Peer A removes the hash and publishes the removal — disk no longer holds
    // it, but B's snapshot is now STALE (still holds the hash).
    peerA.remove(CONTENT);
    await peerA.saveMergingWithDisk();

    // B directly re-adds the same content. Pre-fix this was a no-op: the local
    // snapshot already held the hash, so add() recorded no delta and left the
    // instance not dirty, so B's reconcile short-circuited and the reintroduced
    // hash never reached disk — a peer view permanently lost it.
    peerB.add(CONTENT);
    await peerB.saveMergingWithDisk();

    // A fresh reader (another peer) must now see the reintroduced hash.
    const reader = new ContentHashIndex(stateDir);
    await reader.load();
    assert.equal(
      reader.has(CONTENT),
      true,
      "the reintroduced hash is durably republished for peers (stale re-add recorded as a delta)"
    );
  });
});
test("#2016 thread PRRT_kwDORJXyws6SEHve: addByHash re-add of a hash the local snapshot still holds but a peer removed republishes it durably", async () => {
  // Parallel to thread SD-nG for add(): the reactivation path
  // (StorageManager.addActiveFactContentHash) re-registers a hash via addByHash
  // OUTSIDE a rebuild. Pre-fix, when this instance's in-memory set still held
  // the hash but a peer had REMOVED it on disk, addByHash no-op'd (hash present
  // in `hashes`), recording no delta and leaving the instance not dirty. The
  // subsequent reconcile then short-circuited (not dirty), so the reintroduced
  // hash never reached disk and the peer view lost it permanently.
  await withMemoryDir(async (dir) => {
    const stateDir = path.join(dir, "state");
    await mkdir(stateDir, { recursive: true });
    const hash = ContentHashIndex.computeHash("reactivated-fact-body");

    // Peer A publishes the hash to the shared on-disk index.
    const peerA = new ContentHashIndex(stateDir);
    await peerA.load();
    peerA.addByHash(hash);
    await peerA.saveMergingWithDisk();

    // Peer B loads the same index — its in-memory snapshot HOLDS the hash.
    const peerB = new ContentHashIndex(stateDir);
    await peerB.load();
    assert.equal(peerB.has("reactivated-fact-body"), true, "B loaded the hash from disk");

    // Peer A removes the hash and publishes the removal — disk no longer holds
    // it, but B's snapshot is now STALE (still holds the hash).
    peerA.removeByHash(hash);
    await peerA.saveMergingWithDisk();

    // B re-registers the same hash via addByHash (the reactivation path). Pre-fix
    // a no-op; fixed, it records the durable delta.
    peerB.addByHash(hash);
    await peerB.saveMergingWithDisk();

    const reader = new ContentHashIndex(stateDir);
    await reader.load();
    assert.equal(
      reader.has("reactivated-fact-body"),
      true,
      "addByHash on a stale local hit must republish the hash durably for peers"
    );
  });
});

test("#2016 thread PRRT_kwDORJXyws6SEHvh: reactivation drains the deferred reconcile retry inline like writeMemory", async () => {
  // restoreFactHashAfterApproval -> addActiveFactContentHash used to publish the
  // reintroduced hash with a bare saveMergingWithDisk() and return. On a lock
  // timeout that call DEFERS to an unref'd background retry WITHOUT publishing,
  // so a short-lived caller could exit before the hash reached disk. writeMemory
  // guards this by draining the deferred retry inline (flushReconcileRetry); the
  // reactivation path is the same lifecycle boundary and must do the same. This
  // asserts the wiring — the drain's durability semantics are covered by the
  // ContentHashIndex lock-timeout tests above.
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const { id } = await storage.writeMemory("fact", "reactivated fact body", { source: "manual" });
    assert.ok(id, "wrote the fact to reactivate");

    // Reset spies AFTER the write so we only measure the reactivation path
    // (writeMemory itself also flushes).
    const reconcileSpy = mock.method(ContentHashIndex.prototype, "saveMergingWithDisk");
    const flushSpy = mock.method(ContentHashIndex.prototype, "flushReconcileRetry");
    try {
      await storage.restoreFactHashAfterApproval(id);
      assert.ok(
        reconcileSpy.mock.callCount() >= 1,
        "reactivation publishes via the locked reconcile (saveMergingWithDisk)"
      );
      assert.ok(
        flushSpy.mock.callCount() >= 1,
        "reactivation drains the deferred lock-timeout retry inline (flushReconcileRetry) — same durability guarantee as writeMemory"
      );
    } finally {
      reconcileSpy.mock.restore();
      flushSpy.mock.restore();
    }
  });
});

test("tombstone blocked index rebuilds after a failed publish survives restart", async () => {
  await withMemoryDir(async (dir) => {
    const blocked = {
      path: path.join(dir, "facts", "blocked.md"),
      frontmatter: {
        id: "blocked-1",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: ["review"],
        status: "pending_review",
        blockedBy: "tombstone-1",
      },
      content: "A blocked capture must remain deduplicable after an index publish failure.",
    } as MemoryFile;
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 1, retryBaseMs: 1 }),
      readAllMemories: async () => [blocked],
      readAllColdMemories: async () => [],
    };
    const index = new TombstoneBlockedCaptureIndex(options);
    const saveSpy = mock.method(ContentHashIndex.prototype, "saveMergingWithDisk", async () => {});
    try {
      await index.add(blocked);
      assert.equal(
        existsSync(path.join(dir, "tombstone-blocked-capture", "rebuild-required")),
        true,
        "failed publish must leave a durable rebuild marker"
      );
    } finally {
      saveSpy.mock.restore();
    }

    const restarted = new TombstoneBlockedCaptureIndex(options);
    assert.equal(
      await restarted.has(blocked.content, "fact"),
      true,
      "restart must rebuild from durable blocked rows instead of trusting stale index data"
    );
    assert.deepEqual(
      await readdir(path.join(dir, "tombstone-blocked-capture", "rebuild-required")),
      [],
      "successful rebuild clears the marker owned by the restarted index"
    );
  });
});

test("token-specific blocked index markers survive peer interleaving and restart", async () => {
  await withMemoryDir(async (dir) => {
    const blocked = {
      path: path.join(dir, "facts", "blocked.md"),
      frontmatter: {
        id: "blocked-peer-1",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: ["review"],
        status: "pending_review",
        blockedBy: "tombstone-peer-1",
      },
      content: "A peer marker must survive another writer's successful index publish.",
    } as MemoryFile;
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 1, retryBaseMs: 1 }),
      readAllMemories: async () => [blocked],
      readAllColdMemories: async () => [],
    };
    const writer = new TombstoneBlockedCaptureIndex(options);
    const peer = new TombstoneBlockedCaptureIndex(options);
    const peerInternals = peer as unknown as {
      markRebuildRequired: () => Promise<string>;
      markRebuildCommitted: (markerPath: string) => Promise<void>;
    };
    const originalSave = ContentHashIndex.prototype.saveMergingWithDisk;
    let peerMarker: string | undefined;
    const saveSpy = mock.method(
      ContentHashIndex.prototype,
      "saveMergingWithDisk",
      async function (this: ContentHashIndex) {
        if (!peerMarker) {
          peerMarker = await peerInternals.markRebuildRequired();
        }
        return originalSave.call(this);
      }
    );
    try {
      await writer.add(blocked);
      assert.ok(peerMarker);
      assert.equal(
        (await readdir(path.join(dir, "tombstone-blocked-capture", "rebuild-required"))).length,
        1,
        "writer success must clear only its marker and preserve the peer marker"
      );
    } finally {
      saveSpy.mock.restore();
    }

    if (!peerMarker) throw new Error("peer marker was not created");
    await peerInternals.markRebuildCommitted(peerMarker);

    const restarted = new TombstoneBlockedCaptureIndex(options);
    assert.equal(await restarted.has(blocked.content, "fact"), true);
    assert.deepEqual(
      await readdir(path.join(dir, "tombstone-blocked-capture", "rebuild-required")),
      [],
      "restart rebuild clears the peer marker after incorporating durable rows"
    );
  });
});

test("tombstone blocked index sync failure persists a rebuild marker across restart", async () => {
  await withMemoryDir(async (dir) => {
    const before = {
      path: path.join(dir, "facts", "before.md"),
      frontmatter: {
        id: "sync-before",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: ["review"],
        status: "pending_review",
        blockedBy: "tombstone-sync",
        sourceConnector: "provider-a",
      },
      content: "A blocked capture changes provider identity during an unavailable index rebuild.",
    } as MemoryFile;
    const after = {
      ...before,
      path: path.join(dir, "facts", "after.md"),
      frontmatter: {
        ...before.frontmatter,
        id: "sync-after",
        sourceConnector: "provider-b",
      },
    };
    const memories = [before];
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 1, retryBaseMs: 1 }),
      readAllMemories: async () => memories,
      readAllColdMemories: async () => [],
    };
    const index = new TombstoneBlockedCaptureIndex(options);
    await index.add(before);
    memories[0] = after;

    const rebuildSpy = mock.method(ContentHashIndex.prototype, "rebuildUnderLock", async () => false);
    try {
      await index.sync(before, after);
      assert.equal(
        (await readdir(path.join(dir, "tombstone-blocked-capture", "rebuild-required"))).length > 0,
        true,
        "a failed identity rebuild must leave durable rebuild intent"
      );
    } finally {
      rebuildSpy.mock.restore();
    }

    const restarted = new TombstoneBlockedCaptureIndex(options);
    assert.equal(await restarted.has(after.content, "fact", "provider-b"), true);
    assert.equal(await restarted.has(before.content, "fact", "provider-a"), false);
    assert.deepEqual(await readdir(path.join(dir, "tombstone-blocked-capture", "rebuild-required")), []);
  });
});

test("tombstone-blocked writes reserve rebuild intent before post-write index work", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked write must remain deduplicable if its index hook fails.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-blocked-write",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");

    const markerDir = path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required");
    const addSpy = mock.method(TombstoneBlockedCaptureIndex.prototype, "addWrittenMemory", async () => {
      throw new Error("simulated post-write index failure");
    });
    try {
      await assert.rejects(
        storage.writeMemory("fact", content, { source: "test", sourceConnector: "provider-a" }),
        /simulated post-write index failure/
      );
      assert.equal(
        (await readdir(markerDir)).length > 0,
        true,
        "blocked memory persistence must leave a durable marker before its index hook"
      );
    } finally {
      addSpy.mock.restore();
    }

    const restarted = new StorageManager(dir);
    restarted.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    assert.equal(
      await restarted.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      true,
      "restart must rebuild the blocked identity from the durable memory"
    );
    assert.deepEqual(await readdir(markerDir), [], "successful restart rebuild clears the marker");
  });
});

test("blocked rewrites reserve markers before durable mutation index hooks", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked rewrite must remain deduplicable across an index hook failure.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-rewrite",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    const markerDir = path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required");
    const syncMemorySpy = mock.method(TombstoneBlockedCaptureIndex.prototype, "syncUpdatedMemory", async () => {});
    try {
      assert.equal(await storage.updateMemory(result.id, `${content} changed`), true);
      assert.equal((await readdir(markerDir)).length, 1, "blocked update must leave a committed marker for its hook");
    } finally {
      syncMemorySpy.mock.restore();
    }

    const restarted = new StorageManager(dir);
    restarted.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    assert.equal(await restarted.hasTombstoneBlockedExplicitCapture(`${content} changed`, "fact", "provider-a"), true);
    const memory = await restarted.getMemoryById(result.id);
    assert.ok(memory, "updated blocked memory must be readable");
    const syncFrontmatterSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "syncUpdatedFrontmatter",
      async () => {}
    );
    try {
      assert.equal(await restarted.writeMemoryFrontmatter(memory, { sourceConnector: "provider-b" }), true);
      assert.equal((await readdir(markerDir)).length, 1, "blocked frontmatter rewrite must reserve a marker");
    } finally {
      syncFrontmatterSpy.mock.restore();
    }
  });
});
test("blocked rewrites rebuild the index from post-write memory cache state", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked rewrite must rebuild from the post-write cache state.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "post-write-cache-order",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);

    await storage.readAllMemories();
    const originalReadAllMemories = storage.readAllMemories.bind(storage);
    const rebuiltContents: string[] = [];
    storage.readAllMemories = async () => {
      const memories = await originalReadAllMemories();
      const memory = memories.find((candidate) => candidate.frontmatter.id === result.id);
      if (memory) rebuiltContents.push(memory.content);
      return memories;
    };

    const updatedContent = `${content} changed`;
    assert.equal(await storage.updateMemory(result.id, updatedContent), true);
    assert.ok(
      rebuiltContents.includes(updatedContent),
      "the blocked-index rebuild must read the durable post-write content, not the pre-write hot cache"
    );
  });
});

test("blocked chunk writes enter the targeted dedupe index", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const content = "A blocked chunk must remain visible to explicit-capture dedupe.";
    await storage.writeChunk("chunk-parent", 0, 1, "fact", content, {
      status: "pending_review",
      blockedBy: "tombstone-chunk",
      sourceConnector: "provider-a",
    });
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      true,
      "blocked chunk content must be indexed with its connector identity"
    );
  });
});

test("blocked chunk writes recheck identity after waiting on the capture lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked chunk must reuse a capture committed while it waited.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "blocked-chunk-lock-recheck",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const captureResult = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(captureResult.tombstoneBlocked, true);
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      entered.resolve();
      await release.promise;
    }, identity);
    await entered.promise;

    const chunk = storage.writeChunk("chunk-parent", 0, 1, "fact", content, {
      source: "chunking",
      sourceConnector: "provider-a",
      status: "pending_review",
      blockedBy: tombstoneId,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    release.resolve();

    const chunkId = await chunk;
    await held;
    assert.equal(chunkId, captureResult.id);
    const matches = (await storage.readAllMemories()).filter((memory) => memory.content === content);
    assert.equal(matches.length, 1, "the capture and waiting chunk must share one durable row");
  });
});

test("chunk rewrites reacquire discovered identities in canonical lock order", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    let queuedContent = "";
    let blockedContent = "";
    for (let index = 0; index < 100 && queuedContent.length === 0; index += 1) {
      const queuedCandidate = `queued identity ${index}`;
      const blockedCandidate = `blocked identity ${index}`;
      const queuedHash = createHash("sha256")
        .update(buildExplicitCaptureDedupKey(queuedCandidate, "fact", "provider-a"))
        .digest("hex");
      const blockedHash = createHash("sha256")
        .update(buildExplicitCaptureDedupKey(blockedCandidate, "fact", "provider-a"))
        .digest("hex");
      if (queuedHash < blockedHash) {
        queuedContent = queuedCandidate;
        blockedContent = blockedCandidate;
      }
    }
    assert.ok(queuedContent.length > 0);

    await storage.writeChunk("nested-lock-order", 0, 1, "fact", queuedContent, {
      source: "explicit-inline-review",
      sourceConnector: "provider-a",
      status: "pending_review",
      tags: ["queued-review"],
    });
    const id = await storage.writeChunk("nested-lock-order", 0, 1, "fact", blockedContent, {
      source: "offline-sync",
      sourceConnector: "provider-a",
      status: "pending_review",
      blockedBy: "tombstone-lock-order",
    });

    assert.equal((await storage.getMemoryById(id))?.content, blockedContent);
  });
});

test("offline sync rechecks blocked identity after waiting on the capture lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A buffer sync must not publish a duplicate after waiting on capture.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "offline-buffer-lock-recheck",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const captureResult = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(captureResult.tombstoneBlocked, true);
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      entered.resolve();
      await release.promise;
    }, identity);
    await entered.promise;

    const incomingFile = [
      "---",
      "id: incoming-buffer-sync",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${tombstoneId}`,
      "---",
      "",
      content,
      "",
    ].join("\n");
    const target = path.join(dir, "facts", "2026-01-01", "incoming-buffer.md");
    const pending = storage.writeOfflineSyncFile(target, Buffer.from(incomingFile, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 25));
    release.resolve();

    await pending;
    await held;
    assert.equal(existsSync(target), false, "sync must not publish a duplicate blocked row");
    const matches = (await storage.readAllMemories()).filter((memory) => memory.content === content);
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.frontmatter.id, captureResult.id);
  });
});
test("offline sync locks queued-review target identities before replacement", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const queuedContent = "A queued review must not disappear during capture dedupe.";
    const queuedResult = await storage.writeMemory("fact", queuedContent, {
      source: "explicit-inline-review",
      sourceConnector: "provider-a",
      status: "pending_review",
      tags: ["explicit-capture", "queued-review"],
    });
    const queuedMemory = await storage.getMemoryById(queuedResult.id);
    assert.ok(queuedMemory);
    const queuedIdentity = buildExplicitCaptureDedupKey(queuedContent, "fact", "provider-a");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      entered.resolve();
      await release.promise;
    }, queuedIdentity);
    await entered.promise;
    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const coordinationAttempted = Promise.withResolvers<void>();
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      if ((Array.isArray(identity) ? identity : [identity]).includes(queuedIdentity)) {
        coordinationAttempted.resolve();
      }
      return await originalLock(task, identity);
    };

    const replacementContent = "The reviewed replacement is now active.";
    const replacementFile = [
      "---",
      "id: queued-review-replacement",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "status: active",
      "---",
      "",
      replacementContent,
      "",
    ].join("\n");
    let completed = false;
    let replacement: Promise<void> | undefined;
    try {
      replacement = storage.writeOfflineSyncFile(queuedMemory.path, Buffer.from(replacementFile, "utf8")).then(() => {
        completed = true;
      });
      const first = await Promise.race([
        coordinationAttempted.promise.then(() => "coordinated" as const),
        replacement.then(() => "completed" as const),
      ]);
      assert.equal(first, "coordinated");
      assert.equal(completed, false, "offline sync must wait for the queued-review identity lock");
      release.resolve();
      await held;
      await replacement;
      assert.equal((await storage.getMemoryById("queued-review-replacement"))?.content, replacementContent);
    } finally {
      release.resolve();
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
      await held.catch(() => undefined);
      await replacement?.catch(() => undefined);
    }
  });
});

test("offline sync reacquires a rewritten blocked target identity", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const tombstoneConfig = {
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    };
    storage.setTombstonesConfig(tombstoneConfig);
    peer.setTombstonesConfig(tombstoneConfig);
    const contentA = "Offline sync incoming identity must replace the target.";
    const contentB = "The target identity is stale before the sync lock is acquired.";
    const contentC = "A peer rewrote the target identity while sync waited.";
    const tombstones = await Promise.all(
      [contentA, contentB, contentC].map((rawContent, index) =>
        storage.appendTombstone({
          reason: "correction",
          createdBy: "user_correction",
          sourceMemoryId: `offline-sync-reloaded-target-${index}`,
          rawContent,
        })
      )
    );
    assert.ok(tombstones.every(Boolean));
    const target = await storage.writeMemory("fact", contentB, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(target.tombstoneBlocked, true);
    const incomingFile = [
      "---",
      "id: incoming-reloaded-target",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${tombstones[0]}`,
      "---",
      "",
      contentA,
      "",
    ].join("\n");
    const targetMemory = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === target.id);
    assert.ok(targetMemory);
    const identityA = buildExplicitCaptureDedupKey(contentA, "fact", "provider-a");
    const identityB = buildExplicitCaptureDedupKey(contentB, "fact", "provider-a");
    const identityC = buildExplicitCaptureDedupKey(contentC, "fact", "provider-a");
    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const capturedIdentities: Array<string | readonly string[] | undefined> = [];
    let firstLock = true;
    let pauseNextPrepare = false;
    const markerEntered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      capturedIdentities.push(identity);
      if (firstLock) {
        firstLock = false;
        await peer.updateMemory(target.id, contentC, { sourceConnector: "provider-a" });
        pauseNextPrepare = true;
      }
      return await originalLock(task, identity);
    };
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (pauseNextPrepare) {
          pauseNextPrepare = false;
          markerEntered.resolve();
          await releaseMarker.promise;
        }
        return marker;
      }
    );

    const sync = storage.writeOfflineSyncFile(targetMemory.path, Buffer.from(incomingFile, "utf8"));
    try {
      await markerEntered.promise;
      const firstKeys = capturedIdentities[0];
      const secondKeys = capturedIdentities[1];
      assert.ok(
        (Array.isArray(firstKeys) ? firstKeys : [firstKeys]).includes(identityB),
        "sync must first observe the original target identity"
      );
      assert.ok(
        (Array.isArray(secondKeys) ? secondKeys : [secondKeys]).includes(identityC),
        "sync must reacquire the rewritten target identity"
      );
      let recaptureCompleted = false;
      const recapture = peer
        .writeMemory("fact", contentC, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          recaptureCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(recaptureCompleted, false, "recapture must wait for the current target identity lock");
      releaseMarker.resolve();
      await sync;
      const recaptured = await recapture;
      assert.equal(recaptured.tombstoneBlocked, true);
      const after = await peer.readAllMemories();
      assert.equal(
        after.find((memory) => memory.path === targetMemory.path)?.content,
        contentA,
        "offline sync must replace the target after holding its current identity lock"
      );
      assert.equal(after.filter((memory) => memory.content === contentC).length, 1);
    } finally {
      releaseMarker.resolve();
      prepareSpy.mock.restore();
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
      await sync.catch(() => undefined);
    }
  });
});

test("offline sync verifies blocked-index hits against exact identities", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const existingContent = "Remember cats.";
    const incomingContent = "Remember cats!";
    const existingTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "exact-identity-existing",
      rawContent: existingContent,
    });
    const incomingTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "exact-identity-incoming",
      rawContent: incomingContent,
    });
    assert.ok(existingTombstone);
    assert.ok(incomingTombstone);
    const existing = await storage.writeMemory("fact", existingContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(existing.tombstoneBlocked, true);
    const incomingFile = [
      "---",
      "id: exact-identity-incoming",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${incomingTombstone}`,
      "---",
      "",
      incomingContent,
      "",
    ].join("\n");
    const target = path.join(dir, "facts", "2026-01-01", "exact-identity-incoming.md");
    await storage.writeOfflineSyncFile(target, Buffer.from(incomingFile, "utf8"));
    assert.equal(existsSync(target), true);
    assert.equal((await storage.readAllMemories()).filter((memory) => memory.content === incomingContent).length, 1);
  });
});

test("offline sync replaces a blocked target when the incoming identity exists elsewhere", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const incomingContent = "Replica canonical content.";
    const targetContent = "Replica stale content.";
    const incomingTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "target-replacement-incoming",
      rawContent: incomingContent,
    });
    const targetTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "target-replacement-target",
      rawContent: targetContent,
    });
    assert.ok(incomingTombstone);
    assert.ok(targetTombstone);
    const incoming = await storage.writeMemory("fact", incomingContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const target = await storage.writeMemory("fact", targetContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(incoming.tombstoneBlocked, true);
    assert.equal(target.tombstoneBlocked, true);
    const incomingFile = [
      "---",
      "id: target-replacement-incoming",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${incomingTombstone}`,
      "---",
      "",
      incomingContent,
      "",
    ].join("\n");
    const targetMemory = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === target.id);
    assert.ok(targetMemory);
    await storage.writeOfflineSyncFile(targetMemory.path, Buffer.from(incomingFile, "utf8"));
    const replaced = (await storage.readAllMemories()).find((memory) => memory.path === targetMemory.path);
    assert.ok(replaced);
    assert.equal(replaced.content, incomingContent);
    assert.equal(replaced.frontmatter.id, "target-replacement-incoming");
  });
});

test("offline sync replaces a non-blocked target when the incoming identity exists elsewhere", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const incomingContent = "Replica canonical content for an active target.";
    const targetContent = "Replica stale content for an active target.";
    const incomingTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "nonblocked-target-incoming",
      rawContent: incomingContent,
    });
    assert.ok(incomingTombstone);
    const incoming = await storage.writeMemory("fact", incomingContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const target = await storage.writeMemory("fact", targetContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(incoming.tombstoneBlocked, true);
    assert.equal(target.tombstoneBlocked, false);
    const targetMemory = await storage.getMemoryById(target.id);
    assert.ok(targetMemory);
    const incomingFile = [
      "---",
      "id: nonblocked-target-incoming",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${incomingTombstone}`,
      "---",
      "",
      incomingContent,
      "",
    ].join("\n");
    await storage.writeOfflineSyncFile(targetMemory.path, Buffer.from(incomingFile, "utf8"));
    const replaced = (await storage.readAllMemories()).find((memory) => memory.path === targetMemory.path);
    assert.ok(replaced);
    assert.equal(replaced.content, incomingContent);
    assert.equal(replaced.frontmatter.id, "nonblocked-target-incoming");
  });
});

test("offline sync applies same-identity durable metadata updates", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Replica metadata needs to stay synchronized.";
    const firstTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "same-identity-before",
      rawContent: content,
    });
    const secondTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "same-identity-after",
      rawContent: content,
    });
    assert.ok(firstTombstone);
    assert.ok(secondTombstone);
    const initial = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(initial.tombstoneBlocked, true);
    const before = await storage.getMemoryById(initial.id);
    assert.ok(before);
    const incomingFile = [
      "---",
      "id: same-identity-after",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-02-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.95",
      "confidenceTier: explicit",
      'tags: ["synced"]',
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${secondTombstone}`,
      "---",
      "",
      content,
      "",
    ].join("\n");
    await storage.writeOfflineSyncFile(before.path, Buffer.from(incomingFile, "utf8"));
    const after = await storage.getMemoryById("same-identity-after");
    assert.ok(after);
    assert.equal(after.content, content);
    assert.equal(after.frontmatter.tags.join(","), "synced");
    assert.equal(after.frontmatter.confidence, 0.95);
    assert.equal(after.frontmatter.confidenceTier, "explicit");
    assert.equal(after.frontmatter.updated, "2026-02-01T00:00:00.000Z");
    assert.equal(after.frontmatter.blockedBy, secondTombstone);
  });
});

test("offline sync mutation rebuilds a loaded tombstone-blocked index", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "An offline sync update changes the blocked provider identity.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-offline-sync",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"), true);

    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory, "blocked memory must be readable before offline sync");
    const updatedAt = new Date(Date.now() + 1_000).toISOString();
    const updatedFile = [
      "---",
      `id: ${memory.frontmatter.id}`,
      "category: fact",
      `created: ${memory.frontmatter.created}`,
      `updated: ${updatedAt}`,
      `source: ${memory.frontmatter.source}`,
      `confidence: ${memory.frontmatter.confidence}`,
      `confidenceTier: ${memory.frontmatter.confidenceTier}`,
      "tags: []",
      "sourceConnector: provider-b",
      "status: pending_review",
      `blockedBy: ${memory.frontmatter.blockedBy}`,
      "---",
      "",
      memory.content,
      "",
    ].join("\n");
    await storage.writeOfflineSyncFile(memory.path, Buffer.from(updatedFile, "utf8"));

    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      false,
      "offline sync must remove the stale provider identity from the loaded index"
    );
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"),
      true,
      "offline sync must add the updated provider identity"
    );
  });
});

test("chunked offline sync reserves the incoming blocked identity before streaming", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Chunked offline sync must coordinate its incoming blocked identity.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "chunked-incoming-identity",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory);

    const updatedFile = [
      "---",
      `id: ${memory.frontmatter.id}`,
      "category: fact",
      `created: ${memory.frontmatter.created}`,
      `updated: ${new Date(Date.now() + 1_000).toISOString()}`,
      `source: ${memory.frontmatter.source}`,
      `confidence: ${memory.frontmatter.confidence}`,
      `confidenceTier: ${memory.frontmatter.confidenceTier}`,
      "tags: []",
      "sourceConnector: provider-b",
      "status: pending_review",
      `blockedBy: ${memory.frontmatter.blockedBy}`,
      "---",
      "",
      memory.content,
      "",
    ].join("\n");
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < updatedFile.length; offset += 31) {
        yield Buffer.from(updatedFile.slice(offset, offset + 31), "utf8");
      }
    })();
    const identity = buildExplicitCaptureDedupKey(memory.content, "fact", "provider-b");
    const releaseState = Promise.withResolvers<void>();
    const enteredState = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      enteredState.resolve();
      await releaseState.promise;
    }, identity);
    await enteredState.promise;

    let completed = false;
    const pending = storage.writeOfflineSyncFileChunks(memory.path, chunks).then(() => {
      completed = true;
    });
    const delayState = Promise.withResolvers<void>();
    setTimeout(delayState.resolve, 50);
    await delayState.promise;
    assert.equal(completed, false, "chunked sync must wait for the incoming identity lock");
    releaseState.resolve();
    await held;
    await pending;
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"), true);
  });
});

test("chunked offline sync scans oversized frontmatter before locking its identity", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Oversized frontmatter sync";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "oversized-frontmatter-sync",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory);

    const largeTags = Array.from({ length: 100_000 }, (_, index) => `"tag-${index}"`).join(", ");
    const updatedFile = [
      "---",
      `id: ${memory.frontmatter.id}`,
      "category: fact",
      `created: ${memory.frontmatter.created}`,
      `updated: ${new Date(Date.now() + 1_000).toISOString()}`,
      `source: ${memory.frontmatter.source}`,
      `confidence: ${memory.frontmatter.confidence}`,
      `confidenceTier: ${memory.frontmatter.confidenceTier}`,
      `tags: [${largeTags}]`,
      "sourceConnector: provider-b",
      "status: pending_review",
      `blockedBy: ${memory.frontmatter.blockedBy}`,
      "---",
      "",
      content,
      "",
    ].join("\n");
    assert.ok(
      updatedFile.indexOf("\n---\n") > 1_048_576,
      "the streamed body delimiter must appear after the chunk buffer limit",
    );
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < updatedFile.length; offset += 32 * 1024) {
        yield Buffer.from(updatedFile.slice(offset, offset + 32 * 1024), "utf8");
      }
    })();
    const incomingIdentity = buildExplicitCaptureDedupKey(content, "fact", "provider-b");
    const releaseState = Promise.withResolvers<void>();
    const enteredState = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      enteredState.resolve();
      await releaseState.promise;
    }, incomingIdentity);
    await enteredState.promise;

    let completed = false;
    const pending = storage.writeOfflineSyncFileChunks(memory.path, chunks).then(() => {
      completed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(completed, false, "oversized frontmatter sync must wait for its incoming identity lock");
    releaseState.resolve();
    await held;
    await pending;
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"), true);
  });
});

test("chunked offline sync lowercases contextual Unicode across staged read boundaries", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const header = (id: string) =>
      [
        "---",
        `id: ${id}`,
        "category: fact",
        "created: 2026-01-01T00:00:00.000Z",
        "updated: 2026-01-01T00:00:00.000Z",
        "source: offline-sync",
        "confidence: 0.8",
        "confidenceTier: implied",
        "tags: []",
        "sourceConnector: provider-a",
        "status: pending_review",
        "blockedBy: tombstone-unicode-boundary",
        "---",
      ].join("\n");
    const incomingHeader = header("unicode-boundary-incoming");
    const firstReadBoundary = SECURE_STORE_ENVELOPE_OVERHEAD_BYTES + 64 * 1024;
    const bodyOffset = Buffer.byteLength(`${incomingHeader}\n`);
    const prefixLength = firstReadBoundary - bodyOffset - Buffer.byteLength("\nΟΣ", "utf8");
    assert.ok(prefixLength > 0);
    const content = `${"x".repeat(prefixLength)}ΟΣΑ${"z".repeat(1_050_000)}`;
    assert.equal(Buffer.byteLength(`${incomingHeader}\n\n${"x".repeat(prefixLength)}ΟΣ`, "utf8"), firstReadBoundary);
    const memoryFile = (id: string) => `${header(id)}\n\n${content}\n`;
    const existingPath = path.join(dir, "facts", "2026-01-01", "unicode-boundary-existing.md");
    await storage.writeOfflineSyncFile(existingPath, Buffer.from(memoryFile("unicode-boundary-existing"), "utf8"));

    const incomingPath = path.join(dir, "facts", "2026-01-01", "unicode-boundary-incoming.md");
    const incoming = Buffer.from(memoryFile("unicode-boundary-incoming"), "utf8");
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < incoming.length; offset += 32 * 1024) {
        yield incoming.subarray(offset, offset + 32 * 1024);
      }
    })();
    await storage.writeOfflineSyncFileChunks(incomingPath, chunks);

    assert.equal(existsSync(incomingPath), false, "the normalized duplicate must not be published");
    const matches = (await storage.readAllMemories()).filter((memory) => memory.content === content);
    assert.equal(matches.length, 1);
  });
});

test("chunked offline sync encrypts oversized staging files when secure storage is enabled", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setSecureStoreKey(Buffer.alloc(32, 7));
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Oversized encrypted staging content";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "encrypted-staging-memory",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory);
    const largeTags = Array.from({ length: 100_000 }, (_, index) => `"tag-${index}"`).join(", ");

    const incomingFile = [
      "---",
      `id: ${memory.frontmatter.id}`,
      "category: fact",
      `created: ${memory.frontmatter.created}`,
      `updated: ${new Date(Date.now() + 1_000).toISOString()}`,
      `source: ${memory.frontmatter.source}`,
      `confidence: ${memory.frontmatter.confidence}`,
      `confidenceTier: ${memory.frontmatter.confidenceTier}`,
      `tags: [${largeTags}]`,
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${memory.frontmatter.blockedBy}`,
      "---",
      "",
      content,
      "",
    ].join("\n");
    assert.ok(incomingFile.length > 1_048_576, "the encrypted staging fixture must exceed the chunk buffer limit");
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < incomingFile.length; offset += 32 * 1024) {
        yield Buffer.from(incomingFile.slice(offset, offset + 32 * 1024), "utf8");
      }
    })();
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const releaseState = Promise.withResolvers<void>();
    const enteredState = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      enteredState.resolve();
      await releaseState.promise;
    }, identity);
    await enteredState.promise;

    const pending = storage.writeOfflineSyncFileChunks(memory.path, chunks);
    const stagingDir = path.join(dir, "state", "tombstone-blocked-capture", "offline-sync-staging");
    let stagePath: string | undefined;
    for (let attempt = 0; attempt < 20 && stagePath === undefined; attempt += 1) {
      const entries = await readdir(stagingDir).catch(() => []);
      if (entries.length > 0) stagePath = path.join(stagingDir, entries[0]);
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(stagePath, "oversized sync must create a staging file before waiting for its lock");
    assert.equal(isEncryptedFile(await readFile(stagePath)), true);
    releaseState.resolve();
    await held;
    await pending;
  });
});

test("chunked offline sync rechecks blocked identity after buffering", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Chunked offline sync must recheck after acquiring the identity lock.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "chunked-recheck",
      rawContent: content,
    });
    assert.ok(tombstoneId);
    const incomingFile = [
      "---",
      "id: incoming-sync",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${tombstoneId}`,
      "---",
      "",
      content,
      "",
    ].join("\n");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const chunks = (async function* (): AsyncIterable<Buffer> {
      const split = Math.floor(incomingFile.length / 2);
      yield Buffer.from(incomingFile.slice(0, split), "utf8");
      entered.resolve();
      await release.promise;
      yield Buffer.from(incomingFile.slice(split), "utf8");
    })();
    const target = path.join(dir, "facts", "2026-01-01", "incoming.md");
    const pending = storage.writeOfflineSyncFileChunks(target, chunks);
    await entered.promise;

    const duplicate = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(duplicate.tombstoneBlocked, true);
    release.resolve();
    await pending;

    assert.equal(existsSync(target), false, "sync must not publish a duplicate blocked row");
    const matches = (await storage.readAllMemories()).filter((memory) => memory.content === content);
    assert.equal(matches.length, 1, "the explicit capture remains the sole blocked row");
  });
});
test("chunked offline sync acquires a target identity discovered in a nested recheck", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const tombstoneConfig = {
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    };
    storage.setTombstonesConfig(tombstoneConfig);
    peer.setTombstonesConfig(tombstoneConfig);
    const targetContent = "The chunk target becomes blocked after its outer lock recheck.";
    const incomingContent = "The incoming chunk replaces the newly blocked target.";
    const incomingTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "chunk-nested-incoming",
      rawContent: incomingContent,
    });
    assert.ok(incomingTombstone);
    const target = await storage.writeMemory("fact", targetContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const targetTombstone = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "chunk-nested-target",
      rawContent: targetContent,
    });
    assert.ok(targetTombstone);
    assert.equal(target.tombstoneBlocked, false);
    const targetMemory = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === target.id);
    assert.ok(targetMemory);
    const incomingFile = [
      "---",
      "id: chunk-nested-incoming",
      "category: fact",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-01T00:00:00.000Z",
      "source: offline-sync",
      "confidence: 0.8",
      "confidenceTier: implied",
      "tags: []",
      "sourceConnector: provider-a",
      "status: pending_review",
      `blockedBy: ${incomingTombstone}`,
      "---",
      "",
      incomingContent,
      "",
    ].join("\n");
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < incomingFile.length; offset += 23) {
        yield Buffer.from(incomingFile.slice(offset, offset + 23), "utf8");
      }
    })();
    const identityC = buildExplicitCaptureDedupKey(targetContent, "fact", "provider-a");
    const storageWithOverrides = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
      runTombstoneBlockedOfflineSyncMutation: (
        target: string,
        after: MemoryFile | null,
        write: () => Promise<void>,
        coordinate?: boolean
      ) => Promise<void>;
    };
    const originalLock = storageWithOverrides.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const originalRun = storageWithOverrides.runTombstoneBlockedOfflineSyncMutation.bind(storage);
    const capturedIdentities: Array<string | readonly string[] | undefined> = [];
    storageWithOverrides.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      capturedIdentities.push(identity);
      return await originalLock(task, identity);
    };
    let rewroteTarget = false;
    let pauseNextPrepare = false;
    const markerEntered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    storageWithOverrides.runTombstoneBlockedOfflineSyncMutation = async (syncTarget, after, write, coordinate) => {
      if (!rewroteTarget) {
        rewroteTarget = true;
        const current = (await peer.readAllMemories()).find((memory) => memory.frontmatter.id === target.id);
        assert.ok(current);
        await peer.writeMemoryFrontmatter(current, {
          status: "pending_review",
          blockedBy: targetTombstone,
        });
        pauseNextPrepare = true;
      }
      return await originalRun(syncTarget, after, write, coordinate);
    };
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (pauseNextPrepare) {
          pauseNextPrepare = false;
          markerEntered.resolve();
          await releaseMarker.promise;
        }
        return marker;
      }
    );

    const sync = storage.writeOfflineSyncFileChunks(targetMemory.path, chunks);
    try {
      await markerEntered.promise;
      assert.ok(
        capturedIdentities.some((identity) => (Array.isArray(identity) ? identity : [identity]).includes(identityC)),
        "nested chunk sync must acquire the identity discovered after the outer recheck"
      );
      let recaptureCompleted = false;
      const recapture = peer
        .writeMemory("fact", targetContent, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          recaptureCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(recaptureCompleted, false, "recapture must wait for the nested target identity lock");
      releaseMarker.resolve();
      await sync;
      const recaptured = await recapture;
      assert.equal(recaptured.tombstoneBlocked, true);
      const after = await peer.readAllMemories();
      assert.equal(
        after.find((memory) => memory.path === targetMemory.path)?.content,
        incomingContent,
        "chunk sync must replace the target only while holding its current identity lock"
      );
      assert.equal(after.filter((memory) => memory.content === targetContent).length, 1);
    } finally {
      releaseMarker.resolve();
      prepareSpy.mock.restore();
      storageWithOverrides.withTombstoneBlockedCaptureWriteLock = originalLock;
      storageWithOverrides.runTombstoneBlockedOfflineSyncMutation = originalRun;
      await sync.catch(() => undefined);
    }
  });
});

test("chunked offline sync streams non-memory files through the host writer", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const target = path.join(dir, "state", "streamed.bin");
    const input = ["first chunk\n", "second chunk\n"];
    let consumed = 0;
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (const value of input) {
        consumed += 1;
        yield Buffer.from(value, "utf8");
      }
    })();

    await storage.writeOfflineSyncFileChunks(target, chunks);

    assert.equal(consumed, input.length);
    assert.equal(await readFile(target, "utf8"), input.join(""));
  });
});

test("large blocked offline sync streams through bounded staging and deduplicates", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const largeContent = "large stream duplicate";
    const largeTags = Array.from({ length: 100_000 }, (_, index) => `"tag-${index}"`).join(", ");
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "large-stream-duplicate",
      rawContent: largeContent,
    });
    assert.ok(tombstoneId);
    const existing = await storage.writeMemory("fact", largeContent, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(existing.tombstoneBlocked, true);
    const incomingFile = Buffer.from(
      [
        "---",
        "id: large-stream-incoming",
        "category: fact",
        "created: 2026-01-01T00:00:00.000Z",
        "updated: 2026-01-01T00:00:00.000Z",
        "source: offline-sync",
        "confidence: 0.8",
        "confidenceTier: implied",
        `tags: [${largeTags}]`,
        "sourceConnector: provider-a",
        "status: pending_review",
        `blockedBy: ${tombstoneId}`,
        "---",
        "",
        largeContent,
        "",
      ].join("\n"),
      "utf8"
    );
    assert.ok(incomingFile.byteLength > 1_048_576);
    const target = path.join(dir, "cold", "large-stream-incoming.md");
    let consumedBytes = 0;
    const chunks = (async function* (): AsyncIterable<Buffer> {
      for (let offset = 0; offset < incomingFile.byteLength; offset += 32 * 1024) {
        const chunk = incomingFile.subarray(offset, offset + 32 * 1024);
        consumedBytes += chunk.byteLength;
        yield chunk;
      }
    })();

    await storage.writeOfflineSyncFileChunks(target, chunks);

    assert.equal(consumedBytes, incomingFile.byteLength);
    assert.equal(existsSync(target), false, "a streamed blocked duplicate must not publish a new row");
    const matches = [...(await storage.readAllMemories()), ...(await storage.readAllColdMemories())].filter(
      (memory) => memory.frontmatter.id === existing.id
    );
    assert.equal(matches.length, 1, "the existing blocked row remains the sole durable duplicate");
  });
});

test("offline sync mutation rebuilds blocked index for every recall category", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A decision-category sync update must refresh blocked capture identity.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-decision-sync",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"), true);

    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory, "blocked memory must be readable before offline sync");
    const movedPath = path.join(dir, "decisions", "2026-01-01", "moved.md");
    await mkdir(path.dirname(movedPath), { recursive: true });
    await rename(memory.path, movedPath);
    const updatedFile = (await readFile(movedPath, "utf8")).replace(
      "sourceConnector: provider-a",
      "sourceConnector: provider-b"
    );
    await storage.writeOfflineSyncFile(movedPath, Buffer.from(updatedFile, "utf8"));

    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      false,
      "offline sync must remove the stale provider identity from every recall category"
    );
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"),
      true,
      "offline sync must add the updated provider identity in every recall category"
    );
  });
});

test("offline sync invalidates cold cache before blocked index rebuild", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A cold blocked rewrite must rebuild from the post-sync cache.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-cold-sync",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"), true);

    const memory = await storage.getMemoryById(result.id);
    assert.ok(memory, "blocked memory must be readable before tier migration");
    const moved = await storage.migrateMemoryToTier(memory, "cold");
    assert.equal(moved.changed, true);
    await storage.readAllColdMemories();
    const updatedFile = (await readFile(moved.targetPath, "utf8")).replace(
      "sourceConnector: provider-a",
      "sourceConnector: provider-b"
    );
    await storage.writeOfflineSyncFile(moved.targetPath, Buffer.from(updatedFile, "utf8"));

    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      false,
      "cold sync must remove the stale provider identity"
    );
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"),
      true,
      "cold sync must index the post-mutation provider identity"
    );
  });
});

test("frontmatter rewrites invalidate cold cache before blocked index sync", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A cold frontmatter rewrite must publish its new blocked identity.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-cold-frontmatter",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    const memory = await storage.getMemoryById(result.id);
    assert.ok(memory, "blocked memory must be readable before tier migration");
    const moved = await storage.migrateMemoryToTier(memory, "cold");
    assert.equal(moved.changed, true);
    const coldMemory = (await storage.readAllColdMemories()).find(
      (candidate) => candidate.frontmatter.id === result.id
    );
    assert.ok(coldMemory, "migrated blocked memory must be readable from cold tier");

    assert.equal(await storage.writeMemoryFrontmatter(coldMemory, { sourceConnector: "provider-b" }), true);
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      false,
      "frontmatter rewrite must remove the stale cold identity"
    );
    assert.equal(
      await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-b"),
      true,
      "frontmatter rewrite must index the updated cold identity"
    );
  });
});

test("memory invalidation rebuilds an unloaded persisted blocked index", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "An invalidated blocked row must leave the persisted index.";
    const tombstoneId = await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "retired-invalidation",
      rawContent: content,
    });
    assert.ok(tombstoneId, "test tombstone must persist");
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(result.tombstoneBlocked, true);
    assert.equal(await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"), true);

    const restarted = new StorageManager(dir);
    restarted.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    assert.equal(await restarted.invalidateMemory(result.id), true);
    assert.equal(
      await restarted.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
      false,
      "memory invalidation must rebuild a persisted index before its first lookup"
    );
  });
});

test("permanent capture lock failures stop retrying", async () => {
  await withMemoryDir(async (dir) => {
    let attempts = 0;
    const index = new TombstoneBlockedCaptureIndex({
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 2, retryBaseMs: 1 }),
      readAllMemories: async () => [],
      readAllColdMemories: async () => [],
      withHeldFileLock: async (_lockPath, _options, task) => {
        attempts += 1;
        return await task(false, {
          failure: "error",
          refresh: async () => false,
        });
      },
    });

    await assert.rejects(
      index.withCaptureWriteLock(async () => "unreachable"),
      /capture write lock acquisition failed/
    );
    assert.equal(attempts, 1, "permanent filesystem failures must not retry as contention");
  });
});

test("pre-load blocked index invalidation rebuilds a persisted index", async () => {
  await withMemoryDir(async (dir) => {
    const content = "A pre-load invalidation must refresh blocked capture identity.";
    const before: MemoryFile = {
      path: path.join(dir, "facts", "blocked.md"),
      frontmatter: {
        id: "preload-blocked",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: [],
        status: "pending_review",
        blockedBy: "preload-tombstone",
        sourceConnector: "provider-a",
      },
      content,
    };
    const after: MemoryFile = {
      ...before,
      frontmatter: {
        ...before.frontmatter,
        sourceConnector: "provider-b",
      },
    };
    const memories = [before];
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 2, retryBaseMs: 1 }),
      readAllMemories: async () => memories,
      readAllColdMemories: async () => [],
    };

    const initial = new TombstoneBlockedCaptureIndex(options);
    await initial.add(before);
    memories[0] = after;

    const restarted = new TombstoneBlockedCaptureIndex(options);
    await restarted.rebuildIfLoaded();
    assert.equal(await restarted.has(content, "fact", "provider-a"), false);
    assert.equal(await restarted.has(content, "fact", "provider-b"), true);
  });
});

test("abandoned pending blocked-index markers rebuild and are reaped", async () => {
  await withMemoryDir(async (dir) => {
    const content = "An abandoned blocked-index writer must not suppress dedupe forever.";
    const memory: MemoryFile = {
      path: path.join(dir, "facts", "abandoned.md"),
      frontmatter: {
        id: "abandoned-blocked",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: [],
        status: "pending_review",
        blockedBy: "abandoned-tombstone",
        sourceConnector: "provider-a",
      },
      content,
    };
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 2, retryBaseMs: 1 }),
      readAllMemories: async () => [memory],
      readAllColdMemories: async () => [],
    };
    const markerDir = path.join(dir, "tombstone-blocked-capture", "rebuild-required");
    await mkdir(markerDir, { recursive: true });
    await writeFile(
      path.join(markerDir, "abandoned-writer"),
      `${JSON.stringify({
        state: "pending",
        pid: process.pid,
        ownerId: "abandoned-writer",
        createdAt: Date.now() - 120_000,
        processStartedAtMs: 1,
      })}\n`,
      "utf8"
    );

    const index = new TombstoneBlockedCaptureIndex(options);
    assert.equal(await index.has(content, "fact", "provider-a"), true);
    assert.deepEqual(await readdir(markerDir), []);
  });
});

test("truncated pending blocked-index markers retain filesystem age and are reaped", async () => {
  await withMemoryDir(async (dir) => {
    const content = "A truncated blocked-index marker must not suppress dedupe forever.";
    const memory: MemoryFile = {
      path: path.join(dir, "facts", "truncated.md"),
      frontmatter: {
        id: "truncated-blocked",
        category: "fact",
        created: new Date(0).toISOString(),
        updated: new Date(0).toISOString(),
        source: "explicit-inline-review",
        confidence: 0.2,
        confidenceTier: "explicit",
        tags: [],
        status: "pending_review",
        blockedBy: "truncated-tombstone",
      },
      content,
    };
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 2, retryBaseMs: 1 }),
      readAllMemories: async () => [memory],
      readAllColdMemories: async () => [],
    };
    const markerDir = path.join(dir, "tombstone-blocked-capture", "rebuild-required");
    await mkdir(markerDir, { recursive: true });
    const markerPath = path.join(markerDir, "truncated-writer");
    await writeFile(markerPath, "{", "utf8");
    const staleAt = new Date(Date.now() - 120_000);
    await utimes(markerPath, staleAt, staleAt);

    const index = new TombstoneBlockedCaptureIndex(options);
    assert.equal(await index.has(content, "fact"), true);
    assert.deepEqual(await readdir(markerDir), []);
  });
});

test("explicit capture write locks serialize identities without head-of-line blocking", async () => {
  await withMemoryDir(async (dir) => {
    const options = {
      stateDir: dir,
      memoryDir: dir,
      secureStoreKeyProvider: () => null,
      secureStoreWriteKeyProvider: () => null,
      lockOptions: () => ({ retryMaxAttempts: 2, retryBaseMs: 1 }),
      readAllMemories: async () => [],
      readAllColdMemories: async () => [],
    };
    const index = new TombstoneBlockedCaptureIndex(options);
    let inFlight = 0;
    let maxInFlight = 0;
    const firstReleaseState = Promise.withResolvers<void>();
    const firstRelease = firstReleaseState.promise;
    const releaseFirst = firstReleaseState.resolve;
    const firstEnteredState = Promise.withResolvers<void>();
    const firstEnteredSignal = firstEnteredState.promise;
    const firstEntered = firstEnteredState.resolve;
    const otherEnteredState = Promise.withResolvers<void>();
    const otherEnteredSignal = otherEnteredState.promise;
    const otherEntered = otherEnteredState.resolve;
    const first = index.withCaptureWriteLock(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      firstEntered();
      await firstRelease;
      inFlight -= 1;
    }, "capture-a");
    await firstEnteredSignal;
    const queued = Promise.all(
      Array.from({ length: 3 }, () =>
        index.withCaptureWriteLock(async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          inFlight -= 1;
        }, "capture-a")
      )
    );
    const other = index.withCaptureWriteLock(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      otherEntered();
      inFlight -= 1;
    }, "capture-b");
    const all = Promise.all([first, queued, other]);
    const timeoutState = Promise.withResolvers<void>();
    setTimeout(timeoutState.resolve, 100);
    try {
      await Promise.race([otherEnteredSignal, timeoutState.promise]);
      assert.equal(maxInFlight, 2, "an unrelated capture identity must not wait behind a slow capture");
    } finally {
      releaseFirst();
      await all;
    }
  });
});
test("blocked generic writes share their explicit-capture identity lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Generic blocked writes must coordinate with explicit captures.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "generic-lock-coordination",
      rawContent: content,
    });
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const firstResult = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const releaseHeldState = Promise.withResolvers<void>();
    const releaseHeld = releaseHeldState.promise;
    const release = releaseHeldState.resolve;
    const enteredState = Promise.withResolvers<void>();
    const enteredSignal = enteredState.promise;
    const entered = enteredState.resolve;
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      entered();
      await releaseHeld;
    }, identity);
    await enteredSignal;
    let completed = false;
    const pending = storage
      .writeMemory("fact", content, {
        source: "test",
        sourceConnector: "provider-a",
      })
      .then((result) => {
        completed = true;
        return result;
      });
    const delayState = Promise.withResolvers<void>();
    setTimeout(delayState.resolve, 50);
    await delayState.promise;
    assert.equal(completed, false, "a matching generic write must wait for the capture lock");
    release();
    await held;
    const result = await pending;
    assert.ok(firstResult);
    assert.equal(result.tombstoneBlocked, true);
    assert.equal(result.id, firstResult.id, "the waiting writer must recheck identity after lock acquisition");
    assert.equal(result.duplicateOf, firstResult.id, "the coalesced blocked write must identify its duplicate");
    assert.equal((await storage.readAllMemories()).length, 1, "the duplicate row must not be persisted");
  });
});

test("blocked invalidation reserves the index marker before deleting under the identity lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const peer = new StorageManager(dir);
    await peer.ensureDirectories();
    peer.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "Invalidating a blocked row must serialize with recapture.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "blocked-invalidation-lock",
      rawContent: content,
    });
    const first = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(first.tombstoneBlocked, true);
    await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a");
    await peer.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a");

    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<boolean>,
        identity?: string | readonly string[]
      ) => Promise<boolean>;
    };
    let capturedIdentity: string | readonly string[] | undefined;
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, lockIdentity) => {
      capturedIdentity = lockIdentity;
      return originalLock(task, lockIdentity);
    };
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    let paused = false;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (!paused) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return marker;
      }
    );

    const invalidation = storage.invalidateMemory(first.id);
    try {
      const enteredBeforeTimeout = await Promise.race([
        entered.promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      assert.equal(enteredBeforeTimeout, true, "blocked invalidation must reserve its rebuild marker before unlinking");
      assert.ok(Array.isArray(capturedIdentity) && capturedIdentity.includes(identity));
      assert.ok(Array.isArray(capturedIdentity) && capturedIdentity.some((key) => key.startsWith("path ")));
      assert.ok(
        (await readdir(path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required"))).length > 0,
        "blocked invalidation must publish its rebuild marker before unlinking"
      );

      let peerCompleted = false;
      const recapture = peer
        .writeMemory("fact", content, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          peerCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(peerCompleted, false, "recapture must wait while invalidation owns the identity lock");
      release.resolve();
      assert.equal(await invalidation, true);
      const second = await recapture;
      assert.equal(second.tombstoneBlocked, true);
      assert.notEqual(second.id, first.id);
      assert.equal((await peer.readAllMemories()).filter((memory) => memory.content === content).length, 1);
    } finally {
      release.resolve();
      prepareSpy.mock.restore();
      await invalidation.catch(() => false);
    }
  });
});

test("blocked archive serializes capture scans with the archive transition", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const tombstoneConfig = {
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    };
    storage.setTombstonesConfig(tombstoneConfig);
    peer.setTombstonesConfig(tombstoneConfig);
    const content = "Archiving a blocked row must serialize with recapture.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "blocked-archive-lock",
      rawContent: content,
    });
    const first = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(first.tombstoneBlocked, true);
    const firstMemory = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === first.id);
    assert.ok(firstMemory);
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a");
    await peer.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a");

    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    let capturedIdentity: string | readonly string[] | undefined;
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, lockIdentity) => {
      capturedIdentity = lockIdentity;
      return await originalLock(task, lockIdentity);
    };

    const markerEntered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    let paused = false;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (!paused) {
          paused = true;
          markerEntered.resolve();
          await releaseMarker.promise;
        }
        return marker;
      }
    );

    const archive = storage.archiveMemory(firstMemory);
    try {
      const enteredBeforeTimeout = await Promise.race([
        markerEntered.promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      assert.equal(enteredBeforeTimeout, true, "archive must reserve its marker under the capture lock");
      assert.ok(Array.isArray(capturedIdentity) && capturedIdentity.includes(identity));
      assert.ok(Array.isArray(capturedIdentity) && capturedIdentity.some((key) => key.startsWith("path ")));

      let recaptureCompleted = false;
      const recapture = peer
        .writeMemory("fact", content, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          recaptureCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(recaptureCompleted, false, "recapture must wait while archive owns the identity lock");

      releaseMarker.resolve();
      const archivePath = await archive;
      assert.ok(archivePath);
      const second = await recapture;
      assert.equal(second.tombstoneBlocked, true);
      assert.notEqual(second.id, first.id);
      assert.equal(
        (await peer.readAllMemories()).filter((memory) => memory.content === content).length,
        1,
        "recapture must recreate the review row after archive removes the old row"
      );
      assert.equal(
        await peer.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
        true,
        "the recreated review row must remain indexed"
      );
    } finally {
      releaseMarker.resolve();
      prepareSpy.mock.restore();
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
      await archive.catch(() => null);
    }
  });
});

test("blocked archive failures discard their uncommitted rebuild marker", async () => {
  await withMemoryDir(async (dir) => {
    class FailingArchiveStorageManager extends StorageManager {
      failArchiveWrites = false;

      public override writeStorageSecureFile(
        filePath: string,
        content: string | Buffer,
        forceEncrypt = false
      ): Promise<void> {
        if (this.failArchiveWrites && filePath.includes(`${path.sep}archive${path.sep}`)) {
          return Promise.reject(new Error("simulated archive write failure"));
        }
        return super.writeStorageSecureFile(filePath, content, forceEncrypt);
      }
    }

    const storage = new FailingArchiveStorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A failed blocked archive must not poison rebuild state.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "failed-blocked-archive",
      rawContent: content,
    });
    const result = await storage.writeMemory("fact", content, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const memory = (await storage.readAllMemories()).find((candidate) => candidate.frontmatter.id === result.id);
    assert.ok(memory);
    await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a");
    const markerDir = path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required");
    storage.failArchiveWrites = true;

    assert.equal(await storage.archiveMemory(memory), null);
    assert.deepEqual(await readdir(markerDir), []);
    assert.equal(await storage.isTombstoneBlockedExplicitCaptureIndexAuthoritative(), true);
  });
});
test("blocked invalidation reacquires the reloaded identity lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const tombstoneConfig = {
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    };
    storage.setTombstonesConfig(tombstoneConfig);
    peer.setTombstonesConfig(tombstoneConfig);
    const contentA = "Blocked invalidation must follow a rewritten identity.";
    const contentB = "The peer rewrites the blocked row before invalidation acquires its lock.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "reloaded-identity-lock",
      rawContent: contentA,
    });
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "reloaded-identity-lock-b",
      rawContent: contentB,
    });
    const first = await storage.writeMemory("fact", contentA, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(first.tombstoneBlocked, true);
    const identityA = buildExplicitCaptureDedupKey(contentA, "fact", "provider-a");
    const identityB = buildExplicitCaptureDedupKey(contentB, "fact", "provider-a");
    await storage.hasTombstoneBlockedExplicitCapture(contentA, "fact", "provider-a");
    await peer.hasTombstoneBlockedExplicitCapture(contentA, "fact", "provider-a");

    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const capturedIdentities: Array<string | readonly string[] | undefined> = [];
    let firstLock = true;
    let pauseNextPrepare = false;
    const markerEntered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      capturedIdentities.push(identity);
      if (firstLock) {
        firstLock = false;
        await peer.updateMemory(first.id, contentB, { sourceConnector: "provider-a" });
        pauseNextPrepare = true;
      }
      return await originalLock(task, identity);
    };
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (pauseNextPrepare) {
          pauseNextPrepare = false;
          markerEntered.resolve();
          await releaseMarker.promise;
        }
        return marker;
      }
    );

    const invalidation = storage.invalidateMemory(first.id);
    try {
      await markerEntered.promise;
      assert.deepEqual(
        capturedIdentities.map((identity) =>
          (Array.isArray(identity) ? identity : [identity]).filter((key) => key?.startsWith("category "))
        ),
        [[identityA], [identityA, identityB]]
      );
      assert.ok(
        capturedIdentities.every((identity) =>
          (Array.isArray(identity) ? identity : [identity]).some((key) => key?.startsWith("path "))
        )
      );
      let recaptureCompleted = false;
      const recapture = peer
        .writeMemory("fact", contentB, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          recaptureCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(recaptureCompleted, false, "recapture must wait for the reloaded identity lock");
      releaseMarker.resolve();
      assert.equal(await invalidation, true);
      const second = await recapture;
      assert.equal(second.tombstoneBlocked, true);
      assert.notEqual(second.id, first.id);
      assert.equal((await peer.readAllMemories()).filter((memory) => memory.content === contentB).length, 1);
    } finally {
      releaseMarker.resolve();
      prepareSpy.mock.restore();
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
      await invalidation.catch(() => false);
    }
  });
});
test("blocked rewrites reacquire a target identity changed before update", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const tombstoneConfig = {
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    };
    storage.setTombstonesConfig(tombstoneConfig);
    peer.setTombstonesConfig(tombstoneConfig);
    const contentA = "Blocked update starts with identity A.";
    const contentB = "A peer rewrites the target to identity B before update locks.";
    const contentC = "The update itself must publish identity C.";
    for (const [sourceMemoryId, rawContent] of [
      ["blocked-update-a", contentA],
      ["blocked-update-b", contentB],
      ["blocked-update-c", contentC],
    ] as const) {
      assert.ok(
        await storage.appendTombstone({
          reason: "correction",
          createdBy: "user_correction",
          sourceMemoryId,
          rawContent,
        })
      );
    }
    const target = await storage.writeMemory("fact", contentA, {
      source: "test",
      sourceConnector: "provider-a",
    });
    assert.equal(target.tombstoneBlocked, true);
    const targetMemory = (await storage.readAllMemories()).find((memory) => memory.frontmatter.id === target.id);
    assert.ok(targetMemory);
    const identityA = buildExplicitCaptureDedupKey(contentA, "fact", "provider-a");
    const identityB = buildExplicitCaptureDedupKey(contentB, "fact", "provider-a");
    const identityC = buildExplicitCaptureDedupKey(contentC, "fact", "provider-a");
    const storageWithOverride = storage as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalLock = storageWithOverride.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const capturedIdentities: Array<string | readonly string[] | undefined> = [];
    let firstLock = true;
    let pauseNextPrepare = false;
    const markerEntered = Promise.withResolvers<void>();
    const releaseMarker = Promise.withResolvers<void>();
    storageWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      capturedIdentities.push(identity);
      if (firstLock) {
        firstLock = false;
        await peer.updateMemory(target.id, contentB, { sourceConnector: "provider-a" });
        pauseNextPrepare = true;
      }
      return await originalLock(task, identity);
    };
    const originalPrepare = TombstoneBlockedCaptureIndex.prototype.prepareWrite;
    const prepareSpy = mock.method(
      TombstoneBlockedCaptureIndex.prototype,
      "prepareWrite",
      async function (this: TombstoneBlockedCaptureIndex) {
        const marker = await originalPrepare.call(this);
        if (pauseNextPrepare) {
          pauseNextPrepare = false;
          markerEntered.resolve();
          await releaseMarker.promise;
        }
        return marker;
      }
    );

    const update = storage.updateMemory(target.id, contentC, { sourceConnector: "provider-a" });
    try {
      await markerEntered.promise;
      assert.equal(capturedIdentities.length, 2);
      const firstKeys = capturedIdentities[0];
      const secondKeys = capturedIdentities[1];
      assert.ok(
        (Array.isArray(firstKeys) ? firstKeys : [firstKeys]).includes(identityA),
        "update must first lock the identity read before the peer rewrite"
      );
      assert.ok(
        (Array.isArray(secondKeys) ? secondKeys : [secondKeys]).includes(identityB),
        "update must reacquire the rewritten target identity"
      );
      let recaptureCompleted = false;
      const recapture = peer
        .writeMemory("fact", contentB, {
          source: "test",
          sourceConnector: "provider-a",
        })
        .then((result) => {
          recaptureCompleted = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(recaptureCompleted, false, "recapture must wait for the rewritten target identity lock");
      releaseMarker.resolve();
      assert.equal(await update, true);
      const recaptured = await recapture;
      assert.equal(recaptured.tombstoneBlocked, true);
      const after = await peer.readAllMemories();
      assert.equal(
        after.find((memory) => memory.path === targetMemory.path)?.content,
        contentC,
        "update must write only after holding the current target identity lock"
      );
      assert.equal(after.filter((memory) => memory.content === contentB).length, 1);
    } finally {
      releaseMarker.resolve();
      prepareSpy.mock.restore();
      storageWithOverride.withTombstoneBlockedCaptureWriteLock = originalLock;
      await update.catch(() => false);
    }
  });
});

test("blocked explicit writes reuse the active identity lock", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked explicit write must not reacquire its identity lock.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "reentrant-explicit-lock",
      rawContent: content,
    });
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");

    const result = await storage.withTombstoneBlockedCaptureWriteLock(
      () =>
        storage.writeMemory("fact", content, {
          source: "explicit",
          sourceConnector: "provider-a",
        }),
      identity
    );

    assert.equal(result.tombstoneBlocked, true);
    assert.equal((await storage.readAllMemories()).length, 1);
  });
});

test("blocked dedupe preserves punctuation and connector identity", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "identity-preservation",
      rawContent: "Remember cats.",
    });
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "connector-preservation",
      rawContent: "Remember dogs.",
    });

    const punctuationA = await storage.writeMemory("fact", "Remember cats.", {
      source: "test",
      sourceConnector: "provider-a",
    });
    const punctuationB = await storage.writeMemory("fact", "Remember cats!", {
      source: "test",
      sourceConnector: "provider-a",
    });
    const connectorA = await storage.writeMemory("fact", "Remember dogs.", {
      source: "test",
      sourceConnector: "provider-a",
    });
    const connectorB = await storage.writeMemory("fact", "Remember dogs.", {
      source: "test",
      sourceConnector: "provider.a",
    });

    assert.equal(punctuationA.tombstoneBlocked, true);
    assert.equal(punctuationB.tombstoneBlocked, true);
    assert.equal(connectorA.tombstoneBlocked, true);
    assert.equal(connectorB.tombstoneBlocked, true);
    assert.notEqual(punctuationA.id, punctuationB.id);
    assert.notEqual(connectorA.id, connectorB.id);
    assert.equal((await storage.readAllMemories()).length, 4);
  });
});

test("blocked write failures clear their uncommitted rebuild marker", async () => {
  await withMemoryDir(async (dir) => {
    class FailingStorageManager extends StorageManager {
      failWrites = false;

      public override writeStorageSecureFile(
        filePath: string,
        content: string | Buffer,
        forceEncrypt = false
      ): Promise<void> {
        if (this.failWrites) return Promise.reject(new Error("simulated durable write failure"));
        return super.writeStorageSecureFile(filePath, content, forceEncrypt);
      }
    }

    const storage = new FailingStorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A failed blocked write must not poison the rebuild state.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "failed-blocked-write",
      rawContent: content,
    });
    const markerDir = path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required");
    storage.failWrites = true;
    await assert.rejects(
      storage.writeMemory("fact", content, {
        source: "test",
        sourceConnector: "provider-a",
      }),
      /simulated durable write failure/
    );
    assert.deepEqual(await readdir(markerDir), []);
  });
});

test("blocked writes stay successful when post-commit marker publication fails", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A durable blocked write must survive marker publication failure.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "marker-publication-failure",
      rawContent: content,
    });
    const markerDir = path.join(dir, "state", "tombstone-blocked-capture", "rebuild-required");
    const commitSpy = mock.method(TombstoneBlockedCaptureIndex.prototype, "commitWrite", async () => {
      throw new Error("simulated marker publication failure");
    });
    try {
      const result = await storage.writeMemory("fact", content, {
        source: "test",
        sourceConnector: "provider-a",
      });
      assert.equal(result.tombstoneBlocked, true);
      assert.ok(await storage.getMemoryById(result.id), "the durable memory must remain readable");
      assert.deepEqual(await readdir(markerDir), [], "the index hook should clear the retried marker");
      assert.equal(
        await storage.hasTombstoneBlockedExplicitCapture(content, "fact", "provider-a"),
        true,
        "the retried marker publication must leave the blocked identity indexed"
      );
      assert.equal(await storage.isTombstoneBlockedExplicitCaptureIndexAuthoritative(), true);
    } finally {
      commitSpy.mock.restore();
    }
  });
});

test("blocked additions exclude their own marker from rebuild checks", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    storage.setTombstonesConfig({
      enabled: true,
      semanticMatch: false,
      semanticThreshold: 0.9,
      namespace: "default",
    });
    const content = "A blocked addition should update the index incrementally.";
    await storage.appendTombstone({
      reason: "correction",
      createdBy: "user_correction",
      sourceMemoryId: "incremental-blocked-add",
      rawContent: content,
    });
    await storage.hasTombstoneBlockedExplicitCapture("unrelated", "fact", "provider-a");
    let rebuilds = 0;
    const rebuildSpy = mock.method(ContentHashIndex.prototype, "rebuildUnderLock", async () => {
      rebuilds += 1;
      return true;
    });
    try {
      const result = await storage.writeMemory("fact", content, {
        source: "test",
        sourceConnector: "provider-a",
      });
      assert.equal(result.tombstoneBlocked, true);
      assert.equal(rebuilds, 0);
    } finally {
      rebuildSpy.mock.restore();
    }
  });
});

test("queued-review dispositions coordinate with explicit capture dedupe", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const content = "A queued-review disposition must hold its capture identity lock.";
    const result = await storage.writeMemory("fact", content, {
      source: "explicit-inline-review",
      sourceConnector: "provider-a",
      status: "pending_review",
      tags: ["explicit-capture", "queued-review"],
    });
    const memory = await storage.getMemoryById(result.id);
    assert.ok(memory);
    const identity = buildExplicitCaptureDedupKey(content, "fact", "provider-a");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = storage.withTombstoneBlockedCaptureWriteLock(async () => {
      entered.resolve();
      await release.promise;
    }, identity);
    const disposition = (async () => {
      await entered.promise;
      let completed = false;
      const update = storage.writeMemoryFrontmatter(memory, { status: "rejected" }).then((value) => {
        completed = true;
        return value;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(completed, false, "queued-review disposition must wait for the capture identity lock");
      release.resolve();
      assert.equal(await update, true);
    })();
    try {
      await disposition;
      await held;
      assert.equal((await storage.getMemoryById(result.id))?.frontmatter.status, "rejected");
    } finally {
      release.resolve();
      await held.catch(() => undefined);
      await disposition.catch(() => undefined);
    }
  });
});

test("active rewrites serialize the target path across their read and write", async () => {
  await withMemoryDir(async (dir) => {
    const storage = new StorageManager(dir);
    const peer = new StorageManager(dir);
    await storage.ensureDirectories();
    await peer.ensureDirectories();
    const contentA = "An active target is read before a concurrent update.";
    const contentB = "The concurrent update must run after the in-flight write.";
    const contentC = "The in-flight update holds the path through persistence.";
    const target = await storage.writeMemory("fact", contentA, {
      source: "test",
      sourceConnector: "provider-a",
    });
    const targetMemory = await storage.getMemoryById(target.id);
    assert.ok(targetMemory);

    const readPaused = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const storageWithOverrides = storage as unknown as {
      readMemoryByPath: (filePath: string) => Promise<MemoryFile | null>;
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalRead = storageWithOverrides.readMemoryByPath.bind(storage);
    let pauseRead = true;
    storageWithOverrides.readMemoryByPath = async (filePath) => {
      const current = await originalRead(filePath);
      // Pause the read under the lock, not the lookup by id before it.
      if (pauseRead && storageIdentities.length > 0 && filePath === targetMemory.path) {
        pauseRead = false;
        readPaused.resolve();
        await releaseRead.promise;
      }
      return current;
    };
    const originalStorageLock = storageWithOverrides.withTombstoneBlockedCaptureWriteLock.bind(storage);
    const storageIdentities: Array<string | readonly string[] | undefined> = [];
    storageWithOverrides.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      storageIdentities.push(identity);
      return await originalStorageLock(task, identity);
    };

    const peerWithOverride = peer as unknown as {
      withTombstoneBlockedCaptureWriteLock: (
        task: () => Promise<unknown>,
        identity?: string | readonly string[]
      ) => Promise<unknown>;
    };
    const originalPeerLock = peerWithOverride.withTombstoneBlockedCaptureWriteLock.bind(peer);
    const peerLockRequested = Promise.withResolvers<void>();
    const peerIdentities: Array<string | readonly string[] | undefined> = [];
    peerWithOverride.withTombstoneBlockedCaptureWriteLock = async (task, identity) => {
      peerIdentities.push(identity);
      peerLockRequested.resolve();
      return await originalPeerLock(task, identity);
    };

    const update = storage.updateMemory(target.id, contentC, { sourceConnector: "provider-a" });
    let competingUpdate: Promise<boolean> | undefined;
    let competingFinished = false;
    try {
      await readPaused.promise;
      competingUpdate = peer.updateMemory(target.id, contentB, { sourceConnector: "provider-a" }).then((updated) => {
        competingFinished = true;
        return updated;
      });
      await peerLockRequested.promise;
      const contentionWindow = Promise.withResolvers<void>();
      setTimeout(contentionWindow.resolve, 50);
      await contentionWindow.promise;
      const pathIdentity = buildCapturePathLockIdentity(targetMemory.path);
      assert.ok(
        storageIdentities.some((identity) => (Array.isArray(identity) ? identity : [identity]).includes(pathIdentity))
      );
      assert.ok(
        peerIdentities.some((identity) => (Array.isArray(identity) ? identity : [identity]).includes(pathIdentity))
      );
      assert.equal(competingFinished, false, "the peer must wait while the first writer holds the target path");

      releaseRead.resolve();
      assert.equal(await update, true);
      assert.equal(await competingUpdate, true);
      assert.equal((await peer.getMemoryById(target.id))?.content, contentB);
    } finally {
      releaseRead.resolve();
      storageWithOverrides.readMemoryByPath = originalRead;
      storageWithOverrides.withTombstoneBlockedCaptureWriteLock = originalStorageLock;
      peerWithOverride.withTombstoneBlockedCaptureWriteLock = originalPeerLock;
      await update.catch(() => false);
      await competingUpdate?.catch(() => false);
    }
  });
});
