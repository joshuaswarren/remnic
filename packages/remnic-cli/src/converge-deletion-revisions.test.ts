import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  deletionRevisionsIn,
  parseDeletionRevision,
  readLocalDeletionRevisions,
  type Json,
} from "./converge-deletion-revisions.js";

async function withRoot(run: (rootDir: string) => Promise<void>, metadata?: string): Promise<void> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "remnic-deletion-revisions-"));
  try {
    if (metadata !== undefined) {
      await fs.mkdir(path.join(rootDir, ".offline-sync"), { recursive: true });
      await fs.writeFile(path.join(rootDir, ".offline-sync", "deletion-revisions.v1.json"), metadata);
    }
    await run(rootDir);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

test("readLocalDeletionRevisions returns an empty map for a daemon that never deleted", async () => {
  await withRoot(async (rootDir) => {
    assert.deepEqual(await readLocalDeletionRevisions(rootDir), new Map());
  });
});

test("readLocalDeletionRevisions maps every recorded path to its deletion time", async () => {
  await withRoot(
    async (rootDir) => {
      assert.deepEqual(
        await readLocalDeletionRevisions(rootDir),
        new Map([
          ["facts/2026-12-01/expired.md", 1700000000000],
          ["facts/2026-12-02/purged.md", 1700000001000],
        ])
      );
    },
    JSON.stringify({
      version: 1,
      deletions: [
        { path: "facts/2026-12-01/expired.md", mtimeMs: 1700000000000 },
        { path: "facts/2026-12-02/purged.md", mtimeMs: 1700000001000 },
      ],
    })
  );
});

test("readLocalDeletionRevisions fails on a corrupt file instead of guessing", async () => {
  await withRoot(async (rootDir) => {
    await assert.rejects(readLocalDeletionRevisions(rootDir), SyntaxError);
  }, "{ not json");
  await withRoot(async (rootDir) => {
    await assert.rejects(readLocalDeletionRevisions(rootDir), /malformed deletion revision: path must be/);
  }, JSON.stringify({ version: 1, deletions: [{ path: "facts/a.md", mtimeMs: 1 }, { path: "", mtimeMs: 2 }] }));
  await withRoot(async (rootDir) => {
    await assert.rejects(readLocalDeletionRevisions(rootDir), /deletion revisions must be an array/);
  }, JSON.stringify({ version: 1, deletions: "none" }));
});

test("deletionRevisionsIn reads no evidence from a document that carries no list", () => {
  // A peer on an older daemon: the snapshot has no `deletions` at all.
  assert.deepEqual(deletionRevisionsIn({ files: [] }), []);
  assert.deepEqual(deletionRevisionsIn({ deletions: [] }), []);
  assert.deepEqual(deletionRevisionsIn({ deletions: null }), []);
  assert.deepEqual(deletionRevisionsIn(null), []);
  assert.deepEqual(deletionRevisionsIn([]), []);
});

test("parseDeletionRevision rejects shapes a plan could misread", () => {
  const bad: Json[] = [
    null,
    "facts/a.md",
    { path: "", mtimeMs: 1 },
    { path: 7, mtimeMs: 1 },
    { path: "facts/a.md", mtimeMs: "1" },
    { path: "facts/a.md", mtimeMs: null },
    { path: "facts/a.md" },
    { path: "facts/a.md", mtimeMs: -1 },
  ];
  for (const entry of bad) {
    assert.throws(() => parseDeletionRevision(entry), /malformed deletion revision/, JSON.stringify(entry));
  }
  assert.deepEqual(parseDeletionRevision({ path: "facts/a.md", mtimeMs: 0, extra: true }), {
    path: "facts/a.md",
    mtimeMs: 0,
  });
});
