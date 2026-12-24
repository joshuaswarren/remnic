import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StorageManager } from "../packages/remnic-core/src/storage.js";

// A sync-conflict copy of an entity must not be re-keyed to another entity's id
// just because its stored name differs from the original's.
test("conflict copy whose name differs is parked, not renamed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-conflict-copy-"));
  const root = path.join(dir, "memory");
  const entities = path.join(root, "entities");
  await mkdir(entities, { recursive: true });
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(entities, "person-jane.md"), "# person-jane\n\n**Type:** person\n\nOriginal.\n");
  await writeFile(
    path.join(entities, "person-jane.sync-conflict-20260101-000000-ABCDEFG.md"),
    "# Alex\n\n**Type:** person\n\nConflict copy with a divergent name.\n",
  );
  const storage = new StorageManager(root);
  try {
    await storage.ensureDirectories();
    await storage.drainEntityCanonicalIdMigration();
    const files = await readdir(entities);
    assert.equal(files.includes("person-alex.md"), false, "conflict copy must not be re-keyed to person-alex");
    assert.equal(files.includes("person-jane.sync-conflict-20260101-000000-ABCDEFG.md"), true);
    const journal = JSON.parse(await readFile(path.join(root, "state", "entity-canonical-id-migration-v1.json"), "utf8"));
    assert.equal(journal.mappings["person-jane.sync-conflict-20260101-000000-ABCDEFG"], undefined);
    assert.equal(journal.blocked?.["person-jane.sync-conflict-20260101-000000-ABCDEFG"], "person-alex");
  } finally {
    await storage.drainEntityCanonicalIdMigration();
    await rm(dir, { recursive: true, force: true });
  }
});
