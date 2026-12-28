import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { StorageManager } from "../storage.js";

/**
 * The name listing resolves files 100 at a time. It keeps one set of the
 * directory's ids to tell a legacy name from a canonical one, and that set
 * must be built once per listing, not once per 100 files.
 */
test("listing entity names copies the directory's ids once, however many batches it reads", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-entity-names-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories({ waitForEntityMigration: false });
    const firstId = await storage.writeEntity("Listed 0", "person", ["Appears in the listing."]);
    assert.equal(firstId, "person-listed-0");
    const entitiesDir = path.join(dir, "entities");
    const template = await readFile(path.join(entitiesDir, `${firstId}.md`), "utf-8");
    assert.ok(template.includes("Listed 0"));

    // 450 files are five batches.
    const count = 450;
    for (let index = 1; index < count; index += 1) {
      await writeFile(
        path.join(entitiesDir, `person-listed-${index}.md`),
        template.replaceAll("Listed 0", `Listed ${index}`),
        "utf-8",
      );
    }

    const expectedNames = Array.from({ length: count }, (_, index) => `person-listed-${index}`).sort();
    const listedIds = new Set<unknown>(expectedNames);

    // `new Set(values)` adds through `Set.prototype.add`, so a wrapped `add`
    // counts every id copied into a set while the listing runs.
    const originalAdd = Set.prototype.add;
    let idsCopied = 0;
    let names: string[];
    Set.prototype.add = function countingAdd<T>(this: Set<T>, value: T): Set<T> {
      if (listedIds.has(value)) idsCopied += 1;
      return originalAdd.call(this, value);
    };
    try {
      names = await storage.listEntityNames();
    } finally {
      Set.prototype.add = originalAdd;
    }

    assert.deepEqual(names, expectedNames);
    // The listing copies each id three times with one snapshot. Built per
    // batch, the snapshot is five copies and the total is seven.
    assert.ok(idsCopied >= count, `the wrapped add must see the ids (saw ${idsCopied})`);
    assert.ok(idsCopied < count * 5, `copied ${count} ids into sets ${idsCopied} times`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
