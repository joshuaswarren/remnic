/**
 * COS-825 follow-up — a full re-scan reuses unchanged records.
 *
 * Validation (serveHotMemoriesValidated) promotes an entry only when EVERY
 * path still matches its stat stamp. When it cannot (peer bump after a local
 * write unvouches the written path, out-of-band edit, add, delete), the scan
 * now consults the previous stamped entry: a record whose file still matches
 * the stamp under which its bytes were read is reused as-is, so the unchanged
 * corpus keeps ONE resident copy across re-scans instead of a second full
 * copy while the old entry is still cached/served.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { clearMemoryCache } from "./memory-cache.js";
import { bumpMemoryCorpusVersionForDir } from "./memory-corpus-version.js";
import { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";

async function withDir(run: (memoryDir: string, storage: StorageManager) => Promise<void>) {
  const memoryDir = await mkdtemp(path.join(tmpdir(), "remnic-hot-reuse-"));
  clearMemoryCache();
  try {
    const storage = new StorageManager(memoryDir);
    await storage.ensureDirectories();
    await run(memoryDir, storage);
  } finally {
    clearMemoryCache();
    await rm(memoryDir, { recursive: true, force: true });
  }
}

async function editOutOfBand(memoryPath: string, from: string, to: string): Promise<void> {
  await writeFile(memoryPath, (await readFile(memoryPath, "utf8")).replace(from, to));
  await utimes(memoryPath, new Date(), new Date());
}

function findByContent(memories: MemoryFile[], needle: string): MemoryFile {
  const hit = memories.find((m) => m.content.includes(needle));
  if (!hit) throw new Error(`no memory containing ${needle}`);
  return hit;
}

test("a re-scan after one out-of-band edit re-parses only that file", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha reuse fact", { source: "test" });
    await storage.writeMemory("fact", "bravo reuse fact", { source: "test" });
    const first = await storage.readAllMemories();
    const alphaBefore = findByContent(first, "alpha reuse fact");
    const bravoBefore = findByContent(first, "bravo reuse fact");

    await editOutOfBand(alphaBefore.path, "alpha", "OMEGA");
    bumpMemoryCorpusVersionForDir(storage.dir);

    const second = await storage.readAllMemories();
    const alphaAfter = findByContent(second, "OMEGA");
    const bravoAfter = findByContent(second, "bravo reuse fact");
    assert.notEqual(alphaAfter, alphaBefore, "the edited file is re-read and re-parsed");
    assert.strictEqual(bravoAfter, bravoBefore, "unchanged files reuse the previous record object");
    assert.equal(second.length, 2);
  });
});

test("a peer bump after a local write reuses the records the write did not touch", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha local fact", { source: "test" });
    await storage.writeMemory("fact", "bravo local fact", { source: "test" });
    const first = await storage.readAllMemories();
    const bravoBefore = findByContent(first, "bravo local fact");
    const alphaBefore = findByContent(first, "alpha local fact");

    // Local write: patches the entry in place, unvouches only the written path.
    await storage.writeMemory("fact", "charlie local fact", { source: "test" });
    // Peer churn on top: the entry can no longer promote (the written path has
    // no stamp), so the next read full-scans — reusing everything else.
    bumpMemoryCorpusVersionForDir(storage.dir);
    const second = await storage.readAllMemories();

    assert.strictEqual(findByContent(second, "bravo local fact"), bravoBefore, "untouched record reused");
    assert.strictEqual(findByContent(second, "alpha local fact"), alphaBefore, "untouched record reused");
    assert.ok(
      second.some((m) => m.content.includes("charlie local fact")),
      "the write is visible"
    );
    assert.equal(second.length, 3);
  });
});

test("cached results stay deep-equal to an uncached read", async () => {
  await withDir(async (_memoryDir, storage) => {
    await storage.writeMemory("fact", "alpha equal fact", { source: "test" });
    await storage.writeMemory("fact", "bravo equal fact", { source: "test" });
    await storage.readAllMemories();

    const target = findByContent(await storage.readAllMemories(), "alpha equal fact").path;
    await editOutOfBand(target, "alpha", "OMEGA");
    bumpMemoryCorpusVersionForDir(storage.dir);
    const cached = await storage.readAllMemories();
    // retainRaw:false bypasses the shared cache entirely — the uncached truth.
    const uncached = await storage.readAllMemories({ retainRaw: false });

    const byPath = (memories: MemoryFile[]) => [...memories].sort((a, b) => a.path.localeCompare(b.path));
    assert.deepStrictEqual(byPath(cached), byPath(uncached));
    assert.ok(
      cached.some((m) => m.content.includes("OMEGA")),
      "the edit is served"
    );
  });
});
