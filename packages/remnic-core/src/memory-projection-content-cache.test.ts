import assert from "node:assert/strict";
import { renameSync, statSync, utimesSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  clearLowercasedFileCache,
  lowercasedFileCacheStats,
  lowercasedMemoryFileContent,
} from "./memory-projection-content-cache.js";
import { readProjectedMemoryBrowse } from "./memory-projection-store.js";
import { rebuildMemoryProjection } from "./maintenance/rebuild-memory-projection.js";
import { StorageManager } from "./storage.js";

const SERIAL = { concurrency: false } as const;

/** Body whose needle sits past the 180-char projection preview, so a query
 * for it can only match through the per-row file read. */
function bodyWithNeedle(needle: string): string {
  return `${"filler ".repeat(80)}${needle}${" tail".repeat(40)}`;
}

test(
  "query browse serves repeat passes from the content cache and re-reads a rewritten file",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-cache-"));
    try {
      const storage = new StorageManager(dir);
      const needle = await storage.writeMemory("fact", bodyWithNeedle("needleterm"), {
        source: "test",
      });
      const needleId = needle.id;
      for (let i = 0; i < 5; i += 1) {
        await storage.writeMemory("fact", `ordinary body ${i} ${"filler ".repeat(60)}`, {
          source: "test",
        });
      }
      await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });

      clearLowercasedFileCache();
      const options = { limit: 10, offset: 0, query: "needleterm" };

      // Cold pass: every row's projected fields miss, so every file is read.
      const cold = readProjectedMemoryBrowse(dir, options);
      assert.equal(cold?.total, 1);
      assert.equal(cold?.memories[0]?.id, needleId);
      const coldReads = lowercasedFileCacheStats().diskReads;
      assert.equal(coldReads, 6, "cold pass reads every candidate file once");

      // Warm pass: identical results, zero additional disk reads.
      const warm = readProjectedMemoryBrowse(dir, options);
      assert.equal(warm?.total, 1);
      assert.equal(warm?.memories[0]?.id, needleId);
      assert.equal(lowercasedFileCacheStats().diskReads, coldReads, "warm pass reads nothing");

      // A rewrite (new mtime/size) invalidates only that file's entry.
      assert.ok(needle.memory);
      await writeFile(needle.memory.path, "replacement body with no matching term", "utf-8");
      const rewritten = readProjectedMemoryBrowse(dir, options);
      assert.equal(rewritten?.total, 0);
      assert.equal(
        lowercasedFileCacheStats().diskReads,
        coldReads + 1,
        "only the rewritten file is re-read",
      );
    } finally {
      clearLowercasedFileCache();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "content cache verdicts match across cold and warm passes over the same corpus",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-cache-parity-"));
    try {
      const storage = new StorageManager(dir);
      for (let i = 0; i < 8; i += 1) {
        const body =
          i === 2
            ? bodyWithNeedle("needleterm")
            : i === 5
              ? bodyWithNeedle("othertoken")
              : `plain ${i} ${"filler ".repeat(40)}`;
        await storage.writeMemory("fact", body, { source: "test" });
      }
      await rebuildMemoryProjection({ memoryDir: dir, storage, dryRun: false });

      clearLowercasedFileCache();
      for (const needle of ["needleterm", "othertoken", "absenttoken"]) {
        const options = { limit: 20, offset: 0, query: needle };
        const first = readProjectedMemoryBrowse(dir, options);
        const second = readProjectedMemoryBrowse(dir, options);
        assert.equal(
          second?.total,
          first?.total,
          `warm pass must return the cold pass's total for ${needle}`,
        );
        assert.deepEqual(
          second?.memories.map((m) => m.id),
          first?.memories.map((m) => m.id),
        );
      }
    } finally {
      clearLowercasedFileCache();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a same-size same-mtime replacement does not serve the stale body",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-proj-cache-ident-"));
    try {
      const file = path.join(dir, "memory.md");
      const bodyA = "AAAA same-length body one  ";
      const bodyB = "BBBB same-length body two  ";
      assert.equal(bodyA.length, bodyB.length);

      // Pin an exactly float64-representable mtime so both files share the
      // same mtimeNs — the old (mtimeNs, size) key would collide here.
      const pinned = 1700000000.5;
      await writeFile(file, bodyA, "utf-8");
      utimesSync(file, pinned, pinned);
      const statA = statSync(file, { bigint: true });

      clearLowercasedFileCache();
      assert.equal(lowercasedMemoryFileContent(file), bodyA.toLowerCase());
      const readsAfterCold = lowercasedFileCacheStats().diskReads;

      // Replace via rename-over: different inode, forged-identical mtime.
      const tmp = path.join(dir, "replacement.md");
      await writeFile(tmp, bodyB, "utf-8");
      utimesSync(tmp, pinned, pinned);
      renameSync(tmp, file);
      const statB = statSync(file, { bigint: true });
      assert.equal(statB.mtimeNs, statA.mtimeNs, "replacement must share mtimeNs");
      assert.equal(Number(statB.size), bodyA.length, "replacement must share size");
      assert.notEqual(statB.ino, statA.ino, "rename-over must change the inode");

      const served = lowercasedMemoryFileContent(file);
      assert.equal(served, bodyB.toLowerCase(), "cache must not serve the old body");
      assert.ok(
        lowercasedFileCacheStats().diskReads > readsAfterCold,
        "the replacement must be re-read",
      );
    } finally {
      clearLowercasedFileCache();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
