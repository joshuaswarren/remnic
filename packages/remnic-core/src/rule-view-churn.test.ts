import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { setHotReuseAllowed } from "./hot-cache-retention.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { clearMemoryCache, forgetAllForDir, ruleViewCached } from "./memory-cache.js";
import { searchVerifiedSemanticRules } from "./semantic-rule-verifier.js";
import { StorageManager } from "./storage.js";
import { expectRuleViewChange, ruleViewChangeAt, settleRuleViewChange } from "./storage/rule-view-changes.js";

const QUERY = "When the Cursor deploy fails, what do we do before retrying?";

async function withStore(run: (storage: StorageManager, sourceId: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-rule-churn-"));
  clearMemoryCache();
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const { id: sourceId } = await storage.writeMemory("fact", "The Cursor deploy failed twice last week.", {
      source: "test",
      memoryKind: "episode",
    });
    await addRule(storage, sourceId, "check the logs");
    await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });
    clearMemoryCache();
    await run(storage, sourceId);
  } finally {
    clearMemoryCache();
    StorageManager.clearAllStaticCaches();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function addRule(storage: StorageManager, sourceMemoryId: string, step: string): Promise<string> {
  const { id } = await storage.writeMemory("rule", `IF the Cursor deploy fails THEN ${step} before retrying.`, {
    source: "semantic-rule-promotion",
    sourceMemoryId,
    confidence: 0.9,
  });
  return id;
}

/** Every rule the cached view would serve, with its text and verification status. */
async function served(storage: StorageManager): Promise<string[]> {
  const results = await searchVerifiedSemanticRules({
    memoryDir: storage.dir,
    query: QUERY,
    maxResults: 500,
    minEffectiveConfidence: 0,
  });
  return results
    .map((result) => `${result.rule.frontmatter.id} ${result.verificationStatus} ${result.rule.content}`)
    .sort();
}

/**
 * Count memory-file reads by path lookup. Building the view reads files this way; serving it reads none.
 * Reuse of unchanged files is switched off, so that every rebuild shows up in the count.
 */
function countReads(t: TestContext, storage: StorageManager, beforeReturn?: () => Promise<void>): () => number {
  setHotReuseAllowed(storage.dir, false);
  const read = StorageManager.prototype.readMemoryByPath;
  let reads = 0;
  t.mock.method(StorageManager.prototype, "readMemoryByPath", async function (this: StorageManager, file: string) {
    reads += 1;
    const memory = await read.call(this, file);
    await beforeReturn?.();
    return memory;
  });
  return () => reads;
}

function once(action: () => Promise<void>): () => Promise<void> {
  let pending: (() => Promise<void>) | null = action;
  return async () => {
    const run = pending;
    pending = null;
    await run?.();
  };
}

test("overlapping writes keep a warm rule view", async (t) => {
  await withStore(async (storage, sourceId) => {
    await served(storage);
    const reads = countReads(t, storage);
    await Promise.all([
      addRule(storage, sourceId, "roll back"),
      storage.writeMemory("fact", "The Oslo office handles billing exports.", { source: "test" }),
      addRule(storage, sourceId, "page the owner"),
      storage.writeMemory("fact", "The Lima office handles payroll.", { source: "test" }),
    ]);
    const before = reads();
    assert.equal((await served(storage)).length, 3);
    assert.equal(reads(), before, "the view caught up without a rebuild");
  });
});

test("a rule removed while the view is being built is not served", async (t) => {
  await withStore(async (storage, sourceId) => {
    const doomed = await addRule(storage, sourceId, "restart everything");
    clearMemoryCache();
    countReads(t, storage, once(async () => void (await storage.invalidateMemory(doomed))));
    await served(storage);
    assert.ok((await served(storage)).every((rule) => !rule.includes("restart everything")));
  });
});

test("a write by another process during the build forces a rebuild", async (t) => {
  await withStore(async (storage) => {
    const reads = countReads(
      t,
      storage,
      once(() => appendFile(path.join(storage.dir, "state", ".memory-corpus-version.log"), "x")),
    );
    await served(storage);
    const afterBuild = reads();
    await served(storage);
    assert.ok(reads() > afterBuild, "the unknown change cannot be skipped");
  });
});

test("a rule that another process writes during the build is in the next recall", async (t) => {
  await withStore(async (storage) => {
    const [ruleFile] = (await storage.collectActiveMemoryPaths()).filter((file) => path.basename(file).startsWith("rule-"));
    assert.ok(ruleFile);
    const { frontmatter } = (await storage.readMemoryByPath(ruleFile)) ?? {};
    assert.ok(frontmatter);
    const id = `${frontmatter.id}-peer`;
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 }); // the files count as settled, so they are kept
    await served(storage);
    const text = (await readFile(ruleFile, "utf8")).replaceAll(frontmatter.id, id).replace("check the logs", "ask the owner");
    await appendFile(path.join(storage.dir, "state", ".memory-corpus-version.log"), "x");
    const building = served(storage);
    await writeFile(path.join(path.dirname(ruleFile), `${id}.md`), text);
    await appendFile(path.join(storage.dir, "state", ".memory-corpus-version.log"), "x");
    await building;
    assert.ok((await served(storage)).some((rule) => rule.includes("ask the owner")));
  });
});

test("an expired view is served at once and refreshed in the background", async (t) => {
  await withStore(async (storage) => {
    const expected = await served(storage);
    t.mock.method(StorageManager.prototype, "hotCacheTtlMs", () => 5);
    await sleep(20);
    const started = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const reads = countReads(t, storage, () => {
      started.resolve();
      return refresh.promise;
    });
    assert.deepEqual(await served(storage), expected, "answered while the refresh is still blocked");
    assert.deepEqual(await served(storage), expected);
    await started.promise;
    assert.equal(reads(), 1, "two recalls start one refresh");
    refresh.resolve();
  });
});

test("a long time limit also refreshes in the background, and the old view is served for ten more minutes at most", async (t) => {
  await withStore(async (storage) => {
    const limitMs = 30 * 60_000;
    t.mock.method(StorageManager.prototype, "hotCacheTtlMs", () => limitMs);
    const expected = await served(storage);
    const builtAt = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: builtAt + limitMs + 60_000 });
    const refresh = Promise.withResolvers<void>();
    const reads = countReads(t, storage, () => refresh.promise);
    assert.deepEqual(await served(storage), expected, "answered while the refresh is still blocked");

    t.mock.timers.setTime(builtAt + limitMs + 11 * 60_000);
    let answered = false;
    const late = served(storage).then((rules) => {
      answered = true;
      return rules;
    });
    await sleep(20);
    assert.equal(answered, false, "too old: the recall waits for the refresh");
    refresh.resolve();
    assert.deepEqual(await late, expected);
    assert.ok(reads() > 0);
  });
});

test("a build that takes longer than the time limit does not start the next one at once", async (t) => {
  await withStore(async (storage) => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const reads = countReads(t, storage, once(async () => t.mock.timers.setTime(start + 120_000)));
    await served(storage);
    const afterBuild = reads();
    await served(storage);
    await sleep(20);
    assert.equal(reads(), afterBuild, "the view was finished just now");
    t.mock.timers.setTime(start + 120_000 + 61_000);
    await served(storage);
    await sleep(20);
    assert.ok(reads() > afterBuild, "a time limit later it is refreshed");
  });
});

test("a recall does not inherit the failure of a build that started before the version it saw", async (t) => {
  await withStore(async (storage) => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    countReads(t, storage, once(async () => {
      started.resolve();
      await gate.promise;
      throw Object.assign(new Error("locked, then repaired"), { name: "SecureStoreLockedError" });
    }));
    const older = served(storage);
    const olderFails = assert.rejects(older, /locked, then repaired/);
    await started.promise;
    await appendFile(path.join(storage.dir, "state", ".memory-corpus-version.log"), "x");
    const newer = served(storage);
    await sleep(20);
    gate.resolve();
    await olderFails;
    assert.equal((await newer).length, 1);
  });
});

test("a purge while the view is being built keeps what was read before it out of the cache", async (t) => {
  await withStore(async (storage) => {
    countReads(t, storage, once(async () => forgetAllForDir(storage.dir)));
    await served(storage);
    assert.equal(ruleViewCached(storage.dir), false);
    await served(storage);
    assert.equal(ruleViewCached(storage.dir), true);
  });
});

test("with scoped cache invalidation switched off no written memory is recorded", async (t) => {
  await withStore(async (storage, sourceId) => {
    await served(storage);
    await addRule(storage, sourceId, "ask first");
    assert.ok(ruleViewChangeAt(storage.dir, storage.getMemoryCorpusVersion(), ""), "recorded by default");

    StorageManager.setScopedCacheInvalidationDefault(storage.dir, false);
    t.after(() => StorageManager.setScopedCacheInvalidationDefault(storage.dir, true));
    await served(storage);
    await addRule(storage, sourceId, "ask twice");
    assert.equal(ruleViewChangeAt(storage.dir, storage.getMemoryCorpusVersion(), ""), null);
    assert.equal((await served(storage)).length, 3);
  });
});

test("after random overlapping changes the cached view equals a fresh rebuild", async () => {
  let state = 7;
  const random = (limit: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  let applied = 0;
  let refused = 0;
  for (let round = 0; round < 8; round += 1) {
    await withStore(async (storage, sourceId) => {
      const rules = [await addRule(storage, sourceId, "step zero")];
      for (let step = 0; step < 12; step += 1) {
        const target = rules[random(rules.length)];
        const change = async (): Promise<void> => {
          switch (random(6)) {
            case 0:
              await storage.updateMemory(target, `IF the Cursor deploy fails THEN edit ${step} before retrying.`);
              break;
            case 1:
              await storage.invalidateMemory(target);
              break;
            case 2:
              await storage.flushAccessTracking([
                { memoryId: target, newCount: step + 1, lastAccessed: "2026-12-01T00:00:00.000Z" },
              ]);
              break;
            case 3:
              await storage.writeMemory("fact", `Unrelated note ${round}-${step}.`, { source: "test" });
              break;
            default:
              rules.push(await addRule(storage, sourceId, `take step ${round}-${step}`));
          }
        };
        // On an overloaded machine a write can give up waiting for the store's write lock. That
        // changes nothing on disk, so the comparison below still holds.
        const tryChange = async (): Promise<void> => {
          try {
            await change();
            applied += 1;
          } catch (error) {
            if (!(error instanceof Error) || !error.message.includes("write lock remained busy")) throw error;
            refused += 1;
          }
        };
        const recallAgain = random(2) === 1;
        await Promise.all([tryChange(), served(storage), tryChange(), recallAgain ? served(storage) : tryChange()]);
      }
      const cached = await served(storage);
      clearMemoryCache();
      assert.deepEqual(cached, await served(storage), `round ${round}`);
    });
  }
  assert.ok(applied > refused * 4, `${applied} writes went through and ${refused} did not`);
});

test("a purge or a key change also forgets the recorded writes", async () => {
  const dir = "/synthetic/forgotten-store";
  const other = "/synthetic/other-store";
  for (const store of [dir, other]) {
    expectRuleViewChange(store, 1, "");
    settleRuleViewChange(store, 1, {});
  }
  expectRuleViewChange(dir, 2, "");
  const waiting = ruleViewChangeAt(dir, 2, "");
  forgetAllForDir(dir);
  assert.equal(ruleViewChangeAt(dir, 1, ""), null);
  assert.equal(ruleViewChangeAt(dir, 2, ""), null);
  assert.deepEqual(ruleViewChangeAt(other, 1, ""), {});
  await waiting; // a view that waits for the write must not wait forever
});
