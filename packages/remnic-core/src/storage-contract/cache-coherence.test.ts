/**
 * Issue #1533 — Phase A contract test: cache coherence across instances.
 *
 * Rule 37 (memory-cache): write via instance A, read via a FRESH instance B
 * over the same dir → B sees the write. The module-level caches
 * (readAllMemories in-flight, version sentinels) are keyed by baseDir and
 * shared/static — this test pins that a write invalidates correctly so a
 * second instance never serves stale data.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, chmod, mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { MemoryFile, MemoryFrontmatter } from "../types.js";
import { StorageManager } from "../storage.js";
import {
  bumpCorpusMembershipVersion,
  getCorpusMembershipVersion,
  getCorpusMembershipVersionKey,
} from "../projected-path-cache.js";
import { resetStaticCaches } from "./harness.js";
import { getCachedQmdSearch, setCachedQmdSearch } from "../memory-cache.js";

test("cache-coherence: write via instance A, read via fresh instance B → B sees the write", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cache-coherence-"));
  try {
    resetStaticCaches();
    const smA = new StorageManager(dir);
    await smA.ensureDirectories();

    const { id: id } = await smA.writeMemory("fact", "written by A");

    // Fresh instance over the same dir
    const smB = new StorageManager(dir);
    await smB.ensureDirectories();
    const found = await smB.getMemoryById(id);
    assert.ok(found, "instance B must see the memory written by instance A");
    assert.equal(found!.content, "written by A");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache-coherence: delete via instance A is reflected in fresh instance B", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cache-del-"));
  try {
    resetStaticCaches();
    const smA = new StorageManager(dir);
    await smA.ensureDirectories();
    const { id: id } = await smA.writeMemory("fact", "to be deleted");

    // Confirm B sees it
    const smB = new StorageManager(dir);
    await smB.ensureDirectories();
    assert.ok(await smB.getMemoryById(id));

    // A deletes
    await smA.invalidateMemory(id);

    // Fresh instance C must NOT see it
    const smC = new StorageManager(dir);
    await smC.ensureDirectories();
    const found = await smC.getMemoryById(id);
    assert.equal(found, null, "fresh instance must not see a deleted memory");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache-coherence: readAllMemories reflects writes across instances after invalidation", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cache-list-"));
  try {
    resetStaticCaches();
    const smA = new StorageManager(dir);
    await smA.ensureDirectories();
    await smA.writeMemory("fact", "first");
    await smA.writeMemory("decision", "second");

    const smB = new StorageManager(dir);
    await smB.ensureDirectories();
    const all = await smB.readAllMemories();
    assert.ok(all.length >= 2, "fresh instance must list all written memories");

    // Write more via A
    await smA.writeMemory("principle", "third");

    const smC = new StorageManager(dir);
    await smC.ensureDirectories();
    const allAfter = await smC.readAllMemories();
    assert.ok(allAfter.length >= 3, "fresh instance must see the additional write");
    assert.ok(allAfter.some((m) => m.content === "third"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

type ScanSpy = { _readAllMemoriesFromDisk: () => Promise<unknown> };

function installScanSpy(sm: StorageManager): { scans: () => number } {
  const spy = sm as unknown as ScanSpy;
  const orig = spy._readAllMemoriesFromDisk.bind(sm);
  let count = 0;
  // Argument-transparent: the COS-825 snapshot parameter must reach the real
  // scan or the spy itself would disable snapshot publication.
  spy._readAllMemoriesFromDisk = async (...args: Parameters<StorageManager["_readAllMemoriesFromDisk"]>) => {
    count += 1;
    // @ts-expect-error -- the private method is exposed for observation only.
    return orig(...args);
  };
  return { scans: () => count };
}

test("hot cache (#1902): a warm readAllMemories() serves without re-scanning disk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-warm-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "A");
    await sm.readAllMemories(); // warming scan populates the hot cache
    const spy = installScanSpy(sm);
    const warm = await sm.readAllMemories();
    assert.equal(spy.scans(), 0, "a warm read must not touch disk");
    assert.ok(warm.some((m) => m.content === "A"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): a single-file write patches the cache in place — next read stays warm", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-patch-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "A");
    await sm.readAllMemories(); // warm
    const spy = installScanSpy(sm);
    await sm.writeMemory("fact", "B"); // patch-on-write keeps the entry warm
    const after = await sm.readAllMemories();
    assert.equal(spy.scans(), 0, "patch-on-write must keep the cache warm (no rescan)");
    assert.ok(after.some((m) => m.content === "B"), "the newly written fact is present");
    assert.ok(after.some((m) => m.content === "A"), "the prior fact survives the patch");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902+COS-825): a peer corpus-version bump with unchanged disk promotes instead of rescanning", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-peer-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "A");
    await sm.readAllMemories(); // warm
    const spy = installScanSpy(sm);
    // Simulate a peer process advancing the on-disk corpus sentinel (its byte
    // size IS the version) without touching any file. The disk is provably
    // unchanged, so the warm entry is validated and promoted — no re-read.
    await appendFile(path.join(dir, "state", ".memory-corpus-version.log"), "x");
    const afterPeer = await sm.readAllMemories();
    assert.equal(spy.scans(), 0, "an unchanged disk must promote, not rescan");
    assert.ok(afterPeer.some((m) => m.content === "A"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902+COS-825): a peer write forces exactly one rescan and is served", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-peer-write-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "A");
    await sm.readAllMemories(); // warm
    const spy = installScanSpy(sm);
    // A peer process writes a NEW memory file out-of-band (plain fs write, no
    // shared cache to patch) and advances the sentinel, its own write order.
    const dateToken = new Date().toISOString().slice(0, 10);
    const peerDir = path.join(dir, "facts", dateToken);
    await mkdir(peerDir, { recursive: true });
    await writeFile(
      path.join(peerDir, "peerfact1.md"),
      "---\nid: peerfact1\ncategory: fact\ncreated: 2026-12-02T00:00:00.000Z\n---\n\nPEER BODY\n",
    );
    await appendFile(path.join(dir, "state", ".memory-corpus-version.log"), "x");
    const afterPeer = await sm.readAllMemories();
    assert.equal(spy.scans(), 1, "a real peer write must force exactly one rescan");
    assert.ok(afterPeer.some((m) => m.content === "PEER BODY"), "the peer's memory is served after the rescan");
    assert.ok(afterPeer.some((m) => m.content === "A"));
    // The rescan re-arms a valid snapshot: a further unchanged-disk bump promotes.
    await appendFile(path.join(dir, "state", ".memory-corpus-version.log"), "x");
    await sm.readAllMemories();
    assert.equal(spy.scans(), 1, "the re-armed snapshot validates a second peer bump");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): a delete rescans and drops the removed memory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-del-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    const { id } = await sm.writeMemory("fact", "A");
    await sm.writeMemory("fact", "B");
    await sm.readAllMemories(); // warm
    await sm.invalidateMemory(id); // delete drops the hot layer wholesale
    const after = await sm.readAllMemories();
    assert.ok(after.some((m) => m.content === "B"), "surviving memory remains");
    assert.ok(!after.some((m) => m.content === "A"), "the deleted memory is gone");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902/#1904 compat): a plain fact create does NOT bump memory-status (entity cache stays warm)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-status-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "seed"); // establish the state dir + baseline
    const before = sm.getMemoryStatusVersion();
    await sm.writeMemory("fact", "another create");
    assert.equal(
      sm.getMemoryStatusVersion(),
      before,
      "a plain fact create must not bump memory-status (the entity cache keys on it)",
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): hotMemoriesCacheEnabled=false forces every read to rescan", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-off-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir, undefined, false); // gate off
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "A");
    const spy = installScanSpy(sm);
    await sm.readAllMemories();
    await sm.readAllMemories();
    assert.equal(spy.scans(), 2, "with the cache disabled, each sequential read scans disk");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): the gate default is isolated per memory dir (Codex P2)", async () => {
  const dirOff = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-perdir-off-"));
  const dirOn = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-perdir-on-"));
  try {
    resetStaticCaches();
    // Register divergent per-dir settings; a later registration must NOT flip
    // an earlier dir's behavior (the "last orchestrator wins" bug).
    StorageManager.setHotMemoriesCacheDefault(dirOff, false);
    StorageManager.setHotMemoriesCacheDefault(dirOn, true);
    // Constructed WITHOUT a per-instance override, so each resolves its own
    // dir's registered default.
    const smOff = new StorageManager(dirOff);
    const smOn = new StorageManager(dirOn);
    await smOff.ensureDirectories();
    await smOff.writeMemory("fact", "A");
    await smOn.ensureDirectories();
    await smOn.writeMemory("fact", "B");
    const spyOff = installScanSpy(smOff);
    const spyOn = installScanSpy(smOn);
    await smOff.readAllMemories();
    await smOff.readAllMemories();
    await smOn.readAllMemories();
    await smOn.readAllMemories();
    assert.equal(spyOff.scans(), 2, "dir registered false rescans on every read");
    assert.equal(spyOn.scans(), 1, "dir registered true serves the second read from cache");
  } finally {
    resetStaticCaches();
    await rm(dirOff, { recursive: true, force: true });
    await rm(dirOn, { recursive: true, force: true });
  }
});

test("hot cache (#1902): flushAccessTracking patches locally + bumps for cross-process coherence", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-access-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    const { id } = await sm.writeMemory("fact", "trackable");
    // Warm the cache.
    const warm = await sm.readAllMemories();
    assert.equal(warm.length, 1);
    const versionBefore = sm.getMemoryCorpusVersion();
    const spy = installScanSpy(sm);
    await sm.flushAccessTracking([
      { memoryId: id, newCount: 7, lastAccessed: "2026-07-16T00:00:00.000Z" },
    ]);
    const after = await sm.readAllMemories();
    // Local process: patched in place + re-keyed, so no rescan and fresh counts.
    assert.equal(spy.scans(), 0, "access-tracking flush must not rescan the corpus locally");
    const m = after.find((x) => x.frontmatter.id === id);
    assert.equal(m?.frontmatter.accessCount, 7, "hot cache reflects the flushed access count");
    assert.equal(m?.frontmatter.lastAccessed, "2026-07-16T00:00:00.000Z");
    // Cross-process: the shared sentinel advanced so peer processes rescan and
    // never overwrite this process's increment (Codex P2).
    assert.ok(
      sm.getMemoryCorpusVersion() > versionBefore,
      "access-tracking flush advances the corpus sentinel for peer coherence",
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): ensureDirectories activates a version-0 corpus so reads cache (Cursor Medium)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-zero-"));
  try {
    resetStaticCaches();
    // Simulate an existing corpus with NO sentinel yet: write a fact file
    // directly to disk (bypassing StorageManager, so nothing bumps the sentinel).
    await mkdir(path.join(dir, "facts"), { recursive: true });
    await writeFile(path.join(dir, "facts", "a.md"), "---\nid: fact-a\n---\nA");
    const sm = new StorageManager(dir);
    assert.equal(sm.getMemoryCorpusVersion(), 0, "precondition: sentinel starts at 0");
    // The daemon calls ensureDirectories() at startup (before serving reads); it
    // seeds a nonzero sentinel so the hot path engages on a read-heavy workload.
    await sm.ensureDirectories();
    assert.ok(sm.getMemoryCorpusVersion() > 0, "ensureDirectories activates the sentinel");
    const spy = installScanSpy(sm);
    const first = await sm.readAllMemories();
    assert.equal(first.length, 1);
    await sm.readAllMemories();
    assert.equal(spy.scans(), 1, "second read is served from cache — activation worked");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hot cache (#1902): an empty corpus is served from cache, not rescanned (kilo null-check)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-empty-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    // ensureDirectories activates the sentinel (version > 0); the corpus is empty.
    await sm.ensureDirectories();
    const first = await sm.readAllMemories();
    assert.equal(first.length, 0, "corpus is empty");
    const spy = installScanSpy(sm);
    await sm.readAllMemories();
    await sm.readAllMemories();
    // getCachedMemories returns [] (falsy) for an empty corpus; the read guard
    // must null-check, not truthiness-check, or every read rescans.
    assert.equal(spy.scans(), 0, "empty corpus is served from cache on repeat reads");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
test("hot cache (#2020): path-scoped access flush updates the cited duplicate ID file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-hot-access-path-"));
  try {
    resetStaticCaches();
    const sm = new StorageManager(dir);
    await sm.ensureDirectories();
    await sm.writeMemory("fact", "first duplicate");
    await sm.writeMemory("fact", "second duplicate");
    const initial = await sm.readAllMemories();
    const first = initial.find((memory) => memory.content === "first duplicate");
    const second = initial.find((memory) => memory.content === "second duplicate");
    assert.ok(first);
    assert.ok(second);

    const secondFile = await readFile(second.path, "utf8");
    await writeFile(second.path, secondFile.replace(/^id: .*$/m, `id: ${first.frontmatter.id}`));
    resetStaticCaches();
    const fresh = new StorageManager(dir);
    await fresh.ensureDirectories();
    await fresh.flushAccessTracking([
      {
        memoryId: first.frontmatter.id,
        memoryPath: first.path,
        newCount: 17,
        lastAccessed: "2026-07-19T00:00:00.000Z",
      },
    ]);

    const after = await fresh.readAllMemories();
    assert.equal(after.find((memory) => memory.path === first.path)?.frontmatter.accessCount, 17);
    assert.notEqual(after.find((memory) => memory.path === second.path)?.frontmatter.accessCount, 17);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
test("citation path lookup returns every duplicate when no preferred path matches", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-citation-duplicates-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    await storage.writeMemory("fact", "first duplicate");
    await storage.writeMemory("fact", "second duplicate");
    const initial = await storage.readAllMemories();
    const first = initial.find((memory) => memory.content === "first duplicate");
    const second = initial.find((memory) => memory.content === "second duplicate");
    assert.ok(first);
    assert.ok(second);

    const secondFile = await readFile(second.path, "utf8");
    const duplicatePath = path.join(dir, "facts", "duplicate", path.basename(first.path));
    await mkdir(path.dirname(duplicatePath), { recursive: true });
    await writeFile(
      duplicatePath,
      secondFile.replace(/^id: .*$/m, `id: ${first.frontmatter.id}`),
    );
    await rm(second.path);
    resetStaticCaches();
    const fresh = new StorageManager(dir);
    await fresh.ensureDirectories();

    const found = await fresh.findExistingMemoryPaths(
      [first.frontmatter.id],
      new Map([[first.frontmatter.id, ["/missing/preferred/path.md"]]]),
    );

    assert.deepEqual(found.get(first.frontmatter.id)?.sort(), [first.path, duplicatePath].sort());
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("citation path lookup resolves collection-prefixed QMD paths", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-citation-path-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "citation target");
    const [memory] = await storage.readAllMemories();
    assert.ok(memory);

    const found = await storage.findExistingMemoryPaths(
      [id],
      new Map([[id, [`collection/${path.relative(dir, memory.path)}`]]]),
    );

    assert.deepEqual(found.get(id), [memory.path]);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
test("memory snapshots ignore object key order", async () => {
  const { createMemorySnapshot } = await import("../memory-snapshot.js");
  type SnapshotInput = Parameters<typeof createMemorySnapshot>[0];
  const first = {
    content: "payload",
    frontmatter: { z: 1, nested: { y: 2, x: 3 } },
  } as unknown as SnapshotInput;
  const second = {
    frontmatter: { nested: { x: 3, y: 2 }, z: 1 },
    content: "payload",
  } as unknown as SnapshotInput;
  assert.equal(createMemorySnapshot(first), createMemorySnapshot(second));
});

test("tier move: caller-only mutation is not persisted by moveMemoryToPath", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-caller-mut-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();

    const { id } = await storage.writeMemory("fact", "original disk content");
    const memories = await storage.readAllMemories();
    const memory = memories.find((m) => m.frontmatter.id === id);
    assert.ok(memory, "memory must exist");

    memory.content = "caller mutated unpersisted content";

    const targetPath = storage.buildTierMemoryPath(memory, "cold");
    await storage.moveMemoryToPath(memory, targetPath);

    const onDisk = await readFile(targetPath, "utf8");
    assert.ok(onDisk.includes("original disk content"), "Moved file on disk must retain original content");
    assert.ok(!onDisk.includes("caller mutated unpersisted content"), "Moved file on disk must not carry caller's unpersisted content mutation");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tier move: stale on-disk mutation fails snapshot check during move", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-stale-disk-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();

    const { id } = await storage.writeMemory("fact", "unmodified content");
    const memories = await storage.readAllMemories();
    const memory = memories.find((m) => m.frontmatter.id === id);
    assert.ok(memory, "memory must exist");

    const diskContent = await readFile(memory.path, "utf8");
    await writeFile(memory.path, diskContent.replace("unmodified content", "external edit on disk"));

    const targetPath = storage.buildTierMemoryPath(memory, "cold");
    await assert.rejects(
      async () => {
        await storage.moveMemoryToPath(memory, targetPath);
      },
      (err: Error) => {
        return err.message.includes("changed before its tier move");
      }
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tier move: cold-to-hot move invalidates cold cache and cannot remain in readAllColdMemories", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-cold-to-hot-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();

    const { id } = await storage.writeMemory("fact", "demoted to cold then promoted");
    const memories = await storage.readAllMemories();
    const memory = memories.find((m) => m.frontmatter.id === id);
    assert.ok(memory, "memory must exist");

    const { targetPath: coldPath } = await storage.migrateMemoryToTier(memory, "cold");

    const coldMemories = await storage.readAllColdMemories();
    const coldMem = coldMemories.find((m) => m.frontmatter.id === id);
    assert.ok(coldMem, "memory must be present in cold tier read");

    const { changed } = await storage.migrateMemoryToTier(coldMem, "hot");
    assert.equal(changed, true, "migration from cold to hot must succeed");

    const coldMemoriesAfter = await storage.readAllColdMemories();
    const foundInCold = coldMemoriesAfter.some((m) => m.frontmatter.id === id);
    assert.equal(foundInCold, false, "promoted memory must not remain in readAllColdMemories cache");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive mutation version ignores hot and cold writes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-version-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const initial = storage.getArchiveMutationVersion();

    const { id } = await storage.writeMemory("fact", "archive version probe");
    assert.equal(storage.getArchiveMutationVersion(), initial);

    const coldInvalidator = storage as unknown as {
      invalidateColdMemoriesCache: () => void;
    };
    coldInvalidator.invalidateColdMemoriesCache();
    assert.equal(storage.getArchiveMutationVersion(), initial);

    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    assert.ok(await storage.archiveMemory(memory));
    assert.ok(storage.getArchiveMutationVersion() > initial);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
test("archive version advances when a tier move commits archive write before source delete fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-partial-move-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive move partial");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    const targetPath = path.join(dir, "archive", "partial", path.basename(memory.path));
    const initial = storage.getArchiveMutationVersion();
    const internals = storage as unknown as {
      deleteManagedStorageFile: (filePath: string) => Promise<boolean>;
    };
    const originalDelete = internals.deleteManagedStorageFile.bind(storage);
    internals.deleteManagedStorageFile = async (filePath) => {
      if (path.resolve(filePath) === path.resolve(memory.path)) {
        throw new Error("forced archive source delete failure");
      }
      return originalDelete(filePath);
    };
    await assert.rejects(storage.moveMemoryToPath(memory, targetPath), /forced archive source delete failure/);
    assert.ok(storage.getArchiveMutationVersion() > initial);
    assert.ok((await readFile(targetPath, "utf8")).includes("archive move partial"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive version advances when archive write commits before source delete fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-partial-archive-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive write partial");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    const initial = storage.getArchiveMutationVersion();
    const internals = storage as unknown as {
      deleteManagedStorageFile: (filePath: string) => Promise<boolean>;
    };
    const originalDelete = internals.deleteManagedStorageFile.bind(storage);
    internals.deleteManagedStorageFile = async (filePath) => {
      if (path.resolve(filePath) === path.resolve(memory.path)) {
        throw new Error("forced archive source delete failure");
      }
      return originalDelete(filePath);
    };
    const result = await storage.archiveMemory(memory, { at: new Date("2026-01-02T00:00:00.000Z") });
    assert.equal(result, null);
    assert.ok(storage.getArchiveMutationVersion() > initial);
    assert.ok((await readFile(path.join(dir, "archive", "2026-01-02", path.basename(memory.path)), "utf8")).includes("archive write partial"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive version advances when invalidateMemory deletes an archive path", async () => {

  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-invalidate-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive invalidation");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    const archivedPath = await storage.archiveMemory(memory, { at: new Date("2026-01-03T00:00:00.000Z") });
    assert.ok(archivedPath);
    const archived = (await storage.readArchivedMemories()).find((candidate) => candidate.frontmatter.id === id);
    assert.ok(archived);
    const internals = storage as unknown as {
      readAllMemories: () => Promise<unknown[]>;
    };
    internals.readAllMemories = async () => [archived];
    const initial = storage.getArchiveMutationVersion();
    assert.equal(await storage.invalidateMemory(id), true);
    assert.ok(storage.getArchiveMutationVersion() > initial);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
test("invalidateMemory returns false without side effects when the target is already absent", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-invalidate-absent-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "already absent");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    const initialStatus = storage.getMemoryStatusVersion();
    await rm(memory.path);
    assert.equal(await storage.invalidateMemory(id), false);
    assert.equal(storage.getMemoryStatusVersion(), initialStatus);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive generation advances once per archive file mutation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-version-delta-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive generation deltas");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    const initial = storage.getArchiveMutationVersion();

    const firstArchivePath = path.join(dir, "archive", "2026-01-06", path.basename(memory.path));
    assert.equal(await storage.moveMemoryToPath(memory, firstArchivePath), true);
    const afterHotToArchive = storage.getArchiveMutationVersion();
    assert.equal(afterHotToArchive - initial, 1);

    const archived = (await storage.readArchivedMemories()).find((candidate) => candidate.frontmatter.id === id);
    assert.ok(archived);
    const secondArchivePath = path.join(dir, "archive", "2026-01-07", path.basename(archived.path));
    assert.equal(await storage.moveMemoryToPath(archived, secondArchivePath), true);
    const afterArchiveToArchive = storage.getArchiveMutationVersion();
    assert.equal(afterArchiveToArchive - afterHotToArchive, 2);

    const movedArchive = (await storage.readArchivedMemories()).find((candidate) => candidate.frontmatter.id === id);
    assert.ok(movedArchive);
    assert.equal(await storage.moveMemoryToPath(movedArchive, storage.buildTierMemoryPath(movedArchive, "hot")), true);
    assert.equal(storage.getArchiveMutationVersion() - afterArchiveToArchive, 1);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("maintenance deletion keeps a non-matching archive memory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-maintenance-guard-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive maintenance guard");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    assert.ok(await storage.archiveMemory(memory, { at: new Date("2026-01-05T00:00:00.000Z") }));
    const archived = (await storage.readArchivedMemories()).find((candidate) => candidate.frontmatter.id === id);
    assert.ok(archived);
    const initial = storage.getArchiveMutationVersion();
    assert.equal(await storage.deleteMemoryForMaintenance(archived, () => false), null);
    assert.equal(storage.getArchiveMutationVersion(), initial);
    assert.ok((await readFile(archived.path, "utf8")).includes("archive maintenance guard"));
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive version advances when maintenance deletes an archive path", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-archive-maintenance-delete-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id } = await storage.writeMemory("fact", "archive maintenance delete");
    const memory = await storage.getMemoryById(id);
    assert.ok(memory);
    assert.ok(await storage.archiveMemory(memory, { at: new Date("2026-01-04T00:00:00.000Z") }));
    const archived = (await storage.readArchivedMemories()).find((candidate) => candidate.frontmatter.id === id);
    assert.ok(archived);
    const initial = storage.getArchiveMutationVersion();
    const removed = await storage.deleteMemoryForMaintenance(archived);
    assert.ok(removed);
    assert.equal(removed.frontmatter.id, id);
    assert.ok(storage.getArchiveMutationVersion() > initial);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive mutation version advances once for an offline archive write", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-archive-write-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const archivePath = path.join(dir, "archive", "2026-01-08", "offline-write.md");
    const content = [
      "---",
      "id: offline-archive-write",
      "category: fact",
      "---",
      "offline archive write",
    ].join("\n");
    const initial = storage.getArchiveMutationVersion();

    await storage.writeOfflineSyncFile(archivePath, Buffer.from(content));

    assert.equal(storage.getArchiveMutationVersion() - initial, 1);

    const hotPath = path.join(dir, "facts", "offline-hot-write.md");
    const beforeHot = storage.getArchiveMutationVersion();
    await storage.writeOfflineSyncFile(
      hotPath,
      Buffer.from(["---", "id: offline-hot-write", "category: fact", "---", "offline hot write"].join("\n")),
    );
    assert.equal(storage.getArchiveMutationVersion() - beforeHot, 0);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive mutation version advances once for an offline chunked archive write", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-archive-chunks-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const archivePath = path.join(dir, "archive", "2026-01-09", "offline-chunks.md");
    const content = Buffer.from(
      ["---", "id: offline-archive-chunks", "category: fact", "---", "offline chunked archive write"].join("\n"),
    );
    const initial = storage.getArchiveMutationVersion();

    await storage.writeOfflineSyncFileChunks(
      archivePath,
      (async function* () {
        yield content.subarray(0, 17);
        yield content.subarray(17);
      })(),
    );

    assert.equal(storage.getArchiveMutationVersion() - initial, 1);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("archive mutation version advances once for an offline archive delete", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-archive-delete-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const archivePath = path.join(dir, "archive", "2026-01-10", "offline-delete.md");
    const content = [
      "---",
      "id: offline-archive-delete",
      "category: fact",
      "---",
      "offline archive delete",
    ].join("\n");
    await storage.writeOfflineSyncFile(archivePath, Buffer.from(content));
    const initial = storage.getArchiveMutationVersion();

    await storage.deleteOfflineSyncFile(archivePath);

    assert.equal(storage.getArchiveMutationVersion() - initial, 1);
    const statusBeforeRetry = storage.getMemoryStatusVersion();
    await storage.deleteOfflineSyncFile(archivePath);
    assert.equal(storage.getArchiveMutationVersion() - initial, 1);
    assert.ok(storage.getMemoryStatusVersion() > statusBeforeRetry);
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline sync creates and deletes move corpus membership; content writes do not", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-membership-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const hotPath = path.join(dir, "facts", "offline-membership.md");
    const frontmatter = ["---", "id: offline-membership", "category: fact", "---"];

    const initial = getCorpusMembershipVersion(dir);
    await storage.writeOfflineSyncFile(
      hotPath, Buffer.from([...frontmatter, "offline membership create"].join("\n")));
    assert.equal(getCorpusMembershipVersion(dir), initial + 1, "a synced-in file is a membership change");

    const afterCreate = getCorpusMembershipVersion(dir);
    await storage.writeOfflineSyncFile(
      hotPath, Buffer.from([...frontmatter, "offline membership content edit"].join("\n")));
    assert.equal(getCorpusMembershipVersion(dir), afterCreate, "an offline sync content write is not a membership change");
    const chunked = Buffer.from([...frontmatter, "offline membership chunked edit"].join("\n"));
    await storage.writeOfflineSyncFileChunks(hotPath, (async function* () {
      yield chunked.subarray(0, 21);
      yield chunked.subarray(21);
    })());
    assert.equal(getCorpusMembershipVersion(dir), afterCreate, "a chunked overwrite is not a membership change");

    await storage.deleteOfflineSyncFile(hotPath);
    assert.equal(getCorpusMembershipVersion(dir), afterCreate + 1, "an offline sync delete is a membership change");

    const afterDelete = getCorpusMembershipVersion(dir);
    await storage.deleteOfflineSyncFile(hotPath);
    assert.equal(getCorpusMembershipVersion(dir), afterDelete, "deleting an absent path is not a membership change");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline sync overwrites that change the frontmatter id move corpus membership", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-membership-rekey-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const hotPath = path.join(dir, "facts", "offline-membership-rekey.md");
    const body = (id: string, content: string) =>
      Buffer.from(["---", `id: ${id}`, "category: fact", "---", content].join("\n"));

    await storage.writeOfflineSyncFile(hotPath, body("offline-rekey-a", "create"));
    const afterCreate = getCorpusMembershipVersion(dir);
    await storage.writeOfflineSyncFile(hotPath, body("offline-rekey-a", "same id edit"));
    assert.equal(getCorpusMembershipVersion(dir), afterCreate, "a same-id overwrite is not a membership change");

    await storage.writeOfflineSyncFile(hotPath, body("offline-rekey-b", "buffered re-key"));
    assert.equal(getCorpusMembershipVersion(dir), afterCreate + 1, "a buffered re-key overwrite is a membership change");

    const afterBufferedRekey = getCorpusMembershipVersion(dir);
    await storage.writeOfflineSyncFile(hotPath, body("offline-rekey-b", "same id after re-key"));
    assert.equal(getCorpusMembershipVersion(dir), afterBufferedRekey, "a same-id edit after a re-key stays neutral");

    const chunkedRekey = body("offline-rekey-c", "chunked re-key");
    await storage.writeOfflineSyncFileChunks(hotPath, (async function* () {
      yield chunkedRekey.subarray(0, 21);
      yield chunkedRekey.subarray(21);
    })());
    assert.equal(getCorpusMembershipVersion(dir), afterBufferedRekey + 1, "a chunked re-key overwrite is a membership change");

    const afterChunkedRekey = getCorpusMembershipVersion(dir);
    const chunkedSameId = body("offline-rekey-c", "chunked same id edit");
    await storage.writeOfflineSyncFileChunks(hotPath, (async function* () {
      yield chunkedSameId;
    })());
    assert.equal(getCorpusMembershipVersion(dir), afterChunkedRekey, "a chunked same-id overwrite is not a membership change");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a chunked overwrite that turns an unparseable corpus file into a memory is a membership change", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-unparsed-to-memory-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const hotPath = path.join(dir, "facts", "offline-unparsed.md");
    await mkdir(path.dirname(hotPath), { recursive: true });
    await writeFile(hotPath, "not a memory (no frontmatter)");
    const before = getCorpusMembershipVersion(dir);

    // Over 1 MiB forces the staged (unparsed) chunk path; CRLF frontmatter defeats
    // the staged "\n---\n" delimiter scan, so the staged parse yields no `after` record.
    const frontmatter = ["---", "id: offline-unparsed", "category: fact", "---", ""].join("\r\n");
    const body = Buffer.concat([Buffer.from(`${frontmatter}\r\n`), Buffer.alloc(1_100_000, "x")]);
    await storage.writeOfflineSyncFileChunks(hotPath, (async function* () {
      for (let i = 0; i < body.length; i += 64 * 1024) yield body.subarray(i, i + 64 * 1024);
    })());
    assert.ok(await storage.readMemoryByPath(hotPath), "the durable file parses as a memory");
    assert.equal(getCorpusMembershipVersion(dir), before + 1, "the path became a parseable memory");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

type TombstoneFrontmatterWriteSeam = {
  writeTombstoneBlockedFrontmatter: (
    this: StorageManager,
    before: MemoryFile,
    fileContent: string,
    frontmatter: MemoryFrontmatter,
    beforeIndexUpdate?: () => Promise<void>,
    onLockedCurrent?: (current: MemoryFile | null) => void
  ) => Promise<string | undefined>;
};

test("writeMemoryFrontmatter bumps membership when the file vanishes before the locked write", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-frontmatter-vanished-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const written = await storage.writeMemory("fact", "vanishing fact", { source: "test" });
    const memory = await storage.getMemoryById(written.id);
    assert.ok(memory);
    const before = getCorpusMembershipVersion(dir);

    // SAFETY: the instance exposes the protected tombstone-blocked frontmatter write
    // that writeMemoryFrontmatter calls; the wrapper keeps the same signature and is
    // restored in the finally block.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const internals = storage as unknown as TombstoneFrontmatterWriteSeam;
    const original = internals.writeTombstoneBlockedFrontmatter;
    internals.writeTombstoneBlockedFrontmatter = async function (this: StorageManager, ...args) {
      await rm(memory.path); // another invalidation deletes the path after the existence read
      return await original.apply(this, args);
    };
    try {
      await storage.writeMemoryFrontmatter(memory, { entityRef: "person:vanished" });
    } finally {
      internals.writeTombstoneBlockedFrontmatter = original;
    }
    assert.equal(getCorpusMembershipVersion(dir), before + 1, "recreating the vanished path is a membership change");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("corpus membership keeps failed sentinel appends visible while the sentinel stays stat-able", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-membership-readonly-"));
  try {
    resetStaticCaches();
    const sentinel = path.join(dir, "state", ".corpus-membership-version.log");
    await mkdir(path.dirname(sentinel), { recursive: true });
    await writeFile(sentinel, "x");
    const before = getCorpusMembershipVersion(dir);
    assert.equal(before, 1);

    // chmod is a no-op for root and on Windows: only assert the failed-append
    // path where the filesystem actually enforces the read-only mode.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    await chmod(sentinel, 0o444);
    t.after(async () => {
      await chmod(sentinel, 0o644).catch(() => {});
    });

    bumpCorpusMembershipVersion(dir);
    assert.equal(
      getCorpusMembershipVersion(dir),
      before + 1,
      "a failed append still moves the observed membership version",
    );
    assert.equal(
      getCorpusMembershipVersionKey(dir),
      `local:${process.pid}:${before + 1}`,
      "a process-local epoch is tagged so it cannot collide with a durable disk version",
    );

    await chmod(sentinel, 0o644);
    bumpCorpusMembershipVersion(dir);
    assert.equal(
      getCorpusMembershipVersion(dir),
      before + 2,
      "the failed append stays counted after a later append succeeds",
    );
    assert.equal(
      getCorpusMembershipVersionKey(dir),
      `local:${process.pid}:${before + 2}`,
      "the local epoch stays distinct from durable versions once appends recover",
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("corpus membership falls back to the last observed size when stat fails", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-membership-statfail-"));
  try {
    resetStaticCaches();
    const stateDir = path.join(dir, "state");
    const sentinel = path.join(stateDir, ".corpus-membership-version.log");
    await mkdir(stateDir, { recursive: true });
    await writeFile(sentinel, "xxx");
    assert.equal(getCorpusMembershipVersion(dir), 3, "a reader observes the sentinel size");

    if (process.platform === "win32" || process.getuid?.() === 0) return;
    await chmod(stateDir, 0o000);
    try {
      assert.equal(getCorpusMembershipVersion(dir), 3, "a stat error falls back to the last observed size");
    } finally {
      await chmod(stateDir, 0o755);
    }
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("offline sync membership ignores non-corpus paths and unparseable overwrites", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-offline-membership-paths-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const initial = getCorpusMembershipVersion(dir);

    const statePath = path.join(dir, "state", "sync-state.json");
    await storage.writeOfflineSyncFile(statePath, Buffer.from('{"a":1}'));
    await storage.writeOfflineSyncFile(statePath, Buffer.from('{"a":2}'));
    assert.equal(getCorpusMembershipVersion(dir), initial, "non-corpus state files do not move membership");

    const junkPath = path.join(dir, "facts", "junk-sync.md");
    await mkdir(path.dirname(junkPath), { recursive: true });
    await writeFile(junkPath, "not a memory (no frontmatter)");
    await storage.writeOfflineSyncFile(junkPath, Buffer.from("still not a memory"));
    assert.equal(getCorpusMembershipVersion(dir), initial, "an existing unparseable file is not a new corpus file");

    const nowMemory = ["---", "id: junk-now-memory", "category: fact", "---", "now a memory"].join("\n");
    await storage.writeOfflineSyncFile(junkPath, Buffer.from(nowMemory));
    assert.equal(
      getCorpusMembershipVersion(dir),
      initial + 1,
      "a parsed memory appearing at the existing path is a membership change",
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a new chunk bumps corpus membership; re-writing the same chunk does not", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-chunk-membership-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const initial = getCorpusMembershipVersion(dir);
    await storage.writeChunk("chunk-parent", 0, 1, "fact", "first chunk body", { source: "test" });
    assert.equal(getCorpusMembershipVersion(dir), initial + 1, "a new chunk file is a membership change");
    await storage.writeChunk("chunk-parent", 0, 1, "fact", "same chunk rewritten", { source: "test" });
    assert.equal(getCorpusMembershipVersion(dir), initial + 1, "overwriting the same chunk is not a membership change");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeMemoryFrontmatter bumps membership when it recreates a deleted file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-frontmatter-restore-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const written = await storage.writeMemory("fact", "restorable fact", { source: "test" });
    const memory = await storage.getMemoryById(written.id);
    assert.ok(memory);
    const afterCreate = getCorpusMembershipVersion(dir);
    await storage.writeMemoryFrontmatter(memory, { confidence: 0.85 });
    assert.equal(getCorpusMembershipVersion(dir), afterCreate, "an ordinary same-id frontmatter edit stays neutral");

    await rm(memory.path);
    assert.equal(await storage.writeMemoryFrontmatter(memory, { confidence: 0.9 }), true);
    assert.equal(getCorpusMembershipVersion(dir), afterCreate + 1, "restoring a deleted file is a membership change");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeMemoryFrontmatter bumps membership when a stale caller writes back a re-keyed id", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-frontmatter-stale-id-"));
  try {
    resetStaticCaches();
    const caller = new StorageManager(dir);
    const rekeyer = new StorageManager(dir);
    await caller.ensureDirectories();
    const written = await caller.writeMemory("fact", "stale copy fact", { source: "test" });
    const staleCopy = await caller.getMemoryById(written.id);
    assert.ok(staleCopy);

    // A second writer re-keys the path to a new frontmatter id before the stale caller writes.
    const onDisk = await rekeyer.getMemoryById(written.id);
    assert.ok(onDisk);
    assert.equal(await rekeyer.writeMemoryFrontmatter(onDisk, { id: "stale-rekeyed-id" }), true);
    const afterRekey = getCorpusMembershipVersion(dir);

    // The stale caller's copy still carries the old id, so it writes that id back onto the path.
    assert.equal(await caller.writeMemoryFrontmatter(staleCopy, { confidence: 0.5 }), true);
    assert.equal(
      getCorpusMembershipVersion(dir),
      afterRekey + 1,
      "writing back a stale id over a re-keyed path is a membership change"
    );

    // Now the on-disk id matches the caller's copy again: a same-id edit stays neutral.
    const afterRestore = getCorpusMembershipVersion(dir);
    assert.equal(await caller.writeMemoryFrontmatter(staleCopy, { confidence: 0.6 }), true);
    assert.equal(getCorpusMembershipVersion(dir), afterRestore, "a same-id edit after the restore stays neutral");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

test("overwriting an existing chunk with a changed id bumps membership; same id stays neutral", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-chunk-rekey-membership-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const initial = getCorpusMembershipVersion(dir);
    const chunkId = await storage.writeChunk("chunk-overwrite-parent", 0, 1, "fact", "first chunk body", {
      source: "test",
    });
    assert.equal(getCorpusMembershipVersion(dir), initial + 1, "a new chunk file is a membership change");
    const chunk = await storage.getMemoryById(chunkId);
    assert.ok(chunk);
    await storage.writeMemoryFrontmatter(chunk, { id: "chunk-rekeyed-id" });
    const rekeyed = await storage.getMemoryById("chunk-rekeyed-id");
    assert.ok(rekeyed);
    assert.equal(rekeyed.frontmatter.id, "chunk-rekeyed-id");

    // Seed a QMD result-cache entry; an existing-file overwrite is a mutation scope and must evict it.
    setCachedQmdSearch("chunk-overwrite-probe", [{ path: "stale.md" }]);
    const beforeOverwrite = getCorpusMembershipVersion(dir);
    await storage.writeChunk("chunk-overwrite-parent", 0, 1, "fact", "second chunk body", { source: "test" });
    assert.equal(
      getCorpusMembershipVersion(dir),
      beforeOverwrite + 1,
      "an overwrite that changes the existing chunk's frontmatter id bumps membership"
    );
    assert.equal(
      getCachedQmdSearch("chunk-overwrite-probe"),
      null,
      "overwriting an existing chunk evicts QMD result caches"
    );
    const restored = await storage.getMemoryById(chunkId);
    assert.ok(restored);
    assert.equal(restored.frontmatter.id, chunkId, "the overwrite restores the deterministic chunk id");

    const afterOverwrite = getCorpusMembershipVersion(dir);
    await storage.writeChunk("chunk-overwrite-parent", 0, 1, "fact", "third chunk body", { source: "test" });
    assert.equal(
      getCorpusMembershipVersion(dir),
      afterOverwrite,
      "a same-id overwrite after the restore stays neutral"
    );
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});

type DurableRevisionSeam = {
  beginDurableMemoryRevision: (
    pathname: string,
    expectedContent?: string | Buffer | null
  ) => Promise<
    | {
        pendingRevision: string;
        writeLanded: () => Promise<void>;
        commit: () => Promise<void>;
        abort: () => Promise<void>;
      }
    | undefined
  >;
};

test("writeMemoryFrontmatter bumps membership before receipt publication can fail", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-frontmatter-receipt-failure-"));
  try {
    resetStaticCaches();
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const written = await storage.writeMemory("fact", "receipt failure fact", { source: "test" });
    const memory = await storage.getMemoryById(written.id);
    assert.ok(memory);
    // SAFETY: the instance exposes the protected revision hook the tombstone-blocked mutation
    // calls; the replacement returns a transaction whose commit fails so the durable write lands
    // while receipt publication throws.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions
    const seams = storage as unknown as DurableRevisionSeam;
    seams.beginDurableMemoryRevision = async () => ({
      pendingRevision: "pending-test-revision",
      writeLanded: async () => {},
      commit: async () => {
        throw new Error("simulated receipt publication failure");
      },
      abort: async () => {},
    });

    const before = getCorpusMembershipVersion(dir);
    await assert.rejects(
      storage.writeMemoryFrontmatter(memory, { id: "receipt-failure-rekeyed-id" }),
      /simulated receipt publication failure/
    );
    assert.equal(
      getCorpusMembershipVersion(dir),
      before + 1,
      "the landed re-key bumps membership even when receipt publication fails"
    );
    const onDisk = await readFile(memory.path, "utf8");
    assert.match(onDisk, /id: receipt-failure-rekeyed-id/, "the re-keyed file landed on disk");
  } finally {
    resetStaticCaches();
    await rm(dir, { recursive: true, force: true });
  }
});
