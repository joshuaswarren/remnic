import assert from "node:assert/strict";
import { readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { withTempDir } from "../testing/tmp-dir.js";
import { PROJECTION_TEMP_MAX_AGE_MS, sweepStaleProjectionTemps } from "./projection-temp-files.js";

function backdate(file: string) {
  const old = new Date(Date.now() - PROJECTION_TEMP_MAX_AGE_MS - 60_000);
  return utimes(file, old, old);
}

test("a fresh WAL protects the rest of its staged projection", async () => {
  await withTempDir(async (directory) => {
    const output = path.join(directory, "memory-projection.sqlite");
    const staged = `${output}.tmp-live`;
    const writer = openBetterSqlite3(staged);
    try {
      assert.equal(writer.pragma("journal_mode = WAL", { simple: true }), "wal");
      writer.pragma("wal_autocheckpoint = 0");
      writer.exec("CREATE TABLE staged_rows (id TEXT); INSERT INTO staged_rows VALUES ('new-row');");
      await backdate(staged);
      await backdate(`${staged}-shm`);

      await sweepStaleProjectionTemps(output);

      const basename = path.basename(staged);
      assert.deepEqual((await readdir(directory)).sort(), [basename, `${basename}-shm`, `${basename}-wal`]);
      const reader = openBetterSqlite3(staged, { readonly: true, fileMustExist: true });
      try {
        assert.deepEqual(reader.prepare("SELECT id FROM staged_rows").pluck().all(), ["new-row"]);
      } finally {
        reader.close();
      }
    } finally {
      writer.close();
    }
  });
});

test("the sweep removes stale families and orphan sidecars but never the live projection", async () => {
  await withTempDir(async (directory) => {
    const output = path.join(directory, "memory-projection.sqlite");
    for (const file of [
      output, `${output}-wal`, `${output}-shm`,
      `${output}.tmp-stale`, `${output}.tmp-stale-wal`, `${output}.tmp-orphan-shm`,
    ]) {
      await writeFile(file, "fixture");
      await backdate(file);
    }
    const staged = `${output}.tmp-current`;
    await writeFile(staged, "fixture");
    await writeFile(`${staged}-journal`, "fixture");
    await backdate(`${staged}-journal`);

    await sweepStaleProjectionTemps(output);

    const basename = path.basename(output);
    assert.deepEqual((await readdir(directory)).sort(), [
      basename, `${basename}-shm`, `${basename}-wal`,
      `${basename}.tmp-current`, `${basename}.tmp-current-journal`,
    ]);
  });
});
