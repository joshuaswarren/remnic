/**
 * Tests for readStoreFileBuffer's resolved-roots cache: the constant
 * realpath(root)/realpath(entities) are computed once per memoryDir and
 * revalidated by lstat dev/ino, so a replaced entities dir (rename/symlink
 * swap, #3207) invalidates the cache instead of serving a stale realpath.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readStoreFileBuffer } from "./entity-file-read.js";

function withStore(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-entity-read-"));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("reads a plain entity file through the entities root", async () => {
  await withStore(async (dir) => {
    const entities = path.join(dir, "entities");
    mkdirSync(entities);
    writeFileSync(path.join(entities, "a.md"), "hello a");
    const buf = await readStoreFileBuffer(path.join(entities, "a.md"), dir);
    assert.equal(buf.toString("utf8"), "hello a");
  });
});

test("a path outside entities reads directly without requiring the entities dir", async () => {
  await withStore(async (dir) => {
    writeFileSync(path.join(dir, "state.json"), "{}");
    const buf = await readStoreFileBuffer(path.join(dir, "state.json"), dir);
    assert.equal(buf.toString("utf8"), "{}");
  });
});

test("a replaced entities dir invalidates the cached realpath", async () => {
  await withStore(async (dir) => {
    const entities = path.join(dir, "entities");
    mkdirSync(entities);
    writeFileSync(path.join(entities, "a.md"), "old");
    assert.equal((await readStoreFileBuffer(path.join(entities, "a.md"), dir)).toString(), "old");
    // Replace the entities dir with a different real dir (dev/ino changes;
    // a symlink swap is refused by the parent walk — see the next test).
    const fresh = path.join(dir, "fresh");
    mkdirSync(fresh);
    writeFileSync(path.join(fresh, "b.md"), "new");
    renameSync(entities, path.join(dir, "entities-old"));
    renameSync(fresh, entities);
    const buf = await readStoreFileBuffer(path.join(entities, "b.md"), dir);
    assert.equal(buf.toString(), "new");
  });
});

test("a symlinked entities dir is refused, not followed", async () => {
  await withStore(async (dir) => {
    const entities = path.join(dir, "entities");
    const other = path.join(dir, "other");
    mkdirSync(entities);
    mkdirSync(other);
    writeFileSync(path.join(entities, "a.md"), "old");
    writeFileSync(path.join(other, "b.md"), "new");
    await readStoreFileBuffer(path.join(entities, "a.md"), dir);
    renameSync(entities, path.join(dir, "entities-old"));
    symlinkSync(other, entities);
    await assert.rejects(
      readStoreFileBuffer(path.join(entities, "b.md"), dir),
      /Refusing unsafe entity directory/,
    );
  });
});

test("a planted symlink target is refused", async () => {
  await withStore(async (dir) => {
    const entities = path.join(dir, "entities");
    mkdirSync(entities);
    writeFileSync(path.join(dir, "secret.md"), "secret");
    symlinkSync(path.join(dir, "secret.md"), path.join(entities, "link.md"));
    await assert.rejects(readStoreFileBuffer(path.join(entities, "link.md"), dir), /unsafe|ELOOP/);
    assert.equal(readFileSync(path.join(dir, "secret.md"), "utf8"), "secret");
  });
});
