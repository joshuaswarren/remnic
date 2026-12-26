/**
 * Publishing a rebuilt projection into the live file (#3978).
 *
 * Every case starts from what other connections are doing at that moment. The
 * live file must hold one whole build afterwards, the old one or the new one,
 * and a publish that says it is done must have happened.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, statSync, writeSync } from "node:fs";
import { mkdir, readFile, readdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { readProjectedMemoryStatesInSlices } from "../memory-projection-batch.js";
import { readProjectionBuildId } from "../memory-projection-stamp.js";
import { getMemoryProjectionPath, openProjectionReadonly } from "../memory-projection-store.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { runSqlInSecondProcess } from "../testing/second-sqlite-process.js";
import { withTempDir } from "../testing/tmp-dir.js";
import {
  backUpAndPublishProjection,
  backupLiveProjection,
  projectionPublishTiming,
  publishProjection,
} from "./projection-publish.js";
import { readPublishedProjectionBuildId } from "./projection-support.js";
import { rebuildMemoryProjection } from "./rebuild-memory-projection.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

interface BuildOptions {
  rows?: number;
  mode?: "delete" | "wal";
  pageSize?: number;
}

/** A small database in the shape a publish looks at: a build id, and rows that all carry the build's name. */
function build(
  file: string,
  name: string,
  { rows = 200, mode = "delete", pageSize = 4096 }: BuildOptions = {}
): string {
  const db = openBetterSqlite3(file);
  try {
    db.pragma(`page_size = ${pageSize}`);
    db.pragma(`journal_mode = ${mode}`);
    db.exec(
      "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE item(id INTEGER PRIMARY KEY, build TEXT, pad TEXT)"
    );
    db.prepare("INSERT INTO meta VALUES ('buildId', ?)").run(name);
    const insert = db.prepare("INSERT INTO item(build, pad) VALUES (?, hex(randomblob(200)))");
    db.transaction(() => {
      for (let i = 0; i < rows; i += 1) insert.run(name);
    })();
  } finally {
    db.close();
  }
  return file;
}

/** Which builds the rows of a file are from, and whether SQLite finds it whole. */
function content(file: string) {
  const db = openBetterSqlite3(file, { readonly: true, fileMustExist: true });
  try {
    return {
      id: readProjectionBuildId(db),
      builds: db.prepare("SELECT DISTINCT build FROM item").pluck().all(),
      integrity: db.pragma("integrity_check", { simple: true }),
    };
  } finally {
    db.close();
  }
}

const whole = (name: string) => ({ id: name, builds: [name], integrity: "ok" });

interface Looks {
  beforeTry?: () => void;
  beforeStep?: () => void;
}

/** Tells when the publish looks at its cancel signal, which it does before every try and before every step of a copy. */
function watch({ beforeTry, beforeStep }: Looks): AbortController {
  const cancel = new AbortController();
  const { signal } = cancel;
  const check = signal.throwIfAborted.bind(signal);
  signal.throwIfAborted = () => {
    beforeStep?.();
    check();
  };
  if (beforeTry) {
    Object.defineProperty(signal, "aborted", {
      get() {
        beforeTry();
        return signal.reason !== undefined;
      },
    });
  }
  return cancel;
}

/**
 * A signal, and a promise that settles at the third look at it. By then a
 * publish has its lock and one try behind it, or two tries for the lock. A
 * backup has two tries behind it.
 */
function afterFailedTry() {
  const { promise, resolve } = Promise.withResolvers<string>();
  let looks = 0;
  const { signal } = watch({
    beforeTry() {
      looks += 1;
      if (looks === 3) resolve("still trying");
    },
  });
  return { signal, tryFailed: promise };
}

/** Another process that is publishing: it has the publish lock until it is released or killed. */
async function otherPublisher(live: string) {
  await writeFile(`${live}-publish-lock`, "", { flag: "a" });
  return runSqlInSecondProcess(`${live}-publish-lock`, "BEGIN IMMEDIATE");
}

/** For the rest of the test, a publish gives up after `waitMs`. */
function giveUpAfter(t: TestContext, waitMs: number): void {
  const before = projectionPublishTiming.waitMs;
  t.after(() => {
    projectionPublishTiming.waitMs = before;
  });
  projectionPublishTiming.waitMs = waitMs;
}

async function withFiles(run: (files: { live: string; staged: string; dir: string }) => Promise<void>): Promise<void> {
  await withTempDir(
    (dir) => run({ dir, live: path.join(dir, "live.sqlite"), staged: path.join(dir, "staged.sqlite") }),
    "remnic-projection-publish-"
  );
}

test("a publish goes into the same file and leaves it in WAL mode with nothing left to fold in", async () => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    const { ino } = statSync(live);
    const open = openBetterSqlite3(live);
    try {
      // It has read, so it keeps the `-wal` in use and no close folds the pages in by the way.
      assert.equal(readProjectionBuildId(open), "old");
      await publishProjection(build(staged, "new"), live);
      assert.equal(statSync(live).ino, ino, "the file was not replaced");
      assert.equal(readProjectionBuildId(open), "new", "a connection from before the publish reads the new build");
      assert.equal(open.pragma("journal_mode", { simple: true }), "wal");
      assert.equal((await stat(`${live}-wal`)).size, 0, "no later writer has to move the published pages");
    } finally {
      open.close();
    }
    assert.deepEqual(content(live), whole("new"));
  });
});

test("a publish without a live file creates it and removes side files of a deleted one", async () => {
  await withFiles(async ({ live, staged }) => {
    await writeFile(`${live}-journal`, "left behind");
    await writeFile(`${live}-wal`, "left behind");
    await publishProjection(build(staged, "new"), live);
    assert.deepEqual(content(live), whole("new"));
  });
});

test("a reader inside a transaction does not hold a publish up, and keeps its own build until it ends", async () => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    const reader = openBetterSqlite3(live, { readonly: true });
    try {
      reader.exec("BEGIN");
      assert.equal(readProjectionBuildId(reader), "old");
      await publishProjection(build(staged, "new"), live);
      assert.deepEqual(reader.prepare("SELECT DISTINCT build FROM item").pluck().all(), ["old"]);
      reader.exec("COMMIT");
      assert.deepEqual(reader.prepare("SELECT DISTINCT build FROM item").pluck().all(), ["new"]);
    } finally {
      reader.close();
    }
    assert.deepEqual(content(live), whole("new"));
  });
});

// `backup` says it is done, with 0 pages copied, in both of these. The publish must not believe it.
for (const [holder, mode, sql] of [
  ["a writer", "wal", "BEGIN IMMEDIATE"],
  ["a writer", "delete", "BEGIN IMMEDIATE"],
  ["a reader outside WAL mode", "delete", "BEGIN; SELECT count(*) FROM item"],
] as const) {
  test(`a publish waits for ${holder} in another process (${mode}), and lands after it`, async () => {
    await withFiles(async ({ live, staged }) => {
      build(live, "old", { mode });
      build(staged, "new");
      const other = await runSqlInSecondProcess(live, sql);
      const { signal, tryFailed } = afterFailedTry();
      const publish = publishProjection(staged, live, signal).then(() => "published");
      try {
        assert.equal(
          await Promise.race([publish, tryFailed]),
          "still trying",
          "reported as published while the lock is held"
        );
        assert.deepEqual(content(live), whole("old"));
      } finally {
        await other.release();
      }
      assert.equal(await publish, "published");
      assert.deepEqual(content(live), whole("new"));
    });
  });
}

test("a publish whose commit a reader refuses at the end is tried again", async () => {
  await withFiles(async ({ live, staged }) => {
    // Another page size keeps the live file outside WAL mode, where a reader can refuse a commit.
    build(live, "old", { pageSize: 8192 });
    const reader = openBetterSqlite3(live, { readonly: true });
    try {
      let copies = 0;
      // The reader comes in when the first copy already has the write lock, and leaves before the second try.
      const { signal } = watch({
        beforeStep() {
          copies += 1;
          if (copies === 1) reader.exec("BEGIN; SELECT count(*) FROM item");
        },
        beforeTry() {
          if (reader.inTransaction) reader.exec("COMMIT");
        },
      });
      await publishProjection(build(staged, "new"), live, signal);
      assert.equal(copies, 2, "the first copy was complete and did not count");
    } finally {
      reader.close();
    }
    assert.deepEqual(content(live), whole("new"));
  });
});

test("a backup is finished while the live file is written to between all its steps", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old", { mode: "wal", rows: 20_000 });
    const writer = openBetterSqlite3(live);
    try {
      let steps = 0;
      const { signal } = watch({
        beforeStep() {
          steps += 1;
          assert.ok(steps < 20, "every write starts the copy again");
          writer.prepare("UPDATE item SET build = 'later' WHERE id = ?").run(steps);
        },
      });
      const kept = path.join(dir, "old.sqlite");
      assert.equal(await backupLiveProjection(live, kept, signal), true);
      assert.ok(steps > 1, "the copy took more than one step");
      assert.deepEqual(content(kept), whole("old"), "the state from when the backup started");
    } finally {
      writer.close();
    }
  });
});

test("a backup waits for a writer that locks readers out", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old");
    const other = await runSqlInSecondProcess(live, "BEGIN EXCLUSIVE");
    const { signal, tryFailed } = afterFailedTry();
    const kept = path.join(dir, "old.sqlite");
    const backup = backupLiveProjection(live, kept, signal);
    try {
      assert.equal(await Promise.race([backup, tryFailed]), "still trying");
    } finally {
      await other.release();
    }
    assert.equal(await backup, true);
    assert.deepEqual(content(kept), whole("old"));
  });
});

test("a publish that is locked out to the end fails, and the old build stays", async (t) => {
  giveUpAfter(t, 200);
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    const other = await runSqlInSecondProcess(live, "BEGIN IMMEDIATE");
    try {
      await assert.rejects(
        publishProjection(build(staged, "new"), live),
        /could not publish the rebuilt one, the database stayed locked for 0.2 s/
      );
    } finally {
      await other.release();
    }
    assert.deepEqual(content(live), whole("old"));
  });
});

// The first step of a copy only takes the lock. So there is a look before any page is copied, also when one step is enough.
for (const [size, rows, cancelAt] of [
  ["one step", 200, 1],
  ["several steps", 20_000, 2],
] as const) {
  test(`a publish of ${size} that is cancelled halfway leaves the old build`, async () => {
    await withFiles(async ({ live, staged }) => {
      build(live, "old", { mode: "wal" });
      build(staged, "new", { rows });
      let looks = 0;
      const cancel = watch({
        beforeStep() {
          looks += 1;
          if (looks === cancelAt) cancel.abort(new Error("the parent is gone"));
        },
      });
      await assert.rejects(publishProjection(staged, live, cancel.signal), /the parent is gone/);
      assert.equal(looks, cancelAt, "the copy had started");
      assert.deepEqual(content(live), whole("old"));
      const writer = openBetterSqlite3(live, { timeout: 0 });
      try {
        writer.exec("UPDATE meta SET value = value");
      } finally {
        writer.close();
      }
    });
  });
}

test("while another rebuild publishes, a damaged live file is not touched, and the wait has an end", async (t) => {
  giveUpAfter(t, 200);
  await withFiles(async ({ live, staged }) => {
    build(live, "old");
    build(staged, "new");
    writeAt(live, 0, 100);
    const damaged = await readFile(live);
    const other = await otherPublisher(live);
    try {
      await assert.rejects(publishProjection(staged, live), /another rebuild held the publish lock for 0.2 s/);
      assert.ok((await readFile(live)).equals(damaged), "the other rebuild may be repairing it");
    } finally {
      await other.release();
    }
    await publishProjection(staged, live);
    assert.deepEqual(content(live), whole("new"));
  });
});

test("a rebuild keeps the publish lock while it stalls, for however long, and loses it when it dies", async (t) => {
  giveUpAfter(t, 200);
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    build(staged, "new");
    const stalled = await otherPublisher(live);
    try {
      // An hour without a sign of life. If the lock were free now, the stalled rebuild would later copy over this one.
      const anHourAgo = new Date(Date.now() - 3_600_000);
      await utimes(`${live}-publish-lock`, anHourAgo, anHourAgo);
      await assert.rejects(publishProjection(staged, live), /another rebuild held the publish lock/);
      assert.deepEqual(content(live), whole("old"));
    } finally {
      await stalled.kill();
    }
    await publishProjection(staged, live);
    assert.deepEqual(content(live), whole("new"));
  });
});

test("a rebuild that has to try again keeps its turn, and a later one lands after it", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old", { mode: "wal" });
    const earlier = build(path.join(dir, "earlier.sqlite"), "earlier");
    const later = build(path.join(dir, "later.sqlite"), "later");
    const writer = await runSqlInSecondProcess(live, "BEGIN IMMEDIATE");
    const landed: string[] = [];
    const publish = async (staged: string, signal: AbortSignal) => {
      await publishProjection(staged, live, signal);
      landed.push(path.basename(staged, ".sqlite"));
    };
    const publishes: Array<Promise<void>> = [];
    try {
      const first = afterFailedTry();
      publishes.push(publish(earlier, first.signal));
      await first.tryFailed;
      const second = afterFailedTry();
      publishes.push(publish(later, second.signal));
      await second.tryFailed;
      assert.deepEqual(content(live), whole("old"));
    } finally {
      await writer.release();
    }
    await Promise.all(publishes);
    assert.deepEqual(landed, ["earlier", "later"]);
    assert.deepEqual(content(live), whole("later"));
  });
});

test("a rebuild that is cancelled while another one publishes stops waiting, and says why", async () => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old");
    build(staged, "new");
    const other = await otherPublisher(live);
    try {
      let looks = 0;
      const cancel = watch({
        beforeTry() {
          looks += 1;
          if (looks === 3) cancel.abort(new Error("the parent is gone"));
        },
      });
      await assert.rejects(publishProjection(staged, live, cancel.signal), /the parent is gone/);
      assert.deepEqual(content(live), whole("old"));
    } finally {
      await other.release();
    }
  });
});

test("two rebuilds from the same second have a backup each, and the one that fails removes only its own", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old", { mode: "wal" });
    const backups = path.join(dir, "backups");
    const target = path.join(backups, "20260101T000000Z", "state", "old.sqlite");
    // Both write their backup and then wait for this one, so neither can see how the other ends.
    const other = await otherPublisher(live);
    const waiting = afterFailedTry();
    const published = backUpAndPublishProjection(build(path.join(dir, "a.sqlite"), "a"), live, target, waiting.signal);
    try {
      let looks = 0;
      const cancel = watch({
        beforeTry() {
          looks += 1;
          if (looks === 3) cancel.abort(new Error("the parent is gone"));
        },
      });
      const failed = assert.rejects(
        backUpAndPublishProjection(build(path.join(dir, "b.sqlite"), "b"), live, target, cancel.signal),
        /the parent is gone/
      );
      await waiting.tryFailed;
      await failed;
    } finally {
      await other.release();
    }
    const kept = await published;
    assert.ok(kept);
    assert.deepEqual(content(kept), whole("old"));
    assert.deepEqual(await readdir(backups), [path.relative(backups, kept).split(path.sep)[0]]);
    assert.deepEqual(content(live), whole("a"));
  });
});

test("rebuilds that publish at the same time do it one after the other, each once", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old", { mode: "wal" });
    const names = ["a", "b", "c"];
    const staged = names.map((name) => build(path.join(dir, `${name}.sqlite`), name, { rows: 5000 }));
    let copies = 0;
    const { signal } = watch({
      beforeStep() {
        copies += 1;
      },
    });
    await Promise.all(staged.map((file) => publishProjection(file, live, signal)));
    assert.equal(copies, names.length, "each copy has one step, and none was made again because of another one");
    const { id } = content(live);
    assert.ok(names.includes(String(id)));
    assert.deepEqual(content(live), whole(String(id)));
  });
});

const damage = {
  "is no database": (file: string) => writeAt(file, 0, 100),
  "has torn pages": (file: string) => writeAt(file, 4096, 4096 * 10),
};

function writeAt(file: string, offset: number, length: number): void {
  const fd = openSync(file, "r+");
  try {
    writeSync(fd, Buffer.alloc(length, 7), 0, length, offset);
  } finally {
    closeSync(fd);
  }
}

for (const [name, apply] of Object.entries(damage)) {
  test(`a live file that ${name} gets the new build in place, also for a connection that has it open`, async () => {
    await withFiles(async ({ live, staged, dir }) => {
      build(live, "old");
      apply(live);
      const damaged = await readFile(live);
      const { ino } = statSync(live);
      const open = openBetterSqlite3(live);
      try {
        assert.throws(() => open.prepare("SELECT count(*), sum(length(pad)) FROM item").get());
        const kept = path.join(dir, "backup", "old.sqlite");
        assert.equal(await backupLiveProjection(live, kept), true);
        if (name === "is no database")
          assert.ok((await readFile(kept)).equals(damaged), "the damaged file is kept as it was");
        await publishProjection(build(staged, "new"), live);
        assert.equal(statSync(live).ino, ino);
        assert.equal(readProjectionBuildId(open), "new");
      } finally {
        open.close();
      }
      assert.deepEqual(content(live), whole("new"));
    });
  });
}

test("a live file with another page size is published into, and is back in WAL mode after the next rebuild", async () => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal", pageSize: 8192 });
    build(staged, "new");
    await publishProjection(staged, live);
    assert.deepEqual(content(live), whole("new"));
    build(path.join(path.dirname(staged), "next.sqlite"), "next");
    await publishProjection(path.join(path.dirname(staged), "next.sqlite"), live);
    assert.deepEqual(content(live), whole("next"));
    const db = openBetterSqlite3(live);
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
    db.close();
  });
});

test(
  "a link in place of the live file is replaced, and the file it leads to is not written",
  { skip: process.platform === "win32" },
  async () => {
    await withFiles(async ({ live, staged, dir }) => {
      const elsewhere = path.join(dir, "elsewhere.txt");
      await writeFile(elsewhere, "not ours");
      await symlink(elsewhere, live);
      await publishProjection(build(staged, "new"), live);
      assert.equal(await readFile(elsewhere, "utf8"), "not ours");
      assert.deepEqual(content(live), whole("new"));
    });
  }
);

test("a backup is one file with every commit, also one that is only in the `-wal`", async () => {
  await withFiles(async ({ live, dir }) => {
    build(live, "old", { mode: "wal" });
    const writer = openBetterSqlite3(live);
    try {
      writer.pragma("wal_autocheckpoint = 0");
      writer.exec("UPDATE meta SET value = 'old, changed in place' WHERE key = 'buildId'");
      const kept = path.join(dir, "backup", "old.sqlite");
      assert.equal(await backupLiveProjection(live, kept), true);
      assert.deepEqual(content(kept), { ...whole("old"), id: "old, changed in place" });
      assert.deepEqual(await readdir(path.dirname(kept)), ["old.sqlite"], "reading it leaves no side files");
    } finally {
      writer.close();
    }
    assert.equal(await backupLiveProjection(path.join(dir, "missing.sqlite"), path.join(dir, "none.sqlite")), false);
    await writeFile(path.join(dir, "empty.sqlite"), "");
    assert.equal(await backupLiveProjection(path.join(dir, "empty.sqlite"), path.join(dir, "none.sqlite")), false);
  });
});

const FACTS = 1200;

async function writeFacts(memoryDir: string, entity: string): Promise<string[]> {
  const dir = path.join(memoryDir, "facts", "2026-01-01");
  await mkdir(dir, { recursive: true });
  const ids = Array.from({ length: FACTS }, (_, n) => `fact-${String(n).padStart(4, "0")}`);
  await Promise.all(
    ids.map((id) =>
      writeFile(
        path.join(dir, `${id}.md`),
        [
          "---",
          `id: ${id}`,
          "category: fact",
          "confidence: 0.8",
          "created: 2026-01-01T00:00:00.000Z",
          "updated: 2026-01-02T00:00:00.000Z",
          "status: active",
          "source: test",
          `entityRef: ${entity}`,
          "---",
          "",
          `${id} body`,
          "",
        ].join("\n")
      )
    )
  );
  return ids;
}

/** Run `work` in the first pause of a sliced read. Every look at the clock is 10 ms later, so it pauses after each chunk. */
async function duringFirstPause<T>(t: TestContext, read: () => Promise<T>, work: () => void): Promise<T> {
  let clock = 0;
  const now = t.mock.method(performance, "now", () => (clock += 10));
  try {
    const result = read();
    setImmediate(work);
    return await result;
  } finally {
    now.mock.restore();
  }
}

test("a read that pauses while a rebuild is published returns one build", async (t) => {
  await withTempDir(async (memoryDir) => {
    const live = getMemoryProjectionPath(memoryDir);
    const ids = await writeFacts(memoryDir, "person-old");
    await rebuildMemoryProjection({ memoryDir, dryRun: false, now: new Date("2026-02-01T00:00:00.000Z") });
    const oldId = readPublishedProjectionBuildId(memoryDir);

    // The same open read stays on its build through a whole rebuild.
    const reader = openProjectionReadonly(memoryDir);
    assert.ok(reader);
    try {
      assert.equal(readProjectionBuildId(reader), oldId);
      await writeFacts(memoryDir, "person-new");
      await rebuildMemoryProjection({ memoryDir, dryRun: false, now: new Date("2026-02-02T00:00:00.000Z") });
      assert.deepEqual(reader.prepare("SELECT DISTINCT entity_ref FROM memory_current").pluck().all(), ["person-old"]);
    } finally {
      reader.close();
    }
    assert.notEqual(readPublishedProjectionBuildId(memoryDir), oldId, "a cache keyed by the build id sees the rebuild");

    const other = openBetterSqlite3(live);
    try {
      // Another build with the same `rebuiltAt`, as two rebuilds with the same `now` have.
      const publish = (db: BetterSqlite3Database, name: string) => () =>
        db.exec(
          `BEGIN IMMEDIATE; UPDATE memory_current SET entity_ref = '${name}'; UPDATE meta SET value = '${name}' WHERE key = 'buildId'; COMMIT`
        );

      const inWal = await duringFirstPause(
        t,
        () => readProjectedMemoryStatesInSlices(memoryDir, ids),
        publish(other, "build-b")
      );
      assert.deepEqual(
        [...new Set([...(inWal?.states.values() ?? [])].map((state) => state.entityRef))],
        ["person-new"]
      );
      assert.equal(inWal?.rebuiltAt, "2026-02-02T00:00:00.000Z");
      assert.equal(inWal?.complete, true);

      // Outside WAL mode the read lets the writer in, so its rows are from both. It must not call them complete.
      assert.equal(other.pragma("journal_mode = DELETE", { simple: true }), "delete");
      const mixed = await duringFirstPause(
        t,
        () => readProjectedMemoryStatesInSlices(memoryDir, ids),
        publish(other, "build-c")
      );
      assert.deepEqual(
        [...new Set([...(mixed?.states.values() ?? [])].map((state) => state.entityRef))],
        ["build-b", "build-c"]
      );
      assert.equal(mixed?.complete, false);
      // A pause alone is no reason for doubt.
      const calm = await duringFirstPause(
        t,
        () => readProjectedMemoryStatesInSlices(memoryDir, ids),
        () => {}
      );
      assert.equal(calm?.complete, true);
    } finally {
      other.close();
    }
  }, "remnic-projection-publish-");
});

test("rebuilds stay whole while two other processes keep opening the file, waiting, and writing", async () => {
  // Each writer opens the file, waits, and only then writes: what damaged a renamed projection (#4021).
  // The waits are real time on purpose. They are in other processes, and how they fall across the publishes is the test.
  const script = `
    import Database from "better-sqlite3";
    const [dbPath, first] = process.argv.slice(-2);
    let writes = 0;
    process.stdin.on("end", () => { process.stdout.write(JSON.stringify({ writes })); process.exit(0); });
    process.stdin.resume();
    process.stdout.write("ready\\n");
    for (let i = Number(first); ; i += 1) {
      const db = new Database(dbPath, { fileMustExist: true, timeout: 20 });
      try {
        await new Promise((resolve) => setTimeout(resolve, i % 5));
        db.prepare("UPDATE item SET pad = hex(randomblob(200)) WHERE id = ?").run(1 + (i % 200));
        writes += 1;
      } catch (error) {
        if (!String(error.code).startsWith("SQLITE_BUSY")) throw error;
      } finally {
        db.close();
      }
    }
  `;
  await withFiles(async ({ live, staged }) => {
    build(live, "build-0", { mode: "wal" });
    const writers = [0, 2].map((first) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, live, String(first)], {
        cwd: PACKAGE_ROOT,
        stdio: ["pipe", "pipe", "inherit"],
      });
      let said = "";
      child.stdout.on("data", (chunk: Buffer) => {
        said += chunk.toString("utf8");
      });
      return { child, ready: once(child.stdout, "data"), exited: once(child, "exit"), said: () => said };
    });
    try {
      await Promise.all(writers.map((writer) => writer.ready));
      for (let round = 1; round <= 25; round += 1) {
        const next = build(`${staged}-${round}`, `build-${round}`, { rows: 200 + round * 20 });
        await publishProjection(next, live);
        assert.deepEqual(content(live), whole(`build-${round}`));
      }
      for (const { child } of writers) child.stdin.end();
      for (const { exited, said } of writers) {
        assert.deepEqual(await exited, [0, null], "no writer failed");
        const { writes }: { writes: number } = JSON.parse(said().replace("ready\n", ""));
        assert.ok(writes > 0, "the writers did write");
      }
      assert.deepEqual(content(live), whole("build-25"));
    } finally {
      for (const { child } of writers) child.kill("SIGKILL");
    }
  });
});
test("a publish that changes the page size leaves WAL mode and lands the staged page size", async () => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    await publishProjection(build(staged, "new", { pageSize: 8192 }), live);
    assert.deepEqual(content(live), whole("new"));
    const db = openBetterSqlite3(live, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.pragma("page_size", { simple: true }), 8192);
    } finally {
      db.close();
    }
  });
});

test("an idle connection of another process only delays a differing-page-size publish until it closes", async (t) => {
  await withFiles(async ({ live, staged }) => {
    build(live, "old", { mode: "wal" });
    // Another process holds the file open with no transaction: idle, but enough
    // to refuse the switch out of WAL mode that a page-size change needs.
    const other = await runSqlInSecondProcess(live, "BEGIN; SELECT count(*) FROM item; COMMIT");
    // It closes while the publish is trying, like a reader going idle for good.
    const closing = sleep(250).then(() => other.release());
    try {
      giveUpAfter(t, 10_000);
      await publishProjection(build(staged, "new", { pageSize: 8192 }), live);
    } finally {
      await closing;
    }
    assert.deepEqual(content(live), whole("new"));
    const db = openBetterSqlite3(live, { readonly: true, fileMustExist: true });
    try {
      assert.equal(db.pragma("page_size", { simple: true }), 8192);
    } finally {
      db.close();
    }
  });
});
