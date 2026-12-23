/**
 * What happens to the memory projection when other work overlaps a rebuild:
 * storage writes in this and in a second process, another rebuild, a failed
 * swap, and a process that dies in the middle of one (#4026).
 *
 * No test depends on timing. A rebuild is held at a fixed point after it has
 * read every memory, the overlapping work runs to its end, and the rebuild
 * goes on.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, statSync } from "node:fs";
import fsp, { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { rewriteProjectedMemoryEntityReference } from "../memory-projection-mutations.js";
import { getMemoryProjectionPath, markProjectedMemoryPathInvalid } from "../memory-projection-store.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { StorageManager } from "../storage.js";
import { rebuildMemoryProjection, type RebuildMemoryProjectionResult } from "./rebuild-memory-projection.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DAY = "2026-01-01";
const HOT = (id: string): string => `facts/${DAY}/${id}.md`;
const COLD = (id: string): string => `cold/facts/${DAY}/${id}.md`;

interface Row {
  path: string;
  valid: number;
  entity: string;
  mention: string;
}

interface HeldRebuild {
  /** Lets the rebuild go on, and resolves or rejects with it. */
  finish(): Promise<RebuildMemoryProjectionResult>;
}

async function writeFact(memoryDir: string, id: string, entity = "person-old"): Promise<void> {
  const file = path.join(memoryDir, HOT(id));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, [
    "---",
    `id: ${id}`,
    "category: fact",
    "confidence: 0.8",
    "confidenceTier: implied",
    "tags: []",
    `created: ${DAY}T00:00:00.000Z`,
    `updated: ${DAY}T00:00:00.000Z`,
    "status: active",
    "source: test",
    `entityRef: ${entity}`,
    "---",
    "",
    `${id} body`,
    "",
  ].join("\n"));
}

async function withStore(ids: readonly string[], run: (memoryDir: string, dbPath: string) => Promise<void>): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-projection-races-"));
  try {
    await new StorageManager(memoryDir).ensureDirectories();
    for (const id of ids) await writeFact(memoryDir, id);
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    await run(memoryDir, getMemoryProjectionPath(memoryDir));
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

/** Every row, read straight from the file, after SQLite's own check of it. */
function rowsOf(dbPath: string): Map<string, Row> {
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
    // SAFETY: the SELECT projects exactly the columns named here.
    const rows = db.prepare(`
      SELECT c.memory_id AS id, c.path_rel AS path, c.path_valid AS valid, c.entity_ref AS entity, m.entity_ref AS mention
      FROM memory_current c JOIN memory_entity_mentions m ON m.memory_id = c.memory_id AND m.mention_source = 'frontmatter.entityRef'
    `).all() as Array<Row & { id: string }>;
    return new Map(rows.map(({ id, ...row }) => [id, row]));
  } finally {
    db.close();
  }
}

async function stagedFiles(dbPath: string): Promise<string[]> {
  return (await readdir(path.dirname(dbPath))).filter((name) => name.includes(".sqlite.tmp-"));
}

/** Starts rebuilds that stop at their first look at the live file, which comes after they have read every memory. */
function rebuildHolder(t: TestContext, dbPath: string): (now?: Date) => Promise<HeldRebuild> {
  const { stat } = fsp;
  let next: { reached: () => void; released: Promise<void> } | undefined;
  t.mock.method(fsp, "stat", async (...args: Parameters<typeof stat>) => {
    if (args[0] === dbPath && next) {
      const { reached, released } = next;
      next = undefined;
      reached();
      await released;
    }
    return stat(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return async (now) => {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    next = { reached: reached.resolve, released: released.promise };
    const memoryDir = path.dirname(path.dirname(dbPath));
    const rebuild = rebuildMemoryProjection({ memoryDir, dryRun: false, now });
    await Promise.race([reached.promise, rebuild]);
    return {
      finish() {
        released.resolve();
        return rebuild;
      },
    };
  };
}

/** Runs `code` in a second process that works on the store and can exchange messages with this one. */
function startSecondProcess(memoryDir: string, code: string): ChildProcess {
  return spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", `const memoryDir = ${JSON.stringify(memoryDir)};\n${code}`],
    { cwd: PACKAGE_ROOT, stdio: ["ignore", "inherit", "inherit", "ipc"], env: process.env },
  );
}

/** Moves one memory and renames the entity of another for each round it is told about. */
const PEER = `
  import { StorageManager } from "./src/storage.ts";
  import { rewriteProjectedMemoryEntityReference } from "./src/memory-projection-mutations.ts";
  const storage = new StorageManager(memoryDir);
  process.on("message", async ({ round, name }) => {
    await storage.migrateMemoryToTier(await storage.getMemoryById("moved-by-peer-" + round), "cold");
    await rewriteProjectedMemoryEntityReference(memoryDir, "renamed-by-peer-" + round, "person-old", name);
    process.send("done");
  });
  process.send("ready");
`;

test("rows that two processes change while a rebuild runs keep their changes, round after round", async (t) => {
  const rounds = 2;
  const names = ["moved", "renamed", "both", "purged", "moved-by-peer", "renamed-by-peer", "untouched"];
  const ids = Array.from({ length: rounds }, (_, round) => names.map((name) => `${name}-${round}`)).flat();
  await withStore(ids, async (memoryDir, dbPath) => {
    const storage = new StorageManager(memoryDir);
    const hold = rebuildHolder(t, dbPath);
    const peer = startSecondProcess(memoryDir, PEER);
    t.after(() => peer.kill());
    await once(peer, "message");
    const expected = new Map<string, Row>(
      ids.map((id) => [id, { path: HOT(id), valid: 1, entity: "person-old", mention: "person-old" }]),
    );
    const move = async (id: string): Promise<void> => {
      const memory = await storage.getMemoryById(id);
      assert.ok(memory);
      assert.equal((await storage.migrateMemoryToTier(memory, "cold")).changed, true);
    };
    const rename = async (id: string, to: string): Promise<void> => {
      await writeFact(memoryDir, id, to);
      await rewriteProjectedMemoryEntityReference(memoryDir, id, "person-old", to);
    };

    for (let round = 0; round < rounds; round += 1) {
      const name = `person-new-${round}`;
      const rebuild = await hold();

      // What extraction and maintenance do meanwhile, in this process.
      const { id: written } = await storage.writeMemory("fact", `Written during round ${round}.`, { source: "test", entityRef: name });
      await move(`moved-${round}`);
      await rename(`renamed-${round}`, name);
      await rename(`both-${round}`, name);
      await move(`both-${round}`);
      await rm(path.join(memoryDir, HOT(`purged-${round}`)));
      markProjectedMemoryPathInvalid(memoryDir, `purged-${round}`);
      // And in another one.
      await writeFact(memoryDir, `renamed-by-peer-${round}`, name);
      const peerDone = Promise.race([once(peer, "message"), once(peer, "exit")]);
      peer.send({ round, name });
      assert.deepEqual((await peerDone)[0], "done");

      for (const id of [`moved-${round}`, `both-${round}`, `moved-by-peer-${round}`]) expected.get(id)!.path = COLD(id);
      for (const id of [`renamed-${round}`, `both-${round}`, `renamed-by-peer-${round}`]) {
        Object.assign(expected.get(id)!, { entity: name, mention: name });
      }
      expected.get(`purged-${round}`)!.valid = 0;

      await rebuild.finish();
      const rows = rowsOf(dbPath);
      assert.equal(rows.has(written), false, "the rebuild had read the memories before the changes were made");
      for (const [id, row] of expected) assert.deepEqual(rows.get(id), row, id);
      assert.equal((await storage.getMemoryById(written))?.frontmatter.id, written, "a new memory is found without the projection");

      // The next rebuild reads the files, so it lists the new memory and drops the purged one.
      expected.set(written, { path: path.relative(memoryDir, (await storage.getMemoryById(written))!.path), valid: 1, entity: name, mention: name });
      expected.delete(`purged-${round}`);
    }

    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    const rows = rowsOf(dbPath);
    for (const [id, row] of expected) assert.deepEqual(rows.get(id), row, id);
    assert.equal(rows.size, expected.size);
    assert.deepEqual(await stagedFiles(dbPath), []);
  });
});

test("a rebuild that started first and ends last does not replace the newer one", async (t) => {
  await withStore(["fact-a"], async (memoryDir, dbPath) => {
    const hold = rebuildHolder(t, dbPath);
    const older = await hold(new Date("2026-02-01T00:00:00.000Z"));
    await writeFact(memoryDir, "fact-b");
    await rebuildMemoryProjection({ memoryDir, dryRun: false, now: new Date("2026-02-01T00:01:00.000Z") });

    await assert.rejects(older.finish(), /newer rebuild/);

    assert.deepEqual([...rowsOf(dbPath).keys()].sort(), ["fact-a", "fact-b"]);
    assert.deepEqual(await stagedFiles(dbPath), []);
  });
});

test("a rebuild keeps changes that an older rebuild had already copied over", async (t) => {
  await withStore(["fact-a", "fact-b"], async (memoryDir, dbPath) => {
    const hold = rebuildHolder(t, dbPath);
    const older = await hold(new Date("2026-02-01T00:00:00.000Z"));
    const newer = await hold(new Date("2026-02-01T00:01:00.000Z"));
    await writeFact(memoryDir, "fact-a", "person-new");
    await rewriteProjectedMemoryEntityReference(memoryDir, "fact-a", "person-old", "person-new");
    await older.finish();
    await writeFact(memoryDir, "fact-b", "person-newer");
    await rewriteProjectedMemoryEntityReference(memoryDir, "fact-b", "person-old", "person-newer");

    await newer.finish();

    const rows = rowsOf(dbPath);
    assert.deepEqual([rows.get("fact-a")?.entity, rows.get("fact-b")?.entity], ["person-new", "person-newer"]);
  });
});

test("a swap that fails at the rename leaves the live projection ready for use", async (t) => {
  await withStore(["fact-a"], async (memoryDir, dbPath) => {
    await writeFact(memoryDir, "fact-b");
    const { renameSync } = fs;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === dbPath) throw Object.assign(new Error("injected I/O error"), { code: "EIO" });
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    await assert.rejects(rebuildMemoryProjection({ memoryDir, dryRun: false }), { code: "EIO" });

    assert.deepEqual([...rowsOf(dbPath).keys()], ["fact-a"]);
    assert.equal(statSync(dbPath).nlink, 1, "no backup shares the file that stays in use");
    assert.deepEqual(await stagedFiles(dbPath), []);

    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    assert.deepEqual([...rowsOf(dbPath).keys()].sort(), ["fact-a", "fact-b"]);
  });
});

test("after a process died right before the rename, writes land and the next rebuild finishes the job", async () => {
  await withStore(["fact-a"], async (memoryDir, dbPath) => {
    await writeFact(memoryDir, "fact-b");
    const doomed = startSecondProcess(memoryDir, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      fs.renameSync = () => process.kill(process.pid, "SIGKILL");
      syncBuiltinESMExports();
      const { rebuildMemoryProjection } = await import("./src/maintenance/rebuild-memory-projection.ts");
      await rebuildMemoryProjection({ memoryDir, dryRun: false });
    `);
    const [, signal] = await once(doomed, "exit");
    assert.equal(signal, "SIGKILL");

    // The restarted daemon goes on with the old projection.
    await writeFact(memoryDir, "fact-a", "person-new");
    await rewriteProjectedMemoryEntityReference(memoryDir, "fact-a", "person-old", "person-new");
    assert.deepEqual([...rowsOf(dbPath)].map(([id, row]) => [id, row.entity]), [["fact-a", "person-new"]]);

    await rebuildMemoryProjection({ memoryDir, dryRun: false });
    // Before any read: a read-only connection leaves side files of its own.
    for (const suffix of ["-wal", "-shm", "-journal"]) assert.equal(existsSync(`${dbPath}${suffix}`), false, suffix);
    assert.deepEqual([...rowsOf(dbPath).keys()].sort(), ["fact-a", "fact-b"]);
  });
});
