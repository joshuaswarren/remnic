import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import { StorageManager } from "../storage.js";

async function writeFact(dir: string, relPath: string, id: string, content: string): Promise<void> {
  const file = path.join(dir, relPath);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `---\nid: ${id}\ncategory: fact\ncreated: 2026-03-01T00:00:00.000Z\nupdated: 2026-03-01T00:00:00.000Z\nsource: test\nconfidence: 0.8\nconfidenceTier: implied\ntags: []\n---\n\n${content}\n`,
  );
}

async function createStore(t: TestContext): Promise<{ dir: string; storage: StorageManager; fullReads: () => number }> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-memory-by-id-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new StorageManager(dir);
  let count = 0;
  const readAll = storage.readAllMemories.bind(storage);
  storage.readAllMemories = async (options) => {
    count += 1;
    return readAll(options);
  };
  return { dir, storage, fullReads: () => count };
}

test("reading and changing one memory by id does not read the whole store", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "before");
  await writeFact(dir, "facts/2026-03-01/fact-b.md", "fact-b", "untouched");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  await writeFact(dir, "facts/2026-03-02/fact-new.md", "fact-new", "newer than the projection");

  assert.equal((await storage.getMemoryById("fact-a"))?.content.trim(), "before");
  assert.equal((await storage.getMemoryById("fact-new"))?.content.trim(), "newer than the projection");
  assert.equal(await storage.updateMemory("fact-a", "after"), true);
  assert.equal(await storage.updateMemoryFrontmatter("fact-a", { tags: ["changed"] }), true);
  assert.equal(fullReads(), 0);

  const changed = await storage.getMemoryById("fact-a");
  assert.equal(changed?.content.trim(), "after");
  assert.deepEqual(changed?.frontmatter.tags, ["changed"]);
  assert.equal((await storage.getMemoryById("fact-b"))?.content.trim(), "untouched");
});

test("replacing, linking and invalidating one memory by id does not read the whole store", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await storage.ensureDirectories();
  await writeFact(dir, "facts/2026-03-01/fact-old.md", "fact-old", "The port is 8312.");
  await writeFact(dir, "facts/2026-03-01/fact-link.md", "fact-link", "The port is documented.");
  await writeFact(dir, "facts/2026-03-01/fact-wrong.md", "fact-wrong", "The port is closed.");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  await writeFact(dir, "facts/2026-03-02/fact-new.md", "fact-new", "The port is 9000.");

  assert.equal(await storage.supersedeMemory("fact-old", "fact-new", "the port changed"), true);
  assert.equal(await storage.addLinksToMemory("fact-link", [{ targetId: "fact-new", linkType: "supports", strength: 1 }]), true);
  assert.equal(await storage.invalidateMemory("fact-wrong"), true);
  assert.equal(fullReads(), 0);

  const old = await storage.getMemoryById("fact-old");
  assert.deepEqual([old?.frontmatter.status, old?.frontmatter.supersededBy], ["superseded", "fact-new"]);
  assert.equal((await storage.getMemoryById("fact-link"))?.frontmatter.links?.[0]?.targetId, "fact-new");
  assert.equal(await storage.getMemoryById("fact-wrong"), null);
});

test("replacing a memory picks its active copy over a replaced one with the same id", async (t) => {
  const { dir, storage } = await createStore(t);
  await storage.ensureDirectories();
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "The port is 8312.");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  assert.equal(await storage.supersedeMemory("fact-a", "fact-b", "first change"), true);
  await writeFact(dir, "cold/facts/2026-03-01/fact-a.md", "fact-a", "The port is 8312.");

  assert.equal(await storage.supersedeMemory("fact-a", "fact-c", "second change"), true);
  const cold = (await storage.readAllColdMemories()).find((memory) => memory.frontmatter.id === "fact-a");
  assert.equal(cold?.frontmatter.supersededBy, "fact-c");
  assert.equal((await storage.getMemoryById("fact-a"))?.frontmatter.supersededBy, "fact-b");
});

test("a memory written since the projection was built is found without listing the store", async (t) => {
  const { storage } = await createStore(t);
  await storage.ensureDirectories();
  const { id } = await storage.writeMemory("fact", "Written a moment ago.", { source: "test" });
  let walks = 0;
  const walk = storage.findExistingMemoryPaths.bind(storage);
  storage.findExistingMemoryPaths = async (ids, preferred) => {
    walks += 1;
    return walk(ids, preferred);
  };
  assert.equal((await storage.getMemoryById(id))?.content.trim(), "Written a moment ago.");
  assert.equal(walks, 0);
});

test("a memory that moved after the projection was built is found at its new place", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "moved");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  await mkdir(path.join(dir, "facts/2026-03-09"), { recursive: true });
  const target = path.join(dir, "facts/2026-03-09/fact-a.md");
  await rename(path.join(dir, "facts/2026-03-01/fact-a.md"), target);

  assert.equal((await storage.getMemoryById("fact-a"))?.path, target);
  assert.equal(fullReads(), 0);
});

test("a file that is not named after its id is still found, and a file name alone is not trusted", async (t) => {
  const { dir, storage } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/imported-note.md", "fact-a", "odd name");
  await writeFact(dir, "facts/2026-03-01/fact-b.md", "fact-c", "name of another id");

  assert.equal((await storage.getMemoryById("fact-a"))?.content.trim(), "odd name");
  assert.equal(await storage.getMemoryById("fact-b"), null);
});

test("archived and cold memories stay out of the lookup by id", async (t) => {
  const { dir, storage } = await createStore(t);
  await writeFact(dir, "archive/2026-03-01/fact-old.md", "fact-old", "archived");
  await writeFact(dir, "cold/facts/2026-03-01/fact-cold.md", "fact-cold", "cold");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });

  assert.equal(await storage.getMemoryById("fact-old"), null);
  assert.equal(await storage.getMemoryById("fact-cold"), null);
  assert.equal(await storage.updateMemory("fact-old", "changed"), false);
  assert.equal(await storage.updateMemoryFrontmatter("fact-cold", { tags: ["changed"] }), false);
});

test("a cached full read answers a lookup by id, and not after the memory changed", async (t) => {
  const { dir, storage } = await createStore(t);
  const { id } = await storage.writeMemory("fact", "The first version of this memory.", { source: "test" });
  await storage.readAllMemories();
  let fileReads = 0;
  const readOne = storage.readMemoryByPath.bind(storage);
  storage.readMemoryByPath = async (filePath) => {
    fileReads += 1;
    return readOne(filePath);
  };

  assert.equal((await storage.getMemoryById(id))?.content.trim(), "The first version of this memory.");
  assert.equal(await storage.getMemoryById("fact-missing"), null);
  assert.equal(fileReads, 0);

  await new StorageManager(dir).updateMemory(id, "The second version of this memory.");
  assert.equal((await storage.getMemoryById(id))?.content.trim(), "The second version of this memory.");
});

test("a link from an active folder does not bring back an archived or cold memory", async (t) => {
  const { dir, storage } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-file.md", "fact-file", "active");
  await writeFact(dir, "facts/2026-03-02/fact-folder.md", "fact-folder", "active");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  await mkdir(path.join(dir, "archive"), { recursive: true });
  await mkdir(path.join(dir, "cold"), { recursive: true });
  await rename(path.join(dir, "facts/2026-03-01/fact-file.md"), path.join(dir, "archive/fact-file.md"));
  await symlink(path.join(dir, "archive/fact-file.md"), path.join(dir, "facts/2026-03-01/fact-file.md"));
  await rename(path.join(dir, "facts/2026-03-02"), path.join(dir, "cold/2026-03-02"));
  await symlink(path.join(dir, "cold/2026-03-02"), path.join(dir, "facts/2026-03-02"));

  assert.equal(await storage.getMemoryById("fact-file"), null);
  assert.equal(await new StorageManager(dir).getMemoryById("fact-folder"), null);
});

test("the projection finds a file that is not named after its id, without a full read", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/imported-note.md", "fact-a", "odd name");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });

  assert.equal((await storage.getMemoryById("fact-a"))?.path, path.join(dir, "facts/2026-03-01/imported-note.md"));
  assert.equal(fullReads(), 0);
});

test("a batch read resolves projected ids in request order without a full read", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "alpha");
  await writeFact(dir, "facts/2026-03-01/fact-b.md", "fact-b", "beta");
  await writeFact(dir, "facts/2026-03-01/imported-note.md", "fact-c", "odd name");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });

  const memories = await storage.getMemoriesByIds(["fact-b", "fact-c", "fact-a", "fact-b"]);
  assert.deepEqual(
    memories.map((memory) => memory?.content.trim() ?? null),
    ["beta", "odd name", "alpha", "beta"],
  );
  assert.equal(fullReads(), 0);
});

test("a batch read shares one directory walk and one corpus read across misses", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "projected");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });
  // Written and renamed after the rebuild: the projection still points at the
  // old path, so both ids only resolve through the name walk.
  await writeFact(dir, "facts/2026-03-02/fact-b.md", "fact-b", "moved since the projection");
  await mkdir(path.join(dir, "facts/2026-03-09"), { recursive: true });
  await rename(path.join(dir, "facts/2026-03-02/fact-b.md"), path.join(dir, "facts/2026-03-09/fact-b.md"));

  let walks = 0;
  const walk = storage.findExistingMemoryPaths.bind(storage);
  storage.findExistingMemoryPaths = async (ids, preferred) => {
    walks += 1;
    return walk(ids, preferred);
  };

  const memories = await storage.getMemoriesByIds(["fact-a", "fact-b", "fact-missing"]);
  assert.deepEqual(
    memories.map((memory) => memory?.content.trim() ?? null),
    ["projected", "moved since the projection", null],
  );
  // Per-id reads would have walked once per unresolved id and read the corpus
  // once per still-missing id; the batch shares both.
  assert.equal(walks, 1);
  assert.equal(fullReads(), 1);
});

test("cold and cached batch lookups both keep the first file with a duplicate ID", async (t) => {
  const { dir, storage, fullReads } = await createStore(t);
  const id = "fact-duplicate";
  // Neither filename matches the ID; no projection exists, so only a corpus scan can resolve it.
  await writeFact(dir, "facts/2026-03-01/import-a.md", id, "content A");
  await writeFact(dir, "facts/2026-03-01/import-b.md", id, "content B");

  async function checkParity(reader: StorageManager): Promise<void> {
    const first = await reader.getMemoryById(id);
    assert.ok(first);
    const batch = await reader.getMemoriesByIds([id, "fact-missing", id]);
    assert.deepEqual(batch.map((memory) => memory?.path ?? null), [first.path, null, first.path]);
  }

  await checkParity(new StorageManager(dir, undefined, false));
  // The hot cache stays a miss while the corpus version sentinel is 0 (issue
  // #1902); ensureDirectories seeds it once, the same path the daemon runs at startup.
  await storage.ensureDirectories();
  const corpus = await storage.readAllMemories();
  assert.equal(corpus.filter((memory) => memory.frontmatter.id === id).length, 2);
  const scans = fullReads();
  await checkParity(storage);
  assert.equal(fullReads(), scans, "the warm batch never falls back to reading the corpus");
});

test("a cached full read answers a batch lookup without file reads", async (t) => {
  const { storage } = await createStore(t);
  const first = await storage.writeMemory("fact", "The first batch member.", { source: "test" });
  const second = await storage.writeMemory("fact", "The second batch member.", { source: "test" });
  await storage.readAllMemories();
  let fileReads = 0;
  const readOne = storage.readMemoryByPath.bind(storage);
  storage.readMemoryByPath = async (filePath) => {
    fileReads += 1;
    return readOne(filePath);
  };

  const memories = await storage.getMemoriesByIds([second.id, first.id, "fact-missing", first.id]);
  assert.deepEqual(
    memories.map((memory) => memory?.frontmatter.id ?? null),
    [second.id, first.id, null, first.id],
  );
  assert.equal(fileReads, 0);
});

test("archived and cold memories stay out of a batch lookup by id", async (t) => {
  const { dir, storage } = await createStore(t);
  await writeFact(dir, "facts/2026-03-01/fact-a.md", "fact-a", "active");
  await writeFact(dir, "archive/2026-03-01/fact-old.md", "fact-old", "archived");
  await writeFact(dir, "cold/facts/2026-03-01/fact-cold.md", "fact-cold", "cold");
  await rebuildMemoryProjection({ memoryDir: dir, dryRun: false });

  const memories = await storage.getMemoriesByIds(["fact-old", "fact-a", "fact-cold"]);
  assert.deepEqual(
    memories.map((memory) => memory?.content.trim() ?? null),
    [null, "active", null],
  );
});
