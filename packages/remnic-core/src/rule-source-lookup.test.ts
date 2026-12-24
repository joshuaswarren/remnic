import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { clearMemoryCache } from "./memory-cache.js";
import { invalidateRuleMemoriesFastCache } from "./rule-memories-fast.js";
import {
  ABSENT_SOURCE_RECHECK_MS,
  clearRuleSourceLookups,
  readUnprojectedRuleSources,
  ruleSourceRechecksSettled,
} from "./rule-source-lookup.js";
import { searchVerifiedSemanticRules } from "./semantic-rule-verifier.js";
import { StorageManager } from "./storage.js";

const options = { concurrency: false } as const;

async function makeStore(t: TestContext) {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-rule-source-"));
  clearRuleSourceLookups();
  t.after(async () => {
    await ruleSourceRechecksSettled();
    clearRuleSourceLookups();
    await rm(memoryDir, { recursive: true, force: true });
  });
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  const walks = t.mock.method(StorageManager.prototype, "findExistingMemoryPaths");
  return { memoryDir, storage, walks: () => walks.mock.callCount() };
}

async function writeSource(storage: StorageManager, content = "Wait for the review before merging.") {
  const { id } = await storage.writeMemory("fact", content, { source: "test", memoryKind: "episode" });
  const [filePath] = (await storage.collectActiveMemoryPaths()).filter((candidate) => path.basename(candidate) === `${id}.md`);
  assert.ok(filePath);
  return { id, filePath };
}

const goneId = "fact-1760000000000-00000000-0000-4000-8000-000000000000";

test("a source at its usual place is read without a walk", options, async (t) => {
  const { storage, walks } = await makeStore(t);
  const { id } = await writeSource(storage);
  const sources = await readUnprojectedRuleSources(storage, [id]);
  assert.equal(sources.get(id)?.content, "Wait for the review before merging.");
  assert.equal(walks(), 0);
});

test("the store is walked once for a source that does not exist", options, async (t) => {
  const { storage, walks } = await makeStore(t);
  for (let round = 0; round < 3; round += 1) {
    assert.equal((await readUnprojectedRuleSources(storage, [goneId])).size, 0);
  }
  assert.equal(walks(), 1);
});

test("a walk lets other work run between the files of the store", options, async (t) => {
  const { storage } = await makeStore(t);
  const { id, filePath } = await writeSource(storage);
  const listed = [`${filePath}.other.md`, filePath];
  let walking = true;
  let ranDuringWalk = false;
  t.mock.method(storage, "collectActiveMemoryPaths", async () => {
    setImmediate(() => (ranDuringWalk = walking));
    return listed;
  });
  // Every look at the clock is 10 ms later, so each slice is over as soon as it is checked.
  let clock = 0;
  t.mock.method(performance, "now", () => (clock += 10));
  const found = await storage.findExistingMemoryPaths([id]);
  walking = false;
  assert.deepEqual(found, new Map([[id, [filePath]]]));
  assert.ok(ranDuringWalk);
});

test("a source that comes back to its usual place is found at once", options, async (t) => {
  const { storage, walks } = await makeStore(t);
  const { id, filePath } = await writeSource(storage);
  const text = await readFile(filePath, "utf8");
  await rm(filePath);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0);
  await writeFile(filePath, text);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 1);
  assert.equal(walks(), 1);
});

test("a source in another directory is walked for once, and again after it moves", options, async (t) => {
  const { memoryDir, storage, walks } = await makeStore(t);
  const { id, filePath } = await writeSource(storage);
  const first = path.join(memoryDir, "facts", "2001-01-01", `${id}.md`);
  const second = path.join(memoryDir, "facts", "2002-02-02", `${id}.md`);
  await mkdir(path.dirname(first), { recursive: true });
  await mkdir(path.dirname(second), { recursive: true });

  await rename(filePath, first);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).get(id)?.path, first);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).get(id)?.path, first);
  assert.equal(walks(), 1);

  await rename(first, second);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).get(id)?.path, second);
  assert.equal(walks(), 2);
});

test("an absent source is looked for again later, without making the caller wait", options, async (t) => {
  const { memoryDir, storage, walks } = await makeStore(t);
  const { id, filePath } = await writeSource(storage);
  const text = await readFile(filePath, "utf8");
  await rm(filePath);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0);

  const elsewhere = path.join(memoryDir, "facts", "2001-01-01", `${id}.md`);
  await mkdir(path.dirname(elsewhere), { recursive: true });
  await writeFile(elsewhere, text);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + ABSENT_SOURCE_RECHECK_MS - 5_000 });
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0);
  assert.equal(walks(), 1, "too early for another walk");

  t.mock.timers.setTime(Date.now() + 10_000);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0, "the caller gets the old answer");
  await ruleSourceRechecksSettled();
  assert.equal(walks(), 2);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).get(id)?.path, elsewhere);
  assert.equal(walks(), 2);
});

test("a file that holds another id does not count, and is not walked for again", options, async (t) => {
  const { storage, walks } = await makeStore(t);
  const { id, filePath } = await writeSource(storage);
  await writeFile(filePath, (await readFile(filePath, "utf8")).replace(`id: ${id}`, `id: ${goneId}`));
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0);
  assert.equal((await readUnprojectedRuleSources(storage, [id])).size, 0);
  assert.equal(walks(), 1);
});

test("an id or a symlink cannot lead out of the store", options, async (t) => {
  const { memoryDir, storage } = await makeStore(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "remnic-rule-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const { id, filePath } = await writeSource(storage);
  await rename(filePath, path.join(outside, `${id}.md`));
  await rm(path.dirname(filePath), { recursive: true });
  await symlink(outside, path.dirname(filePath));

  const traversal = path.join("..", "..", path.basename(outside), id);
  const nul = "fact-1760000000000-\0";
  assert.equal((await readUnprojectedRuleSources(storage, [id, traversal, nul])).size, 0);
  assert.ok(memoryDir !== outside);
});

test("recall verifies a rule against a source the projection does not list, without a walk", options, async (t) => {
  const { memoryDir, storage, walks } = await makeStore(t);
  await writeSource(storage, "An older memory, so that the projection is not empty.");
  await rebuildMemoryProjection({ memoryDir, storage, dryRun: false });
  const { id } = await writeSource(storage);
  await storage.writeMemory("rule", "IF the review is pending THEN wait before merging.", {
    source: "semantic-rule-promotion",
    memoryKind: "note",
    sourceMemoryId: id,
  });
  clearMemoryCache();
  StorageManager.clearAllStaticCaches();
  invalidateRuleMemoriesFastCache();

  const results = await searchVerifiedSemanticRules({ memoryDir, query: "pending review merging", maxResults: 3 });
  assert.equal(results[0]?.sourceMemoryId, id);
  assert.equal(results[0]?.verificationStatus, "verified");
  assert.equal(walks(), 0);
});
