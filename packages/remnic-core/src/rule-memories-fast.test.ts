import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { clearMemoryCache } from "./memory-cache.js";
import { invalidateRuleMemoriesFastCache, readRuleMemoriesFast } from "./rule-memories-fast.js";

/**
 * A store with three rules in two dated folders, and a storage double that counts file reads.
 * The clock runs a minute ahead, so that the files count as settled.
 */
async function ruleStore(t: TestContext) {
  invalidateRuleMemoriesFastCache();
  clearMemoryCache();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-rules-stamps-"));
  t.after(async () => {
    invalidateRuleMemoriesFastCache();
    clearMemoryCache();
    await rm(dir, { recursive: true, force: true });
  });
  const rulePath = (day: string, id: string) => path.join(dir, "rules", day, `${id}.md`);
  const writeRule = async (day: string, id: string, text: string) => {
    await mkdir(path.dirname(rulePath(day, id)), { recursive: true });
    await writeFile(rulePath(day, id), text, "utf8");
  };
  await writeRule("2026-12-19", "rule-1", "Check the diff before a merge.");
  await writeRule("2026-12-19", "rule-2", "Ask before a deploy.");
  await writeRule("2026-12-20", "rule-3", "Name the commit in a report.");

  const reads: string[] = [];
  const state = { version: 1, ttlMs: 60_000, cacheEnabled: true, reads };
  const storage = {
    dir,
    getMemoryCorpusVersion: () => state.version,
    hotCacheTtlMs: () => state.ttlMs,
    isHotCacheEnabled: () => state.cacheEnabled,
    hotCacheKeyId: () => "",
    readMemoryByPath: async (filePath: string) => {
      const id = path.basename(filePath, ".md");
      state.reads.push(id);
      return {
        path: filePath,
        content: await readFile(filePath, "utf8"),
        frontmatter: {
          id,
          category: "rule" as const,
          created: "2026-12-19T12:00:00.000Z",
          updated: "2026-12-19T12:00:00.000Z",
          source: "correction",
          confidence: 0.95,
          confidenceTier: "explicit" as const,
          tags: [],
          status: "active" as const,
        },
      };
    },
  };
  /** Read the rules as a recall does; returns the ids served and the files read for it. */
  const read = async () => {
    state.reads.length = 0;
    const rules = await readRuleMemoriesFast(storage);
    return { ids: rules.map((rule) => rule.frontmatter.id), contents: rules.map((rule) => rule.content), reads: [...state.reads].sort() };
  };
  return { dir, state, read, writeRule, rulePath };
}

test("a write elsewhere in the store does not make recall read the unchanged rule files again", async (t) => {
  const { state, read } = await ruleStore(t);
  const first = await read();
  assert.deepEqual(first.ids, ["rule-3", "rule-2", "rule-1"]);
  assert.deepEqual(first.reads, ["rule-1", "rule-2", "rule-3"]);

  state.version += 1; // another memory was written; no rule file changed
  const second = await read();
  assert.deepEqual(second.ids, first.ids);
  assert.deepEqual(second.contents, first.contents);
  assert.deepEqual(second.reads, [], "unchanged rule files must not be read again");
});

test("changed, new and deleted rule files are picked up on the next read, and only those are read", async (t) => {
  const { state, read, writeRule, rulePath } = await ruleStore(t);
  await read();

  await writeRule("2026-12-19", "rule-2", "Ask before a deploy, and name the host.");
  await writeRule("2026-12-21", "rule-4", "Keep a log.");
  await rm(rulePath("2026-12-19", "rule-1"));
  state.version += 1;
  const next = await read();
  assert.deepEqual(next.ids, ["rule-4", "rule-3", "rule-2"]);
  assert.deepEqual(next.contents, ["Keep a log.", "Name the commit in a report.", "Ask before a deploy, and name the host."]);
  assert.deepEqual(next.reads, ["rule-2", "rule-4"]);
});

test("a rule rewritten with the same size and the same modification time is read again", async (t) => {
  const { state, read, rulePath } = await ruleStore(t);
  const file = rulePath("2026-12-20", "rule-3");
  const wholeMs = new Date("2026-12-20T12:00:00.000Z"); // utimes cannot restore a fraction of a millisecond
  await utimes(file, wholeMs, wholeMs);
  await read();

  const before = await stat(file);
  await writeFile(file, "Name the branch in a report.", "utf8");
  // Restore the old modification time until the file system's change time has moved past the first write.
  let after = before;
  while (after.ctimeMs === before.ctimeMs) {
    await utimes(file, before.atime, before.mtime);
    after = await stat(file);
  }
  assert.deepEqual([after.size, after.mtimeMs, after.ino], [before.size, before.mtimeMs, before.ino]);

  state.version += 1;
  const next = await read();
  assert.deepEqual(next.reads, ["rule-3"]);
  assert.equal(next.contents[0], "Name the branch in a report.");
});

test("a kept rule file is read again once it is older than the cache time limit", async (t) => {
  const { state, read } = await ruleStore(t);
  const start = Date.now();
  await read();

  // Reuse at 40 s must not restart the clock: the files were last read at 0 s.
  t.mock.timers.setTime(start + 40_000);
  state.version += 1;
  assert.deepEqual((await read()).reads, []);

  t.mock.timers.setTime(start + 61_000);
  assert.deepEqual((await read()).reads, ["rule-1", "rule-2", "rule-3"], "same version, past the limit since the last real read");
});

test("rule files are not kept when the cache is off, and an invalidation checks every file again", async (t) => {
  const { dir, state, read, writeRule } = await ruleStore(t);
  state.cacheEnabled = false;
  await read();
  state.cacheEnabled = true;
  state.version += 1;
  assert.deepEqual((await read()).reads, ["rule-1", "rule-2", "rule-3"], "a read with the cache off keeps nothing");

  // The promoter invalidates after it wrote a rule. The version has not moved here.
  await writeRule("2026-12-19", "rule-2", "Ask before a deploy, and wait for the answer.");
  assert.deepEqual((await read()).reads, [], "same version: the cached list");
  invalidateRuleMemoriesFastCache(dir);
  const next = await read();
  assert.deepEqual(next.reads, ["rule-2"]);
  assert.ok(next.contents.includes("Ask before a deploy, and wait for the answer."));

  state.cacheEnabled = false;
  assert.deepEqual((await read()).reads, ["rule-1", "rule-2", "rule-3"], "cache off: kept files are not used");
});
