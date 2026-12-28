/**
 * What settling the journal does to a projection that other connections use.
 *
 * A rebuild settles it right after it has read the memories, while the daemon
 * and a second process go on with their work. A settle that removed or emptied
 * the `-wal` and `-shm` of a file in use would split its users (#3978): each
 * sees its own commits, and one side's are gone when the last one closes.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { getMemoryProjectionPath, initializeMemoryProjectionDb } from "../memory-projection-store.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { runSqlInSecondProcess } from "../testing/second-sqlite-process.js";
import { withTempDir } from "../testing/tmp-dir.js";
import { settleProjectionJournal } from "./projection-journal.js";

const INSERT = "INSERT INTO meta(key, value) VALUES";
const KEYS_SQL = "SELECT key FROM meta WHERE key LIKE 'from-%' ORDER BY key";
const ALL_KEYS = ["from-daemon-1", "from-daemon-2", "from-worker-1", "from-worker-2"];

test("settling a projection that is in use loses no commit of either process", async () => {
  await withTempDir(async (memoryDir) => {
    const dbPath = getMemoryProjectionPath(memoryDir);
    await mkdir(path.dirname(dbPath), { recursive: true });
    const setup = openBetterSqlite3(dbPath);
    setup.pragma("journal_mode = WAL");
    initializeMemoryProjectionDb(setup);
    setup.close();

    // Stays open the whole time. Without a transaction of its own, so each read sees what is committed by then.
    const reader = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(reader.prepare(KEYS_SQL).pluck().all(), []);

      await settleProjectionJournal(dbPath);

      for (const round of [1, 2]) {
        const daemon = openBetterSqlite3(dbPath, { fileMustExist: true });
        daemon.exec(`${INSERT} ('from-daemon-${round}', 'committed')`);
        daemon.close();
        const worker = await runSqlInSecondProcess(dbPath, `${INSERT} ('from-worker-${round}', 'committed')`);
        await worker.release();
      }
      assert.deepEqual(reader.prepare(KEYS_SQL).pluck().all(), ALL_KEYS, "the reader from before the settle sees every commit");
    } finally {
      reader.close();
    }

    const after = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(after.prepare(KEYS_SQL).pluck().all(), ALL_KEYS, "nothing is lost once every connection is closed");
      assert.equal(after.pragma("integrity_check", { simple: true }), "ok");
    } finally {
      after.close();
    }
  }, "remnic-projection-journal-");
});
