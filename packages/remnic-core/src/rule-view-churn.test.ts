import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { clearMemoryCache } from "./memory-cache.js";
import { searchVerifiedSemanticRules } from "./semantic-rule-verifier.js";
import { StorageManager } from "./storage.js";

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

/** Count memory-file reads by path lookup. Building the view reads files this way; serving it reads none. */
function countReads(t: TestContext, beforeReturn?: () => Promise<void>): () => number {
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
    const reads = countReads(t);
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
    countReads(t, once(async () => void (await storage.invalidateMemory(doomed))));
    await served(storage);
    assert.ok((await served(storage)).every((rule) => !rule.includes("restart everything")));
  });
});

test("a write by another process during the build forces a rebuild", async (t) => {
  await withStore(async (storage) => {
    const reads = countReads(
      t,
      once(() => appendFile(path.join(storage.dir, "state", ".memory-corpus-version.log"), "x")),
    );
    await served(storage);
    const afterBuild = reads();
    await served(storage);
    assert.ok(reads() > afterBuild, "the unknown change cannot be skipped");
  });
});

test("an expired view is served at once and refreshed in the background", async (t) => {
  await withStore(async (storage) => {
    const expected = await served(storage);
    t.mock.method(StorageManager.prototype, "hotCacheTtlMs", () => 5);
    await sleep(20);
    const started = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const reads = countReads(t, () => {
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
