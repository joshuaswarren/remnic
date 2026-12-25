import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { StorageManager } from "../storage.js";
import { pruneStampedBackups } from "./backup-retention.js";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "remnic-backup-retention-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function backup(root: string, stamp: string): Promise<string> {
  const file = path.join(root, stamp, "state", "memory-projection.sqlite");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, stamp);
  return file;
}

const stamps = ["20260101T000000Z", "20260102T000000Z", "20260103T000000Z", "20260104T000000Z"];

test("only the newest backups stay, and nothing that is not a backup is touched", async (t) => {
  const base = await tempDir(t);
  const root = path.join(base, "backups");
  // The last one is a further backup from the same second.
  for (const stamp of [...stamps, "20260104T000000Z-1"]) await backup(root, stamp);
  await mkdir(path.join(root, "my-notes"));
  await writeFile(path.join(root, "20260101T000000Z.txt"), "a file, not a backup folder");
  const outside = path.join(base, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "keep.md"), "x");
  await symlink(outside, path.join(root, "20250101T000000Z"));

  assert.equal(await pruneStampedBackups(root, 2), 3);
  assert.deepEqual((await readdir(root)).sort(), ["20250101T000000Z", "20260101T000000Z.txt", "20260104T000000Z", "20260104T000000Z-1", "my-notes"]);
  assert.deepEqual(await readdir(outside), ["keep.md"]);
  assert.equal(await pruneStampedBackups(root, 2), 0);
});

test("the backup just written stays even when the clock went back", async (t) => {
  const root = await tempDir(t);
  for (const stamp of stamps) await backup(root, stamp);
  const current = await backup(root, "20200101T000000Z");
  assert.equal(await pruneStampedBackups(root, 2, current), 2);
  assert.deepEqual((await readdir(root)).sort(), ["20200101T000000Z", "20260103T000000Z", "20260104T000000Z"]);
});

test("a linked backup folder is left alone, so it cannot lead to ledger backups", async (t) => {
  const base = await tempDir(t);
  const ledgers = path.join(base, "memory-lifecycle-ledger");
  for (const stamp of stamps) await backup(ledgers, stamp);
  const linked = path.join(base, "memory-projection");
  await symlink(ledgers, linked);
  assert.equal(await pruneStampedBackups(linked, 1), 0);
  assert.equal((await readdir(ledgers)).length, stamps.length);
});

test("a missing backup folder is not an error", async (t) => {
  assert.equal(await pruneStampedBackups(path.join(await tempDir(t), "none"), 5), 0);
});

test("repeated projection rebuilds keep five old copies, and leave lifecycle ledger backups alone", async (t) => {
  const memoryDir = await tempDir(t);
  const storage = new StorageManager(memoryDir);
  await storage.ensureDirectories();
  await storage.writeMemory("fact", "retention payload", { source: "test" });
  const ledgers = path.join(memoryDir, "archive", "memory-lifecycle-ledger");
  for (let day = 1; day <= 8; day++) await backup(ledgers, `2026010${day}T000000Z`);
  let last: string | undefined;
  for (let day = 1; day <= 8; day++) {
    const result = await rebuildMemoryProjection({ memoryDir, storage, dryRun: false, now: new Date(Date.UTC(2026, 1, day)) });
    last = result.backupPath;
  }
  assert.deepEqual(
    (await readdir(path.join(memoryDir, "archive", "memory-projection"))).sort(),
    [4, 5, 6, 7, 8].map((day) => `2026020${day}T000000Z`),
  );
  assert.ok(last?.includes("20260208T000000Z"), "the returned backup still exists");
  assert.equal((await readdir(ledgers)).length, 8);
});
