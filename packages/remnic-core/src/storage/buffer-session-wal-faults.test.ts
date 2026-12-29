/**
 * The extraction buffer's WAL store after faults: a process that died without
 * closing the store, a WAL file cut short, a writer that died inside a
 * transaction, and a write lock that another process keeps.
 *
 * A save that returned survives the death of its process. A save that was cut
 * off is dropped whole. A save that cannot get the lock rejects, so the caller
 * still holds the turns.
 */
import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, readdir, readFile, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { runSqlInSecondProcess } from "../testing/second-sqlite-process.js";
import { withTempDir } from "../testing/tmp-dir.js";
import type { BufferEntryState, BufferTurn } from "../types.js";
import { BufferSessionWal, type BufferSessionWalCrypto, WAL_DB_NAME } from "./buffer-session-wal.js";

const plaintext: BufferSessionWalCrypto = {
  seal: (content) => Buffer.from(content),
  open: (blob) => Buffer.from(blob),
};

const io = {
  read: (filePath: string) => readFile(filePath, "utf8"),
  async write(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  },
  async append(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, content);
  },
};

const open = (stateDir: string) => BufferSessionWal.open(stateDir, io, plaintext);
const dbFile = (stateDir: string) => path.join(stateDir, "buffer", WAL_DB_NAME);

function turn(content: string, sessionKey: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-12-20T00:00:00.000Z", sessionKey };
}

function entry(turns: BufferTurn[]): BufferEntryState {
  return { turns, lastExtractionAt: null, extractionCount: 1 };
}

/** The turns of every session as a fresh process finds them. */
async function reopened(stateDir: string): Promise<Record<string, string[]>> {
  const state = await open(stateDir).load();
  return Object.fromEntries(
    Object.entries(state.entries ?? {}).map(([key, value]) => [key, value.turns.map((saved) => saved.content)]),
  );
}

/**
 * Three saves through a store that is never closed: a new session, one more
 * turn for it, and a second session. `walBytes` is the size of the WAL after
 * each save.
 */
async function saveThree(stateDir: string): Promise<{ wal: BufferSessionWal; alpha: BufferTurn[]; walBytes: number[] }> {
  const wal = open(stateDir);
  const walBytes: number[] = [];
  const saved = async () => walBytes.push((await stat(`${dbFile(stateDir)}-wal`)).size);
  const alpha = [turn("a1", "pi:alpha"), turn("a2", "pi:alpha")];
  await wal.save("pi:alpha", entry(alpha));
  await saved();
  alpha.push(turn("a3", "pi:alpha"));
  await wal.save("pi:alpha", entry(alpha));
  await saved();
  await wal.save("pi:beta", entry([turn("b1", "pi:beta")]));
  await saved();
  return { wal, alpha, walBytes };
}

/**
 * What the disk holds when the owner of `stateDir` dies now: its files as they
 * are, because a dead process closes nothing. `-shm` is memory shared between
 * processes and may or may not outlive them.
 */
async function afterDeath(stateDir: string, run: (deadDir: string) => Promise<void>, keepShm = true): Promise<void> {
  await withTempDir(async (deadDir) => {
    await mkdir(path.join(deadDir, "buffer"));
    for (const name of await readdir(path.join(stateDir, "buffer"))) {
      if (!keepShm && name.endsWith("-shm")) continue;
      await copyFile(path.join(stateDir, "buffer", name), path.join(deadDir, "buffer", name));
    }
    await run(deadDir);
  }, "remnic-wal-dead-");
}

test("every save that returned survives the death of its process", async () => {
  await withTempDir(async (stateDir) => {
    await saveThree(stateDir);
    for (const keepShm of [true, false]) {
      await afterDeath(stateDir, async (deadDir) => {
        assert.deepEqual(await reopened(deadDir), { "pi:alpha": ["a1", "a2", "a3"], "pi:beta": ["b1"] });
      }, keepShm);
    }
  }, "remnic-wal-faults-");
});

test("a WAL cut short drops the unfinished save whole, keeps the saves before it, and takes new saves", async () => {
  await withTempDir(async (stateDir) => {
    const { walBytes } = await saveThree(stateDir);
    const [, beforeLast = 0, full = 0] = walBytes;
    assert.ok(full > beforeLast && beforeLast > 0, "each save grew the WAL");
    // One byte short of complete, and cut in the middle of the last save.
    for (const size of [full - 1, beforeLast + Math.floor((full - beforeLast) / 2)]) {
      await afterDeath(stateDir, async (deadDir) => {
        await truncate(`${dbFile(deadDir)}-wal`, size);
        assert.deepEqual(await reopened(deadDir), { "pi:alpha": ["a1", "a2", "a3"] });

        await open(deadDir).save("pi:beta", entry([turn("b1", "pi:beta")]));
        assert.deepEqual(await reopened(deadDir), { "pi:alpha": ["a1", "a2", "a3"], "pi:beta": ["b1"] });
      });
    }
  }, "remnic-wal-faults-");
});

test("rows of a writer that died inside a transaction never appear", async () => {
  await withTempDir(async (stateDir) => {
    const { wal } = await saveThree(stateDir);
    const writer = await runSqlInSecondProcess(
      dbFile(stateDir),
      "BEGIN; INSERT INTO sessions (key, updated_ms, rev, body) VALUES ('pi:ghost', 1, 999999, x'7b7d'); DELETE FROM sessions WHERE key = 'pi:alpha';",
    );
    await writer.kill();

    const expected = { "pi:alpha": ["a1", "a2", "a3"], "pi:beta": ["b1"] };
    assert.deepEqual(await reopened(stateDir), expected);
    assert.deepEqual(Object.keys((await wal.load()).entries ?? {}).sort(), Object.keys(expected), "the store that was open all along agrees");
  }, "remnic-wal-faults-");
});

test("a save that cannot get the write lock rejects, reads still answer, and the retry loses no turn", async () => {
  await withTempDir(async (stateDir) => {
    const { wal, alpha } = await saveThree(stateDir);
    alpha.push(turn("a4", "pi:alpha"));
    const holder = await runSqlInSecondProcess(dbFile(stateDir), "BEGIN IMMEDIATE");
    try {
      await assert.rejects(wal.save("pi:alpha", entry(alpha)), { code: "SQLITE_BUSY" });
      assert.deepEqual((await wal.load()).entries?.["pi:alpha"]?.turns.map((saved) => saved.content), ["a1", "a2", "a3"]);
    } finally {
      await holder.release();
    }

    assert.deepEqual(await wal.save("pi:alpha", entry(alpha)), { status: "saved" });
    assert.deepEqual(await reopened(stateDir), { "pi:alpha": ["a1", "a2", "a3", "a4"], "pi:beta": ["b1"] });
  }, "remnic-wal-faults-");
});
