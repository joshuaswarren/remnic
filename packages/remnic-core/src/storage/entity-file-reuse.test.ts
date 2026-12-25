/**
 * When one entity changes, the next read of all entities reads that file only.
 * A parsed entity that is reused is the same object, so object identity shows
 * which files were read again.
 */
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import { clearMemoryCache, forgetAllForDir } from "../memory-cache.js";
import { StorageManager } from "../storage.js";
import type { EntityFile } from "../types.js";
import { beginEntityFiles, keepEntityFiles, reusableEntityFiles } from "./entity-file-reuse.js";

const NAMES = ["Alice", "Bruno", "Carla", "Dario"];
/** Sets the clock the reader compares change times with. An hour ahead, no file counts as just changed. */
function setClock(now: number): void {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now });
}

async function withStore(run: (storage: StorageManager, fileOf: (name: string) => Promise<string>) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-entity-reuse-"));
  clearMemoryCache();
  setClock(Date.now() + 3_600_000);
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    for (const name of NAMES) await storage.writeEntity(name, "person", [`${name} keeps ledger one.`]);
    await run(storage, async (name) => {
      const dir = path.join(memoryDir, "entities");
      const entry = (await readdir(dir)).find((file) => file.toLowerCase().includes(name.toLowerCase()));
      assert.ok(entry, `no entity file for ${name}`);
      return path.join(dir, entry);
    });
  } finally {
    mock.timers.reset();
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

/** What another process does after it wrote an entity: advance the shared version. */
function announce(storage: StorageManager): void {
  appendFileSync(path.join(storage.stateDir, ".entity-mutation-version.log"), "x");
}

function byName(entities: readonly EntityFile[], name: string): EntityFile {
  const hit = entities.find((entity) => entity.name === name);
  assert.ok(hit, `${name} is missing`);
  return hit;
}

const names = (entities: readonly EntityFile[]) => entities.map((entity) => entity.name).sort();
const text = (entity: EntityFile) => JSON.stringify(entity);

test("after another process changes one entity, only that file is read again", async () => {
  await withStore(async (storage, fileOf) => {
    const first = await storage.readAllEntityFiles();
    const bruno = await fileOf("Bruno");
    await writeFile(bruno, (await readFile(bruno, "utf8")).replaceAll("ledger one", "ledger two"));
    announce(storage);

    const second = await storage.readAllEntityFiles();
    assert.match(text(byName(second, "Bruno")), /ledger two/);
    for (const name of ["Alice", "Carla", "Dario"]) {
      assert.strictEqual(byName(second, name), byName(first, name), `${name} was read again`);
    }
  });
});

test("after this process writes one entity, the others are reused", async () => {
  await withStore(async (storage) => {
    const first = await storage.readAllEntityFiles();
    await storage.writeEntity("Bruno", "person", ["Bruno moved to Lisbon."]);
    const second = await storage.readAllEntityFiles();
    assert.match(text(byName(second, "Bruno")), /Lisbon/);
    assert.strictEqual(byName(second, "Alice"), byName(first, "Alice"));
  });
});

test("an edit that keeps size and modification time is still seen", async () => {
  await withStore(async (storage, fileOf) => {
    const carla = await fileOf("Carla");
    const pinned = new Date(1_760_000_000_000);
    await utimes(carla, pinned, pinned);
    await storage.readAllEntityFiles();
    const before = await stat(carla);
    await writeFile(carla, (await readFile(carla, "utf8")).replaceAll("ledger one", "ledger two"));
    await utimes(carla, pinned, pinned);
    const after = await stat(carla);
    assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs], "the test needs identical size and time");
    announce(storage);
    assert.match(text(byName(await storage.readAllEntityFiles(), "Carla")), /ledger two/);
  });
});

test("a file that changed just before it was read is read again next time", async () => {
  await withStore(async (storage, fileOf) => {
    setClock(Math.ceil((await stat(await fileOf("Alice"))).ctimeMs) + 10);
    const first = await storage.readAllEntityFiles();
    announce(storage);
    const second = await storage.readAllEntityFiles();
    assert.notStrictEqual(byName(second, "Alice"), byName(first, "Alice"));
  });
});

test("deleted, added and swapped files are seen", async () => {
  await withStore(async (storage, fileOf) => {
    await storage.readAllEntityFiles();
    const [alice, bruno, dario] = [await fileOf("Alice"), await fileOf("Bruno"), await fileOf("Dario")];
    await unlink(dario);
    await writeFile(path.join(path.dirname(alice), "person-elena.md"), (await readFile(alice, "utf8")).replaceAll("Alice", "Elena"));
    await rename(alice, `${alice}.tmp`);
    await rename(bruno, alice);
    await rename(`${alice}.tmp`, bruno);
    announce(storage);
    const cached = await storage.readAllEntityFiles();
    clearMemoryCache();
    const fresh = await storage.readAllEntityFiles();
    assert.deepEqual(names(cached), ["Alice", "Bruno", "Carla", "Elena"]);
    assert.deepEqual(cached.map(text).sort(), fresh.map(text).sort());
  });
});

test("nothing is kept after a release, not even by a read that was running", async () => {
  await withStore(async (storage) => {
    const first = await storage.readAllEntityFiles();
    forgetAllForDir(storage.dir);
    const second = await storage.readAllEntityFiles();
    assert.notStrictEqual(byName(second, "Alice"), byName(first, "Alice"), "kept after a release");

    announce(storage);
    const running = storage.readAllEntityFiles();
    forgetAllForDir(storage.dir);
    const third = await running;
    announce(storage);
    const fourth = await storage.readAllEntityFiles();
    assert.notStrictEqual(byName(fourth, "Alice"), byName(third, "Alice"), "a running read brought the text back");
  });
});

test("with scoped invalidation off, every file is read again", async () => {
  await withStore(async (storage) => {
    StorageManager.setScopedCacheInvalidationDefault(storage.dir, false);
    try {
      const first = await storage.readAllEntityFiles();
      announce(storage);
      const second = await storage.readAllEntityFiles();
      assert.notStrictEqual(byName(second, "Alice"), byName(first, "Alice"));
    } finally {
      StorageManager.setScopedCacheInvalidationDefault(storage.dir, true);
    }
  });
});

test("files kept under one key or schema are not offered under another", async () => {
  await withStore(async (storage) => {
    const entity = byName(await storage.readAllEntityFiles(), "Alice");
    const files = beginEntityFiles(storage.dir);
    files.set("person-alice.md", { stamp: "1:1:1:1", id: "person-alice", content: "text under the first key", entity });
    keepEntityFiles(storage.dir, "first key", files);
    assert.equal(reusableEntityFiles(storage.dir, "first key").size, 1);
    assert.equal(reusableEntityFiles(storage.dir, "second key").size, 0);
  });
});

test("a second manager with another key does not get what the first one read after the switch", async () => {
  await withStore(async (storage) => {
    const other = new StorageManager(storage.dir);
    other.setSecureStoreKey(Buffer.alloc(32, 7), false);
    // The first manager still has the old key and reads after the switch released everything.
    announce(storage);
    const first = await storage.readAllEntityFiles();
    announce(storage);
    const second = await other.readAllEntityFiles();
    assert.notStrictEqual(byName(second, "Alice"), byName(first, "Alice"));
    // Same sync-setter background migration as the test below: settle it so
    // the teardown rm never races its writes.
    await other.drainEntityCanonicalIdMigration();
  });
});

test("another encryption key never gets entities read under the first one", async () => {
  await withStore(async (storage) => {
    const first = await storage.readAllEntityFiles();
    storage.setSecureStoreKey(Buffer.alloc(32, 7), false);
    const second = await storage.readAllEntityFiles();
    assert.notStrictEqual(byName(second, "Alice"), byName(first, "Alice"));
    // The sync setter kicks off the canonical-id migration fire-and-forget
    // (storage.setSecureStoreKey); settle it so withStore's teardown rm never
    // races its writes (the CI ENOTEMPTY flake on this temp dir).
    await storage.drainEntityCanonicalIdMigration();
  });
});
