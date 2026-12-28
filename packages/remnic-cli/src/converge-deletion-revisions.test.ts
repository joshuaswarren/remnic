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
    // The local file must carry the storage reader's whole envelope, so a
    // non-array list is rejected before the entry parser sees it.
    await assert.rejects(readLocalDeletionRevisions(rootDir), /deletion revision metadata is invalid/);
  }, JSON.stringify({ version: 1, deletions: "none" }));
  assert.throws(() => deletionRevisionsIn({ deletions: "none" }), /deletion revisions must be an array/);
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

test("parseDeletionRevision applies the planner's path and date-range checks", () => {
  // Each of these passed the old shape-only parser and then failed the
  // planner, which stopped EVERY namespace instead of excluding this one.
  const bad: Json[] = [
    { path: "../bad", mtimeMs: 1 },
    { path: "facts/../../bad", mtimeMs: 1 },
    { path: "/abs/path.md", mtimeMs: 1 },
    { path: "facts\\a.md", mtimeMs: 1 },
    { path: "facts/a.md", mtimeMs: 1e20 },
    { path: "facts/a.md", mtimeMs: 8_640_000_000_000_001 },
  ];
  for (const entry of bad) {
    assert.throws(() => parseDeletionRevision(entry), /malformed deletion revision/, JSON.stringify(entry));
  }
  assert.deepEqual(parseDeletionRevision({ path: "facts/a.md", mtimeMs: 8_640_000_000_000_000 }), {
    path: "facts/a.md",
    mtimeMs: 8_640_000_000_000_000,
  });
  assert.throws(() => deletionRevisionsIn({ deletions: [{ path: "../bad", mtimeMs: 1 }] }), /malformed deletion revision/);
});

test("readLocalDeletionRevisions holds the local file to the storage reader's envelope", async () => {
  const invalid: string[] = [
    JSON.stringify({ version: 2, deletions: [{ path: "facts/a.md", mtimeMs: 1 }] }),
    JSON.stringify({ deletions: [{ path: "facts/a.md", mtimeMs: 1 }] }),
    JSON.stringify({ version: 1, deletions: [], extra: true }),
    JSON.stringify([{ path: "facts/a.md", mtimeMs: 1 }]),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ version: 1, deletions: null }),
  ];
  for (const metadata of invalid) {
    await withRoot(async (rootDir) => {
      await assert.rejects(readLocalDeletionRevisions(rootDir), /deletion revision metadata is invalid/, metadata);
    }, metadata);
  }
});

test("readLocalDeletionRevisions rejects an entry with an extra or a missing key", async () => {
  // The storage reader rejects these entries; the shared parser alone would
  // project the first onto {path, mtimeMs} and keep it as deletion evidence.
  const entries: string[] = [
    JSON.stringify({ path: "facts/a.md", mtimeMs: 1, extra: true }),
    JSON.stringify({ path: "facts/a.md" }),
    JSON.stringify({ mtimeMs: 1 }),
    JSON.stringify("facts/a.md"),
  ];
  for (const entry of entries) {
    await withRoot(async (rootDir) => {
      await assert.rejects(readLocalDeletionRevisions(rootDir), /deletion revision metadata is invalid/, entry);
    }, `{"version":1,"deletions":[${entry}]}`);
  }
  // The peer parser keeps accepting an extra field, as before.
  assert.deepEqual(parseDeletionRevision({ path: "facts/a.md", mtimeMs: 1, extra: true }), { path: "facts/a.md", mtimeMs: 1 });
});

test("readLocalDeletionRevisions rejects two spellings of one path identity", async () => {
  await withRoot(
    async (rootDir) => {
      await assert.rejects(readLocalDeletionRevisions(rootDir), /duplicate path/);
    },
    JSON.stringify({
      version: 1,
      deletions: [
        { path: "facts/Cafe\u0301.md", mtimeMs: 1 },
        { path: "facts/caf\u00e9.md", mtimeMs: 2 },
      ],
    })
  );
  await withRoot(
    async (rootDir) => {
      await assert.rejects(readLocalDeletionRevisions(rootDir), /duplicate path/);
    },
    JSON.stringify({
      version: 1,
      deletions: [
        { path: "facts/A.md", mtimeMs: 1 },
        { path: "facts/a.md", mtimeMs: 2 },
      ],
    })
  );
});
