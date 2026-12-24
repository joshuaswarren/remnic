/**
 * What an archive carries from `state/`, and what an import may write there
 * (issue #4051). All fixtures are synthetic.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { bumpMemoryCorpusVersionForDir } from "../memory-corpus-version.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { StorageManager } from "../storage.js";
import { exportCapsule } from "./capsule-export.js";
import { importCapsule } from "./capsule-import.js";
import { mergeCapsule } from "./capsule-merge.js";
import { exportJsonBundle } from "./export-json.js";
import { exportMarkdownBundle } from "./export-md.js";
import { exportSqlite } from "./export-sqlite.js";
import { sha256String } from "./fs-utils.js";
import { importJsonBundle } from "./import-json.js";
import { importMarkdownBundle } from "./import-md.js";
import { importSqlite } from "./import-sqlite.js";

interface Dirs {
  readonly src: string;
  readonly dst: string;
  readonly out: string;
}

async function withDirs(run: (dirs: Dirs) => Promise<void>): Promise<void> {
  const base = await mkdtemp(path.join(tmpdir(), "node-local-state-"));
  const dirs = { src: path.join(base, "src"), dst: path.join(base, "dst"), out: path.join(base, "out") };
  try {
    await Promise.all([mkdir(dirs.src), mkdir(dirs.dst), mkdir(dirs.out)]);
    await run(dirs);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function put(root: string, rel: string, content: string | Buffer): Promise<void> {
  const target = path.join(root, ...rel.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

function fact(id: string, body: string): string {
  return `---\nid: ${id}\ncategory: fact\n---\n\n${body}\n`;
}

const SENTINELS = [
  "state/.memory-corpus-version.log",
  "state/.corpus-membership-version.log",
  "state/.entity-mention-epoch.log",
  "state/.memory-status-version.log",
  "namespaces/team/state/.entity-mutation-version.log",
];
const SQLITE_BYTES = Buffer.concat([Buffer.from("SQLite format 3\u0000", "latin1"), Buffer.from([0x10, 0xff, 0xfe, 0x80])]);

/** A capsule as written before the exporters left the sentinels out. */
async function capsuleWithExtraRecords(dirs: Dirs, extra: Record<string, string>): Promise<string> {
  const { archivePath } = await exportCapsule({ name: "older", root: dirs.src, outDir: dirs.out });
  const bundle = JSON.parse(gunzipSync(await readFile(archivePath)).toString("utf-8"));
  for (const [rel, content] of Object.entries(extra)) {
    bundle.records = bundle.records.filter((record: { path: string }) => record.path !== rel);
    bundle.manifest.files = bundle.manifest.files.filter((file: { path: string }) => file.path !== rel);
    bundle.records.push({ path: rel, content });
    bundle.manifest.files.push({ path: rel, ...sha256String(content) });
  }
  await writeFile(archivePath, gzipSync(Buffer.from(JSON.stringify(bundle), "utf-8")));
  return archivePath;
}

const SHORT_SENTINELS = Object.fromEntries(SENTINELS.map((rel) => [rel, "x"]));

async function seedLongSentinels(root: string): Promise<void> {
  for (const rel of SENTINELS) await put(root, rel, "xxxxx");
}

async function assertSentinelsNotShortened(root: string): Promise<void> {
  for (const rel of SENTINELS) {
    const { size } = await stat(path.join(root, ...rel.split("/")));
    assert.ok(size >= 5, `${rel} went from version 5 to ${size}`);
  }
}

test("a capsule import in overwrite mode never moves a version sentinel backwards", async () => {
  await withDirs(async (dirs) => {
    await put(dirs.src, "facts/a.md", fact("a", "Incoming."));
    const archivePath = await capsuleWithExtraRecords(dirs, SHORT_SENTINELS);
    await put(dirs.dst, "facts/a.md", fact("a", "Local."));
    await seedLongSentinels(dirs.dst);

    const result = await importCapsule({ archivePath, root: dirs.dst, mode: "overwrite" });

    await assertSentinelsNotShortened(dirs.dst);
    const corpus = await stat(path.join(dirs.dst, ...SENTINELS[0].split("/")));
    assert.ok(corpus.size > 5, "the import itself must still move the corpus version");
    assert.deepEqual(result.imported.map((record) => record.sourcePath), ["facts/a.md"]);
    assert.deepEqual(
      result.skipped,
      [...SENTINELS].sort((a, b) => a.localeCompare(b)).map((rel) => ({ path: rel, reason: "node-local" })),
    );
  });
});

test("a prefer-source capsule merge never moves a version sentinel backwards", async () => {
  await withDirs(async (dirs) => {
    await put(dirs.src, "facts/a.md", fact("a", "Incoming."));
    const archivePath = await capsuleWithExtraRecords(dirs, SHORT_SENTINELS);
    await put(dirs.dst, "facts/a.md", fact("a", "Local."));
    await seedLongSentinels(dirs.dst);

    const result = await mergeCapsule({ sourceArchive: archivePath, targetRoot: dirs.dst, conflictMode: "prefer-source" });

    await assertSentinelsNotShortened(dirs.dst);
    assert.deepEqual(result.merged.map((record) => record.sourcePath), ["facts/a.md"]);
    assert.deepEqual(result.conflicts.map((record) => record.path), ["facts/a.md"], "a sentinel is not a conflict");
    assert.ok(result.skipped.every((record) => record.reason === "node-local"));
    assert.equal(result.skipped.length, SENTINELS.length);
  });
});

test("an older capsule cannot plant another node's lock or pending ledger rows", async () => {
  await withDirs(async (dirs) => {
    await put(dirs.src, "facts/a.md", fact("a", "Incoming."));
    const planted = {
      "state/memory-lifecycle-ledger.jsonl.lock": "{}",
      "state/memory-lifecycle-ledger.jsonl.pending.d/1.json": "{}",
    };
    const archivePath = await capsuleWithExtraRecords(dirs, planted);

    const result = await importCapsule({ archivePath, root: dirs.dst });

    assert.deepEqual(result.skipped.map((record) => record.path).sort(), Object.keys(planted).sort());
    const state = await readdir(path.join(dirs.dst, "state"));
    assert.deepEqual(state.filter((name) => name.startsWith("memory-lifecycle-ledger")), []);
  });
});

test("no export format that carries text records takes a version sentinel or live SQLite state", async () => {
  await withDirs(async (dirs) => {
    // A real writer, so a sentinel added to storage later is covered here too.
    const storage = new StorageManager(dirs.src);
    await storage.ensureDirectories();
    await storage.writeMemory("fact", "A synthetic fact for the export.");
    await storage.writeEntity("Aurora Gateway", "project", ["A synthetic entity."]);
    const sentinels = (await readdir(path.join(dirs.src, "state"))).filter((name) => /^\..*\.log$/.test(name));
    assert.ok(sentinels.length >= 3, `expected the writer to leave sentinels, got: ${sentinels.join(", ")}`);
    await put(dirs.src, "state/lcm.sqlite", SQLITE_BYTES);
    await put(dirs.src, "state/notes.json", '{"kept":true}\n');

    const capsule = await exportCapsule({ name: "live", root: dirs.src, outDir: dirs.out });
    await exportJsonBundle({ memoryDir: dirs.src, outDir: path.join(dirs.out, "json"), pluginVersion: "0.0.0" });
    const jsonManifest = JSON.parse(await readFile(path.join(dirs.out, "json", "manifest.json"), "utf-8"));
    const sqliteFile = path.join(dirs.out, "export.sqlite");
    await exportSqlite({ memoryDir: dirs.src, outFile: sqliteFile, pluginVersion: "0.0.0" });
    await importSqlite({ targetMemoryDir: dirs.dst, fromFile: sqliteFile });

    const jsonPaths: string[] = jsonManifest.files.map((file: { path: string }) => file.path);
    assert.deepEqual(jsonPaths, capsule.manifest.files.map((file) => file.path), "one rule for every text archive");
    assert.ok(jsonPaths.includes("state/notes.json"));
    assert.deepEqual(jsonPaths.filter((rel) => rel.endsWith(".sqlite") || sentinels.includes(path.posix.basename(rel))), []);
    for (const rel of jsonPaths) {
      const restored = await readFile(path.join(dirs.dst, ...rel.split("/")));
      assert.ok(restored.equals(await readFile(path.join(dirs.src, ...rel.split("/")))), `${rel} through sqlite`);
    }
    await assert.rejects(stat(path.join(dirs.dst, "state", "lcm.sqlite")), { code: "ENOENT" });
  });
});

test("a markdown copy still carries SQLite state, because backups are made with it", async () => {
  await withDirs(async (dirs) => {
    await put(dirs.src, "facts/a.md", fact("a", "Backed up."));
    await put(dirs.src, "state/lcm.sqlite", SQLITE_BYTES);

    await exportMarkdownBundle({ memoryDir: dirs.src, outDir: dirs.out, pluginVersion: "0.0.0" });
    await importMarkdownBundle({ targetMemoryDir: dirs.dst, fromDir: dirs.out });

    assert.ok((await readFile(path.join(dirs.dst, "state", "lcm.sqlite"))).equals(SQLITE_BYTES));
  });
});

/** Exports `src`, adds `extra` as an archive of an earlier version had it, and imports into `dst`. */
type Transfer = (dirs: Dirs, extra: Record<string, string>) => Promise<{ written: number; skipped: number }>;

const PLAIN_FORMATS = {
  async json({ src, dst, out }, extra) {
    await exportJsonBundle({ memoryDir: src, outDir: out, pluginVersion: "0.0.0" });
    const bundle = JSON.parse(await readFile(path.join(out, "bundle.json"), "utf-8"));
    for (const [rel, content] of Object.entries(extra)) {
      bundle.records.push({ path: rel, content });
      bundle.manifest.files.push({ path: rel, ...sha256String(content) });
    }
    await writeFile(path.join(out, "bundle.json"), JSON.stringify(bundle));
    return importJsonBundle({ targetMemoryDir: dst, fromDir: out, conflict: "overwrite" });
  },
  async sqlite({ src, dst, out }, extra) {
    const file = path.join(out, "export.sqlite");
    await exportSqlite({ memoryDir: src, outFile: file, pluginVersion: "0.0.0" });
    const db = openBetterSqlite3(file);
    try {
      const insert = db.prepare("INSERT INTO files(path_rel, bytes, sha256, content) VALUES (?,?,?,?)");
      for (const [rel, content] of Object.entries(extra)) {
        const { sha256, bytes } = sha256String(content);
        insert.run(rel, bytes, sha256, content);
      }
    } finally {
      db.close();
    }
    return importSqlite({ targetMemoryDir: dst, fromFile: file, conflict: "overwrite" });
  },
  async markdown({ src, dst, out }, extra) {
    for (const [rel, content] of Object.entries(extra)) await put(src, rel, content);
    await exportMarkdownBundle({ memoryDir: src, outDir: out, pluginVersion: "0.0.0" });
    return importMarkdownBundle({ targetMemoryDir: dst, fromDir: out, conflict: "overwrite" });
  },
} satisfies Record<string, Transfer>;

for (const [format, transfer] of Object.entries(PLAIN_FORMATS)) {
  test(`a ${format} import in overwrite mode never moves a version sentinel backwards`, async () => {
    await withDirs(async (dirs) => {
      await put(dirs.src, "facts/a.md", fact("a", "Incoming."));
      await seedLongSentinels(dirs.dst);

      const result = await transfer(dirs, SHORT_SENTINELS);

      await assertSentinelsNotShortened(dirs.dst);
      assert.deepEqual(result, { written: 1, skipped: SENTINELS.length });
    });
  });

  test(`a reader that is already warm sees the memories of a ${format} import`, async () => {
    await withDirs(async (dirs) => {
      await put(dirs.src, "facts/incoming.md", fact("incoming", "Arrives with the import."));
      await put(dirs.dst, "facts/local.md", fact("local", "Was here before."));
      // The corpus cache is only used once the store has a version.
      bumpMemoryCorpusVersionForDir(dirs.dst);
      const storage = new StorageManager(dirs.dst);
      assert.deepEqual((await storage.readAllMemories()).map((memory) => memory.frontmatter.id), ["local"]);

      await transfer(dirs, {});

      const ids = (await storage.readAllMemories()).map((memory) => memory.frontmatter.id).sort();
      assert.deepEqual(ids, ["incoming", "local"]);
    });
  });
}
