import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";

// #4031: an access-count flush read every counted file once more than the
// write needs, and all of those reads at the same moment.

async function storeWithThreeFacts(t: TestContext): Promise<{ dir: string; storage: StorageManager; memories: MemoryFile[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-access-flush-reads-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = new StorageManager(dir);
  await storage.ensureDirectories();
  for (const fact of ["the first counted fact", "the second counted fact", "the third counted fact"]) {
    await storage.writeMemory("fact", fact, { source: "test" });
  }
  const memories = await storage.readAllMemories();
  assert.equal(memories.length, 3);
  return { dir, storage, memories };
}

/** Counts the reads of each path from here on. */
function countReads(t: TestContext, storage: StorageManager): Map<string, number> {
  const read = storage.readMemoryByPath.bind(storage);
  const reads = new Map<string, number>();
  t.mock.method(storage, "readMemoryByPath", async (filePath: string) => {
    reads.set(filePath, (reads.get(filePath) ?? 0) + 1);
    return read(filePath);
  });
  return reads;
}

test("an access-count flush reads a counted file only for its write", async (t) => {
  const { storage, memories } = await storeWithThreeFacts(t);
  const reads = countReads(t, storage);

  const updated = await storage.flushAccessTracking(
    memories.map((memory, index) => ({
      memoryId: memory.frontmatter.id,
      memoryPath: memory.path,
      newCount: index + 5,
      lastAccessed: "2026-12-01T00:00:00.000Z",
    })),
  );

  assert.equal(updated, 3);
  for (const memory of memories) {
    // Two reads while the locks are taken and one before the write. A fourth was the read up front.
    const count = reads.get(memory.path) ?? 0;
    assert.ok(count >= 1 && count <= 3, `${count} reads of ${path.basename(memory.path)}`);
  }
  for (const [index, memory] of memories.entries()) {
    const written = await readFile(memory.path, "utf8");
    assert.match(written, new RegExp(`^accessCount: ${index + 5}$`, "m"));
    assert.match(written, /^lastAccessed: ['"]?2026-12-01T00:00:00\.000Z['"]?$/m);
    assert.ok(written.includes(memory.content), "the text of the memory is unchanged");
  }
});

test("an access-count flush still skips what it skipped before", async (t) => {
  const { dir, storage, memories } = await storeWithThreeFacts(t);
  const [counted, mismatched] = memories;
  const before = await readFile(mismatched.path, "utf8");
  const coldPath = path.join(dir, "cold", "facts", "2026-01-01", "fact-in-the-cold-tier.md");
  const missingPath = path.join(dir, "facts", "2026-01-01", "fact-that-is-gone.md");
  const reads = countReads(t, storage);
  const at = "2026-12-02T00:00:00.000Z";

  const updated = await storage.flushAccessTracking([
    { memoryId: counted.frontmatter.id, memoryPath: counted.path, newCount: 9, lastAccessed: at },
    { memoryId: "fact-in-the-cold-tier", memoryPath: coldPath, newCount: 1, lastAccessed: at },
    { memoryId: "fact-that-is-gone", memoryPath: missingPath, newCount: 1, lastAccessed: at },
    { memoryId: "another-id", memoryPath: mismatched.path, newCount: 1, lastAccessed: at },
  ]);

  assert.equal(updated, 1, "only the file whose id matches is counted");
  assert.match(await readFile(counted.path, "utf8"), /^accessCount: 9$/m);
  assert.equal(reads.has(coldPath), false, "a file in the cold tier is not read");
  assert.equal(await readFile(mismatched.path, "utf8"), before, "a file with another id is left as it was");
});
