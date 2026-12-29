/**
 * A full read that a write overtakes is kept for reuse, but never served as
 * current. Without it, a store that changes faster than it can be read starts
 * every read from nothing.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { purgeMemories } from "./maintenance/purge.js";
import { clearMemoryCache, forgetAllForDir, getCachedMemories, getHotCacheEntry, setCachedMemories } from "./memory-cache.js";
import { bumpMemoryCorpusVersionForDir } from "./memory-corpus-version.js";
import { NoopSearchBackend } from "./search/noop-backend.js";
import { type HotCacheHost, publishCorpusAfterScan } from "./storage/hot-cache-validation.js";
import { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";

async function withStore(run: (storage: StorageManager) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-hot-overtaken-"));
  clearMemoryCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    for (const name of ["alpha", "bravo", "charlie"]) {
      await storage.writeMemory("fact", `${name} overtaken fact`, { source: "test" });
    }
    clearMemoryCache();
    await run(storage);
  } finally {
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

/** Runs one full read and changes the store after its files were listed, before it finishes. */
async function readWhile(storage: StorageManager, change: () => Promise<void>): Promise<MemoryFile[]> {
  const listPaths = storage.collectActiveMemoryPaths.bind(storage);
  let pending: (() => Promise<void>) | undefined = change;
  storage.collectActiveMemoryPaths = async (options) => {
    const paths = await listPaths(options);
    const once = pending;
    pending = undefined;
    await once?.();
    return paths;
  };
  try {
    return await storage.readAllMemories();
  } finally {
    storage.collectActiveMemoryPaths = listPaths;
  }
}

function byName(memories: readonly MemoryFile[], name: string): MemoryFile {
  const hit = memories.find((memory) => memory.content.includes(name));
  assert.ok(hit, `no memory containing ${name}`);
  return hit;
}

const names = (memories: readonly MemoryFile[]) => memories.map((memory) => memory.content.split(" ")[0]).sort();

test("the read after an overtaken one reuses every unchanged file", async () => {
  await withStore(async (storage) => {
    const first = await readWhile(storage, async () => bumpMemoryCorpusVersionForDir(storage.dir));
    const second = await storage.readAllMemories();
    assert.deepEqual(names(second), ["alpha", "bravo", "charlie"]);
    for (const name of ["alpha", "bravo", "charlie"]) {
      assert.strictEqual(byName(second, name), byName(first, name), `${name} was parsed again`);
    }
  });
});

test("a memory another process adds or edits during the read is seen by the next one", async () => {
  await withStore(async (storage) => {
    const seed = byName(await storage.readAllMemories(), "alpha").path;
    clearMemoryCache();
    const first = await readWhile(storage, async () => {
      const raw = await readFile(seed, "utf8");
      const added = path.join(path.dirname(seed), "peer-added.md");
      await writeFile(added, raw.replace(/^id: .*$/m, "id: peer-added").replace("alpha overtaken", "delta overtaken"));
      bumpMemoryCorpusVersionForDir(storage.dir);
    });
    assert.deepEqual(names(first), ["alpha", "bravo", "charlie"]);
    await writeFile(seed, (await readFile(seed, "utf8")).replace("alpha overtaken", "omega longer overtaken"));

    const second = await storage.readAllMemories();
    assert.deepEqual(names(second), ["bravo", "charlie", "delta", "omega"]);
    assert.strictEqual(byName(second, "bravo"), byName(first, "bravo"));
  });
});

test("a memory deleted during the read does not come back", async () => {
  await withStore(async (storage) => {
    const target = byName(await storage.readAllMemories(), "bravo").path;
    clearMemoryCache();
    await readWhile(storage, async () => {
      await unlink(target);
      bumpMemoryCorpusVersionForDir(storage.dir);
    });
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "charlie"]);
    await storage.writeMemory("fact", "echo overtaken fact", { source: "test" });
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "charlie", "echo"]);
  });
});

test("an overtaken read is never served as current, and does not replace a usable entry", async () => {
  await withStore(async (storage) => {
    const memories = await storage.readAllMemories();
    const keyId = storage.hotCacheKeyId();
    const stats = new Map(getHotCacheEntry(storage.dir, keyId)?.stats);
    const host: HotCacheHost = storage;
    const version = storage.getMemoryCorpusVersion();

    clearMemoryCache();
    await publishCorpusAfterScan(host, memories, version - 1, keyId, stats);
    assert.equal(getCachedMemories(storage.dir, version, keyId), null);
    assert.equal(getCachedMemories(storage.dir, version - 1, keyId), null);
    assert.equal(getHotCacheEntry(storage.dir, keyId)?.memories.size, 3);

    setCachedMemories(storage.dir, memories.slice(0, 2), version, keyId, 0, stats);
    await publishCorpusAfterScan(host, memories, version - 1, keyId, stats);
    assert.equal(getCachedMemories(storage.dir, version, keyId)?.length, 2, "the current entry stays");
  });
});

test("after this process updates a memory, the next read parses only that one again", async () => {
  await withStore(async (storage) => {
    const first = await storage.readAllMemories();
    const alpha = byName(first, "alpha");
    assert.equal(await storage.updateMemoryFrontmatter(alpha.frontmatter.id, { confidence: 0.42 }), true);

    const second = await storage.readAllMemories();
    assert.equal(byName(second, "alpha").frontmatter.confidence, 0.42);
    assert.strictEqual(byName(second, "bravo"), byName(first, "bravo"), "bravo was parsed again");
    assert.strictEqual(byName(second, "charlie"), byName(first, "charlie"), "charlie was parsed again");

    assert.equal(await storage.updateMemory(alpha.frontmatter.id, "omega replaced fact"), true);
    const third = await storage.readAllMemories();
    assert.deepEqual(names(third), ["bravo", "charlie", "omega"]);
    assert.strictEqual(byName(third, "bravo"), byName(first, "bravo"), "bravo was parsed again");
  });
});

test("a memory that changed status or was removed is not served from the kept read", async () => {
  await withStore(async (storage) => {
    const first = await storage.readAllMemories();
    const alpha = byName(first, "alpha").frontmatter.id;
    assert.equal(await storage.updateMemoryFrontmatter(alpha, { status: "superseded" }), true);
    const second = await storage.readAllMemories();
    assert.equal(byName(second, "alpha").frontmatter.status, "superseded");
    assert.strictEqual(byName(second, "charlie"), byName(first, "charlie"), "charlie was parsed again");

    assert.ok(await storage.deleteMemoryForMaintenance(byName(await storage.readAllMemories(), "bravo")));
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "charlie"]);
  });
});

test("a late, older read does not become current in place of the one that was checked", async () => {
  await withStore(async (storage) => {
    const fresh = await storage.readAllMemories();
    const keyId = storage.hotCacheKeyId();
    const entry = getHotCacheEntry(storage.dir, keyId);
    assert.ok(entry);
    const alpha = byName(fresh, "alpha");
    // The older read saw alpha before its last edit.
    const older = fresh.map((memory) => (memory === alpha ? { ...memory, content: "stale overtaken fact" } : memory));
    const olderStats = new Map(entry.stats).set(alpha.path, { mtimeMs: 1, size: 1 });
    const version = storage.getMemoryCorpusVersion();
    bumpMemoryCorpusVersionForDir(storage.dir);

    // It finishes while the newer entry is being checked against disk.
    const served = await readWhile(storage, () => publishCorpusAfterScan(storage, older, version - 1, keyId, olderStats));
    assert.deepEqual(names(served), ["alpha", "bravo", "charlie"]);
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "bravo", "charlie"]);
  });
});

test("a status change is seen even if size and modification time stay the same", async () => {
  await withStore(async (storage) => {
    const alpha = byName(await storage.readAllMemories(), "alpha");
    assert.equal(await storage.updateMemoryFrontmatter(alpha.frontmatter.id, { status: "rejected" }), true);
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(alpha.path, pinned, pinned);
    bumpMemoryCorpusVersionForDir(storage.dir);
    assert.equal(byName(await storage.readAllMemories(), "alpha").frontmatter.status, "rejected");

    const before = await stat(alpha.path);
    assert.equal(await storage.updateMemoryFrontmatter(alpha.frontmatter.id, { status: "archived" }), true);
    await utimes(alpha.path, pinned, pinned);
    const after = await stat(alpha.path);
    assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], "the test needs identical stamps");
    assert.equal(byName(await storage.readAllMemories(), "alpha").frontmatter.status, "archived");
  });
});

test("with scoped invalidation off, nothing is kept for reuse", async () => {
  await withStore(async (storage) => {
    StorageManager.setScopedCacheInvalidationDefault(storage.dir, false);
    try {
      const keyId = storage.hotCacheKeyId();
      const alpha = byName(await storage.readAllMemories(), "alpha").frontmatter.id;
      await storage.updateMemoryFrontmatter(alpha, { status: "superseded" });
      assert.equal(getHotCacheEntry(storage.dir, keyId), null, "kept after a status change");
      await readWhile(storage, async () => bumpMemoryCorpusVersionForDir(storage.dir));
      assert.equal(getHotCacheEntry(storage.dir, keyId), null, "kept after an overtaken read");
    } finally {
      StorageManager.setScopedCacheInvalidationDefault(storage.dir, true);
    }
  });
});

test("turning scoped invalidation back on during a read does not keep that read", async () => {
  await withStore(async (storage) => {
    StorageManager.setScopedCacheInvalidationDefault(storage.dir, false);
    await readWhile(storage, async () => {
      bumpMemoryCorpusVersionForDir(storage.dir);
      StorageManager.setScopedCacheInvalidationDefault(storage.dir, true);
    });
    assert.equal(getHotCacheEntry(storage.dir, storage.hotCacheKeyId()), null);
  });
});

test("a change that does not name its file is seen even with the old size and modification time", async () => {
  await withStore(async (storage) => {
    const alpha = byName(await storage.readAllMemories(), "alpha").path;
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(alpha, pinned, pinned);
    bumpMemoryCorpusVersionForDir(storage.dir);
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "bravo", "charlie"]);

    // What offline sync does: replace a file, restore its time, then invalidate without a path.
    const raw = await readFile(alpha, "utf8");
    await writeFile(alpha, raw.replace("alpha overtaken", "omega overtaken"));
    await utimes(alpha, pinned, pinned);
    storage.invalidateAllMemoriesCacheForDir();
    assert.deepEqual(names(await storage.readAllMemories()), ["bravo", "charlie", "omega"]);
  });
});
test("a change that does not name its file, made while a full read is running, is seen by the next read", async () => {
  await withStore(async (storage) => {
    const alpha = byName(await storage.readAllMemories(), "alpha").path;
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await utimes(alpha, pinned, pinned);
    bumpMemoryCorpusVersionForDir(storage.dir);
    assert.deepEqual(names(await storage.readAllMemories()), ["alpha", "bravo", "charlie"]);

    // Another process adds a memory, so the next read is a full scan that reuses the files it holds.
    const raw = await readFile(alpha, "utf8");
    const added = path.join(path.dirname(alpha), "peer-added.md");
    await writeFile(added, raw.replace(/^id: .*$/m, "id: peer-added").replace("alpha overtaken", "delta overtaken"));
    bumpMemoryCorpusVersionForDir(storage.dir);

    // The first listing is the stamp check, which the added file fails. The second is the full scan.
    const listPaths = storage.collectActiveMemoryPaths.bind(storage);
    let listings = 0;
    storage.collectActiveMemoryPaths = async (options) => {
      const paths = await listPaths(options);
      listings += 1;
      if (listings === 2) {
        await writeFile(alpha, raw.replace("alpha overtaken", "omega overtaken"));
        await utimes(alpha, pinned, pinned);
        storage.invalidateAllMemoriesCacheForDir();
      }
      return paths;
    };
    try {
      await storage.readAllMemories();
    } finally {
      storage.collectActiveMemoryPaths = listPaths;
    }
    assert.equal(listings, 2, "the change ran during the full scan");
    assert.deepEqual(names(await storage.readAllMemories()), ["bravo", "charlie", "delta", "omega"]);
  });
});
test("a read that was running when the memories were released does not bring them back", async () => {
  await withStore(async (storage) => {
    await readWhile(storage, async () => {
      forgetAllForDir(storage.dir);
      bumpMemoryCorpusVersionForDir(storage.dir);
    });
    assert.equal(getHotCacheEntry(storage.dir, storage.hotCacheKeyId()), null);
    await storage.readAllMemories();
    assert.equal(getHotCacheEntry(storage.dir, storage.hotCacheKeyId())?.memories.size, 3, "later reads are kept again");
  });
});
test("a changed key and a purge release the memories instead of keeping them", async () => {
  await withStore(async (storage) => {
    await storage.readAllMemories();
    assert.ok(getHotCacheEntry(storage.dir, storage.hotCacheKeyId()));
    const plainKeyId = storage.hotCacheKeyId();
    storage.setSecureStoreKey(Buffer.alloc(32, 7), false);
    assert.equal(getHotCacheEntry(storage.dir, plainKeyId), null, "kept after a key change");
    storage.setSecureStoreKey(null);

    await storage.readAllMemories();
    assert.ok(getHotCacheEntry(storage.dir, storage.hotCacheKeyId()));
    const later = new Date(Date.now() + 86_400_000);
    // Looks right after the purge cleared the caches: a later step reads the store again.
    const keptAtIndexUpdate: boolean[] = [];
    class WatchingBackend extends NoopSearchBackend {
      override async updateCollection(): Promise<void> {
        keptAtIndexUpdate.push(getHotCacheEntry(storage.dir, plainKeyId) !== null);
      }
    }
    const result = await purgeMemories({
      storage,
      olderThanMs: 1,
      tier: "all",
      dryRun: false,
      now: () => later,
      qmd: new WatchingBackend(),
    });
    assert.equal(result.errorCount, 0);
    assert.equal(result.purgedCount, 3);
    assert.deepEqual(keptAtIndexUpdate, [false], "kept after a purge");
  });
});

test("an overtaken read replaces an entry past its time limit", async (t) => {
  await withStore(async (storage) => {
    const memories = await storage.readAllMemories();
    const keyId = storage.hotCacheKeyId();
    const stats = new Map(getHotCacheEntry(storage.dir, keyId)?.stats);
    const version = storage.getMemoryCorpusVersion();
    const now = Date.now();
    clearMemoryCache();
    setCachedMemories(storage.dir, memories.slice(0, 1), version, keyId, 1_000, stats);
    t.mock.timers.enable({ apis: ["Date"], now: now + 60_000 });
    await publishCorpusAfterScan(storage, memories, version - 1, keyId, stats);
    assert.equal(getHotCacheEntry(storage.dir, keyId)?.memories.size, 3);
  });
});
