import assert from "node:assert/strict";
import fsPromises, { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import type { CliCommand } from "../cli.js";
import { registerBackupCommands } from "../cli/backup-commands.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { generateSalt } from "../secure-store/cipher.js";
import { buildHeaderFromPassphrase, headerPath, secureStoreDir, writeHeader } from "../secure-store/header.js";
import * as keyring from "../secure-store/keyring.js";
import { makeTempDir } from "../testing/tmp-dir.js";
import { backupMemoryDir, restoreEncryptedBackup } from "./backup.js";
import { encryptCapsuleFile } from "./capsule-crypto.js";
import { sha256String } from "./fs-utils.js";
import { snapshotSqliteDatabase } from "./sqlite-snapshot.js";

const PASSPHRASE = "synthetic-test-passphrase";

async function withUnlockedStore(run: (memDir: string, workDir: string) => Promise<void>): Promise<void> {
  const memDir = await makeTempDir("backup-restore-mem-");
  const workDir = await makeTempDir("backup-restore-work-");
  try {
    const { header, derivedKey } = buildHeaderFromPassphrase({
      passphrase: PASSPHRASE,
      salt: generateSalt(),
      algorithm: "scrypt",
      params: { N: 1 << 10, r: 8, p: 1, keyLength: 32, maxmem: 64 * 1024 * 1024 },
    });
    await writeHeader(memDir, header);
    keyring.unlock(secureStoreDir(memDir), Buffer.from(derivedKey));
    await run(memDir, workDir);
  } finally {
    keyring.lockAll();
    await rm(memDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
}

interface SyntheticBundle {
  format: string;
  records: Array<{ path: string; content: string }>;
}

/** Seal a hand-made bundle as an encrypted backup archive. */
async function sealBundle(memDir: string, outDir: string, bundle: SyntheticBundle): Promise<string> {
  const sourceGzPath = path.join(outDir, "2026-01-01T00-00-00-000Z.backup.json.gz");
  await writeFile(sourceGzPath, gzipSync(Buffer.from(JSON.stringify(bundle), "utf-8")));
  return (await encryptCapsuleFile({ sourceGzPath, memoryDir: memDir })).encPath;
}

test("encrypted backup restores every file byte for byte, SQLite included (#4069)", async () => {
  await withUnlockedStore(async (memDir, workDir) => {
    await mkdir(path.join(memDir, "state"), { recursive: true });
    await mkdir(path.join(memDir, "facts"), { recursive: true });
    const db = openBetterSqlite3(path.join(memDir, "state", "lcm.sqlite"));
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, body BLOB)");
    const insert = db.prepare("INSERT INTO t (body) VALUES (?)");
    for (let i = 0; i < 200; i++) insert.run(Buffer.from([i, 0xff, 0x00, 0xfe]));
    db.close();
    const files = new Map([
      ["facts/bom.md", Buffer.from("\uFEFFwith a BOM\r\n", "utf-8")],
      ["facts/replacement-char.md", Buffer.from("a real \uFFFD in valid text", "utf-8")],
      ["facts/truncated-utf8.md", Buffer.from([0x61, 0xe2, 0x82])],
      ["state/all-bytes.bin", Buffer.from(Array.from({ length: 256 }, (_, i) => i))],
      ["state/empty", Buffer.alloc(0)],
    ]);
    for (const [rel, bytes] of files) await writeFile(path.join(memDir, rel), bytes);
    files.set("state/lcm.sqlite", await readFile(path.join(memDir, "state", "lcm.sqlite")));

    const archivePath = await backupMemoryDir({
      memoryDir: memDir,
      outDir: path.join(workDir, "out"),
      pluginVersion: "0.0.0-test",
      encrypt: true,
    });
    const viaKeyring = await restoreEncryptedBackup({
      archivePath,
      targetDir: path.join(workDir, "restored"),
      memoryDir: memDir,
    });
    keyring.lockAll();
    const viaPassphrase = await restoreEncryptedBackup({
      archivePath,
      targetDir: path.join(workDir, "restored-elsewhere"),
      passphrase: PASSPHRASE,
    });

    for (const result of [viaKeyring, viaPassphrase]) {
      assert.deepEqual(result.possiblyDamaged, []);
      assert.deepEqual([...result.restored].sort(), [...files.keys()].sort());
      for (const [rel, bytes] of files) {
        assert.deepEqual(await readFile(path.join(result.targetDir, rel)), bytes, rel);
      }
      const restoredDb = openBetterSqlite3(path.join(result.targetDir, "state", "lcm.sqlite"), { readonly: true });
      assert.deepEqual(restoredDb.prepare("SELECT count(*) AS n FROM t").get(), { n: 200 });
      restoredDb.close();
    }
  });
});

test("restore writes nothing when a record is damaged, unsafe or repeated", async () => {
  await withUnlockedStore(async (memDir, workDir) => {
    const good = { path: "facts/a.md", encoding: "utf8", content: "a", ...sha256String("a") };
    const cases: Array<[SyntheticBundle["records"], RegExp]> = [
      [[good, { ...good, path: "facts/b.md", content: "b" }], /checksum mismatch for 'facts\/b\.md'/],
      [[good, { ...good, path: "../escape.md" }], /unsafe segments/],
      [[good, good], /more than once/],
    ];
    const targetDir = path.join(workDir, "restored");
    for (const [records, expected] of cases) {
      const archivePath = await sealBundle(memDir, workDir, { format: "remnic.backup.v2", records });
      await assert.rejects(restoreEncryptedBackup({ archivePath, targetDir, memoryDir: memDir }), expected);
      await assert.rejects(stat(targetDir), { code: "ENOENT" });
    }
  });
});

test("encrypted backup captures a SQLite database that is in use, with its write-ahead log", async () => {
  await withUnlockedStore(async (memDir, workDir) => {
    await mkdir(path.join(memDir, "state"), { recursive: true });
    const live = openBetterSqlite3(path.join(memDir, "state", "lcm.sqlite"));
    try {
      live.pragma("journal_mode = WAL");
      live.pragma("wal_autocheckpoint = 0");
      live.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
      for (let i = 0; i < 50; i++) live.exec("INSERT INTO t DEFAULT VALUES");
      assert.ok((await stat(path.join(memDir, "state", "lcm.sqlite-wal"))).size > 0);

      const archivePath = await backupMemoryDir({
        memoryDir: memDir,
        outDir: path.join(workDir, "out"),
        pluginVersion: "0.0.0-test",
        encrypt: true,
      });
      const { restored, targetDir } = await restoreEncryptedBackup({
        archivePath,
        targetDir: path.join(workDir, "restored"),
        memoryDir: memDir,
      });
      assert.deepEqual(restored, ["state/lcm.sqlite"]);
      const copy = openBetterSqlite3(path.join(targetDir, "state", "lcm.sqlite"));
      assert.deepEqual(copy.prepare("SELECT count(*) AS n FROM t").get(), { n: 50 });
      assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
      copy.close();
    } finally {
      live.close();
    }
  });
});

test("a snapshot has the rows of a writer that closed after the first read", async () => {
  const dir = await makeTempDir("sqlite-snapshot-");
  try {
    const dbPath = path.join(dir, "lcm.sqlite");
    const writer = openBetterSqlite3(dbPath);
    writer.pragma("journal_mode = WAL");
    writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    writer.pragma("wal_checkpoint(TRUNCATE)");
    writer.exec("INSERT INTO t DEFAULT VALUES");
    const staleRaw = await readFile(dbPath);
    writer.close();
    assert.deepEqual(await readdir(dir), ["lcm.sqlite"]);

    const copyPath = path.join(dir, "copy.sqlite");
    await writeFile(copyPath, await snapshotSqliteDatabase(dbPath, staleRaw));
    const copy = openBetterSqlite3(copyPath);
    assert.deepEqual(copy.prepare("SELECT count(*) AS n FROM t").get(), { n: 1 });
    copy.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a restore whose last step fails keeps the target", { skip: process.platform === "win32" }, async (t) => {
  await withUnlockedStore(async (memDir, workDir) => {
    const file = { encoding: "utf8", content: "a", ...sha256String("a") };
    const archivePath = await sealBundle(memDir, workDir, {
      format: "remnic.backup.v2",
      records: [{ path: "facts/a.md", ...file }],
    });
    const targetDir = path.join(workDir, "restored");
    await mkdir(targetDir);
    const before = await readdir(workDir);

    const realRename = fsPromises.rename;
    let beforePublish = async (): Promise<void> => {
      throw new Error("injected rename failure");
    };
    const mocked = t.mock.method(fsPromises, "rename", async (from: string, to: string) => {
      if (to === targetDir) await beforePublish();
      await realRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const restore = () => restoreEncryptedBackup({ archivePath, targetDir, memoryDir: memDir });
      await assert.rejects(restore(), /injected rename failure/);
      assert.deepEqual(await readdir(targetDir), []);
      assert.deepEqual(await readdir(workDir), before);

      // Something else fills the target just before the last step.
      beforePublish = () => writeFile(path.join(targetDir, "other.md"), "other");
      await assert.rejects(restore());
      assert.deepEqual(await readdir(targetDir), ["other.md"]);
      assert.deepEqual(await readdir(workDir), before);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("encrypted backup fails instead of making an archive that cannot be restored", async (t) => {
  await withUnlockedStore(async (memDir, workDir) => {
    const outDir = path.join(workDir, "out");
    const backup = () => backupMemoryDir({ memoryDir: memDir, outDir, pluginVersion: "0.0.0-test", encrypt: true });

    await t.test("path that restore refuses", { skip: process.platform === "win32" }, async () => {
      await mkdir(path.join(memDir, "facts"), { recursive: true });
      const odd = path.join(memDir, "facts", "a\\b.md");
      await writeFile(odd, "a");
      await assert.rejects(backup(), /cannot back up 'facts\/a\\b\.md'/);
      await rm(odd);
    });
    await t.test("header of another key", async () => {
      const { header } = buildHeaderFromPassphrase({
        passphrase: "another-synthetic-passphrase",
        salt: generateSalt(),
        algorithm: "scrypt",
        params: { N: 1 << 10, r: 8, p: 1, keyLength: 32, maxmem: 64 * 1024 * 1024 },
      });
      await rm(headerPath(memDir));
      await writeHeader(memDir, header);
      await assert.rejects(backup(), /does not match the unlocked key/);
    });
    await t.test("missing header", async () => {
      await rm(headerPath(memDir));
      await assert.rejects(backup(), /header is missing/);
    });
    assert.deepEqual(await readdir(outDir), []);
  });
});

test("a restore that fails while writing leaves the target and its parent as they were", async () => {
  await withUnlockedStore(async (memDir, workDir) => {
    // "facts/a" cannot be both a file and a directory, so the second write fails.
    const file = { encoding: "utf8", content: "a", ...sha256String("a") };
    const archivePath = await sealBundle(memDir, workDir, {
      format: "remnic.backup.v2",
      records: [
        { path: "facts/a", ...file },
        { path: "facts/a/b", ...file },
      ],
    });
    const targetDir = path.join(workDir, "restored");
    await mkdir(targetDir);
    const before = await readdir(workDir);
    await assert.rejects(restoreEncryptedBackup({ archivePath, targetDir, memoryDir: memDir }));
    assert.deepEqual(await readdir(targetDir), []);
    assert.deepEqual(await readdir(workDir), before);

    // Parent directories that the restore had to create go away too.
    const nestedDir = path.join(workDir, "new", "parent", "restored");
    await assert.rejects(restoreEncryptedBackup({ archivePath, targetDir: nestedDir, memoryDir: memDir }));
    assert.deepEqual(await readdir(workDir), before);
  });
});

test("restore refuses a directory that holds files", async () => {
  await withUnlockedStore(async (memDir, workDir) => {
    const archivePath = await sealBundle(memDir, workDir, { format: "remnic.backup.v2", records: [] });
    const targetDir = path.join(workDir, "live");
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, "keep.md"), "keep");
    await assert.rejects(restoreEncryptedBackup({ archivePath, targetDir, memoryDir: memDir }), /must be empty/);
  });
});

test("backup-restore names the files a v1 backup damaged and exits non-zero", async (t) => {
  await withUnlockedStore(async (memDir, workDir) => {
    const archivePath = await sealBundle(memDir, workDir, {
      format: "remnic.backup.v1",
      records: [
        { path: "facts/a.md", content: "text" },
        { path: "state/lcm.sqlite", content: "SQLite\uFFFD" },
      ],
    });

    const actions = new Map<string, (...args: unknown[]) => Promise<void> | void>();
    const command = (name: string): CliCommand => {
      const self: CliCommand = {
        description: () => self,
        option: () => self,
        argument: () => self,
        requiredOption: () => self,
        action: (fn) => {
          actions.set(name, fn);
          return self;
        },
        command,
      };
      return self;
    };
    registerBackupCommands(command("engram"), {
      getPluginVersion: async () => "0.0.0-test",
      resolveMemoryDir: async () => memDir,
    });

    const out = t.mock.method(console, "log", () => undefined);
    const err = t.mock.method(console, "error", () => undefined);
    const previousExitCode = process.exitCode;
    try {
      const targetDir = path.join(workDir, "restored");
      await actions.get("backup-restore")?.({ from: archivePath, targetDir });
      assert.equal(process.exitCode, 1);
      assert.equal(await readFile(path.join(targetDir, "facts", "a.md"), "utf-8"), "text");
    } finally {
      process.exitCode = previousExitCode;
    }
    const errors = err.mock.calls.map((call) => String(call.arguments[0])).join("\n");
    assert.match(errors, /state\/lcm\.sqlite/);
    assert.doesNotMatch(errors, /facts\/a\.md/);
    assert.ok(!out.mock.calls.some((call) => call.arguments[0] === "OK"));
  });
});
