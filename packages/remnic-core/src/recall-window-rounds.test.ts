import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Recall reads this once, when its module loads, and static imports would load it first. A slow host must
// not end the read early.
process.env.REMNIC_RECALL_LOCAL_READ_MS = "60000";

const { EngramAccessService } = await import("./access-service.js");
const { parseConfig } = await import("./config.js");
const { getMemoryProjectionPath } = await import("./memory-projection-store.js");
const { Orchestrator } = await import("./orchestrator.js");
const { StorageManager } = await import("./storage.js");

/** Write 70 facts of one day. Every `brokenEvery`th file cannot be parsed. */
async function storeWithFacts(t: test.TestContext, brokenEvery: number) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-window-rounds-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  const day = path.join(memoryDir, "facts", "2026-03-10");
  await mkdir(day, { recursive: true });
  for (let index = 0; index < 70; index += 1) {
    const id = `fact-${1_773_100_000_000 + index}-abcd`;
    const frontmatter = `id: ${id}\ncategory: fact\ncreated: 2026-03-10T00:00:00.000Z\nupdated: 2026-03-10T00:00:00.000Z\nsource: test`;
    const broken = index % brokenEvery === 0;
    await writeFile(path.join(day, `${id}.md`), broken ? "no frontmatter\n" : `---\n${frontmatter}\n---\n\nNote ${index}.\n`);
  }
  return new StorageManager(memoryDir);
}

/** A signal that never aborts and counts how often it is looked at. A window read does so in every round (#3139). */
function countingSignal() {
  const { signal } = new AbortController();
  const looks = { count: 0 };
  Object.defineProperty(signal, "aborted", {
    get: () => {
      looks.count += 1;
      return false;
    },
  });
  return { signal, looks };
}

test("fewestRounds returns the same window, also with files that cannot be parsed", async (t) => {
  const storage = await storeWithFacts(t, 6);
  // 60 is more than one batch, and more than the 58 files that can be parsed.
  for (const maxMemories of [1, 3, 5, 12, 48, 60]) {
    const usual = await storage.readMemoriesWindow({ maxMemories });
    const quick = await storage.readMemoriesWindow({ maxMemories, fewestRounds: true });
    assert.equal(usual.memories.length, Math.min(maxMemories, 58));
    assert.deepEqual(quick.filePaths, usual.filePaths, `the same files for ${maxMemories}`);
    assert.deepEqual(quick.memories, usual.memories, `the same memories for ${maxMemories}`);
  }
});

test("fewestRounds takes one round where other window reads take twelve", async (t) => {
  const storage = await storeWithFacts(t, 71);
  const looksOf = async (maxMemories: number, fewestRounds: boolean) => {
    const { signal, looks } = countingSignal();
    await storage.readMemoriesWindow({ maxMemories, fewestRounds, abortSignal: signal });
    return looks.count;
  };
  // Four files are one round either way, which gives the looks of a read with a single round.
  const oneRound = await looksOf(4, false);
  assert.equal(await looksOf(48, true), oneRound);
  assert.ok(await looksOf(48, false) >= oneRound + 11, "a read without the option stays at 4 files a round");
});

test("a recall without the projection asks for the newest memories in the fewest rounds", async (t) => {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-window-rounds-"));
  const orchestrator = new Orchestrator(parseConfig({
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    openaiApiKey: false,
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    sharedContextEnabled: false,
    projectionRebuildEnabled: false,
  }));
  t.after(async () => {
    await orchestrator.destroy();
    await rm(memoryDir, { recursive: true, force: true });
  });
  await orchestrator.initialize();
  await orchestrator.deferredReady;
  await orchestrator.storage.writeMemory("fact", "Unrelated note about badgers.", { source: "import" });
  const { id } = await orchestrator.storage.writeMemory("fact", "Citrine bulletin opens dock 49.", { source: "import" });
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    await rm(getMemoryProjectionPath(memoryDir) + suffix, { force: true });
  }

  const windows = t.mock.method(StorageManager.prototype, "readMemoriesWindow");
  const service = new EngramAccessService(orchestrator);
  const answer = await service.recall({ query: "Citrine bulletin", sessionKey: "rounds", interactiveRecall: true });
  assert.deepEqual(answer.memoryIds, [id]);
  assert.deepEqual(windows.mock.calls.map(({ arguments: [options] }) => options?.fewestRounds), [true]);
});
