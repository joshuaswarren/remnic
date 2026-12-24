/**
 * Capsule round-trip fidelity: what `exportCapsule` reads from one memory
 * directory, `importCapsule` writes into another, byte for byte.
 * All fixtures are synthetic.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { exportCapsule } from "./capsule-export.js";
import { importCapsule } from "./capsule-import.js";

interface Fixture {
  readonly rel: string;
  readonly bytes: Buffer;
}

function text(rel: string, content: string): Fixture {
  return { rel, bytes: Buffer.from(content, "utf-8") };
}

async function withDirs(run: (dirs: { src: string; dst: string; out: string }) => Promise<void>): Promise<void> {
  const base = await mkdtemp(path.join(tmpdir(), "capsule-fidelity-"));
  const dirs = { src: path.join(base, "src"), dst: path.join(base, "dst"), out: path.join(base, "out") };
  try {
    await Promise.all([mkdir(dirs.src), mkdir(dirs.dst), mkdir(dirs.out)]);
    await run(dirs);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function seed(root: string, fixtures: readonly Fixture[]): Promise<void> {
  for (const fixture of fixtures) {
    const target = path.join(root, ...fixture.rel.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, fixture.bytes);
  }
}

// Each entry is a shape that a lossy text pipeline tends to change: a byte
// order mark, Windows line endings, an empty file, a NUL, text that ends
// without a newline, and file names outside ASCII in both Unicode forms.
const TEXT_FIXTURES: readonly Fixture[] = [
  text("facts/2026-01-05/plain.md", "---\nid: fact-plain\ncategory: fact\n---\n\nA synthetic fact.\n"),
  text("facts/2026-01-05/bom.md", "\uFEFF---\nid: fact-bom\n---\n\nStarts with a byte order mark.\n"),
  text("facts/2026-01-05/crlf.md", "---\r\nid: fact-crlf\r\n---\r\n\r\nWindows line endings.\r\n"),
  text("facts/2026-01-05/empty.md", ""),
  text("facts/2026-01-05/no-trailing-newline.md", "---\nid: fact-open-end\n---\n\nNo newline at the end"),
  text("facts/2026-01-05/nul.md", "before\u0000after\n"),
  text("facts/2026-01-05/only-whitespace.md", " \n\t\n  "),
  text("facts/2026-01-05/non-ascii.md", "naïve café — 日本語 — 🧠\n"),
  text("entities/caf\u00e9.md", "---\nid: cafe-composed\n---\n\n# Composed name\n"),
  text("entities/cafe\u0301-decomposed.md", "---\nid: cafe-decomposed\n---\n\n# Decomposed name\n"),
  text("entities/name with spaces.md", "# Spaces in the file name\n"),
  text("corrections/.keep", ""),
  text("profile.md", "# Profile\n\nA file at the root of the memory directory.\n"),
];

test("a capsule round trip restores every exported file byte for byte", async () => {
  await withDirs(async ({ src, dst, out }) => {
    await seed(src, TEXT_FIXTURES);

    const exported = await exportCapsule({ name: "fidelity", root: src, outDir: out, now: 1_767_225_600_000 });
    const expectedPaths = TEXT_FIXTURES.map((fixture) => fixture.rel).sort();
    assert.deepEqual(
      exported.manifest.files.map((file) => file.path).sort(),
      expectedPaths,
      "the manifest must list every seeded file and nothing else",
    );

    const imported = await importCapsule({ archivePath: exported.archivePath, root: dst });
    assert.deepEqual(imported.skipped, [], "a fresh target has nothing to skip");
    assert.deepEqual(imported.imported.map((record) => record.sourcePath).sort(), expectedPaths);

    for (const fixture of TEXT_FIXTURES) {
      const restored = await readFile(path.join(dst, ...fixture.rel.split("/")));
      assert.ok(restored.equals(fixture.bytes), `${fixture.rel} must come back with the bytes it had`);
      const entry = exported.manifest.files.find((file) => file.path === fixture.rel);
      assert.equal(entry?.bytes, fixture.bytes.byteLength, `${fixture.rel} manifest byte count`);
      assert.equal(
        entry?.sha256,
        createHash("sha256").update(restored).digest("hex"),
        `${fixture.rel} manifest checksum must describe the restored bytes`,
      );
    }
  });
});

test("a second import of the same capsule changes nothing and reports every record as skipped", async () => {
  await withDirs(async ({ src, dst, out }) => {
    await seed(src, TEXT_FIXTURES);
    const exported = await exportCapsule({ name: "fidelity-again", root: src, outDir: out });
    await importCapsule({ archivePath: exported.archivePath, root: dst });

    const again = await importCapsule({ archivePath: exported.archivePath, root: dst });

    assert.deepEqual(again.imported, []);
    assert.equal(again.skipped.length, TEXT_FIXTURES.length);
    for (const fixture of TEXT_FIXTURES) {
      const restored = await readFile(path.join(dst, ...fixture.rel.split("/")));
      assert.ok(restored.equals(fixture.bytes), `${fixture.rel} must be untouched by the second import`);
    }
  });
});

// The fixed 16-byte SQLite file header followed by page bytes above 0x7f: the
// shape of the index databases a live memory directory keeps under state/.
const SQLITE_BYTES = Buffer.concat([Buffer.from("SQLite format 3\u0000", "latin1"), Buffer.from([0x10, 0x00, 0xff, 0xfe, 0x80])]);

test("a default export of a directory with live SQLite state leaves that state behind and round-trips the rest", async () => {
  await withDirs(async ({ src, dst, out }) => {
    const kept = [
      text("facts/2026-01-05/kept.md", "---\nid: kept\n---\n\nKept.\n"),
      text("state/notes.json", '{"kept":true}\n'),
    ];
    const nodeLocal: readonly Fixture[] = [
      { rel: "state/lcm.sqlite", bytes: SQLITE_BYTES },
      { rel: "state/lcm.sqlite-wal", bytes: SQLITE_BYTES },
      { rel: "state/lcm.sqlite-shm", bytes: SQLITE_BYTES },
      { rel: "namespaces/team/state/memory-projection.sqlite", bytes: SQLITE_BYTES },
    ];
    await seed(src, [...kept, ...nodeLocal]);

    const exported = await exportCapsule({ name: "live-directory", root: src, outDir: out });
    assert.deepEqual(exported.manifest.files.map((file) => file.path), kept.map((fixture) => fixture.rel).sort());

    const imported = await importCapsule({ archivePath: exported.archivePath, root: dst });
    assert.deepEqual(imported.imported.map((record) => record.sourcePath), kept.map((fixture) => fixture.rel).sort());
    for (const fixture of kept) {
      const restored = await readFile(path.join(dst, ...fixture.rel.split("/")));
      assert.ok(restored.equals(fixture.bytes), `${fixture.rel} must come back with the bytes it had`);
    }
  });
});

test("naming state in includeKinds does not pull node-local SQLite state into the capsule", async () => {
  await withDirs(async ({ src, out }) => {
    await seed(src, [text("state/notes.json", "{}\n"), { rel: "state/lcm.sqlite", bytes: SQLITE_BYTES }]);

    const exported = await exportCapsule({ name: "state-only", root: src, outDir: out, includeKinds: ["state"] });

    assert.deepEqual(exported.manifest.files.map((file) => file.path), ["state/notes.json"]);
  });
});

// A record is a JSON string, so bytes that are not UTF-8 cannot be carried.
// Before this was refused, the export decoded them loosely, checksummed the
// original bytes, and wrote an archive that every later import rejected.
const NOT_UTF8_FIXTURES: readonly Fixture[] = [
  // SQLite bytes outside state/ are not on the node-local list, so they reach the decoder.
  { rel: "attachments/snapshot.sqlite", bytes: SQLITE_BYTES },
  { rel: "artifacts/pixel.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { rel: "facts/latin1.md", bytes: Buffer.from("caf\u00e9\n", "latin1") },
];

for (const binary of NOT_UTF8_FIXTURES) {
  test(`export refuses ${binary.rel}, which is not UTF-8 text, and writes no archive`, async () => {
    await withDirs(async ({ src, dst, out }) => {
      await seed(src, [text("facts/2026-01-05/kept.md", "---\nid: kept\n---\n\nKept.\n"), binary]);

      const refusal = await exportCapsule({ name: "refused", root: src, outDir: out }).then(
        () => "",
        (reason: Error) => reason.message,
      );
      assert.ok(refusal.includes(`'${binary.rel}'`), `the export must be refused by naming the file, got: ${refusal}`);
      assert.match(refusal, /not UTF-8 text/);
      assert.match(refusal, /includeKinds/);
      assert.deepEqual(await readdir(out), [], "a refused export must leave no archive or manifest behind");
      assert.deepEqual(await readdir(dst), []);
    });
  });
}

test("an export limited to text directories still round-trips beside a file that is not UTF-8", async () => {
  await withDirs(async ({ src, dst, out }) => {
    const kept = text("facts/2026-01-05/kept.md", "---\nid: kept\n---\n\nKept.\n");
    await seed(src, [kept, NOT_UTF8_FIXTURES[0]]);

    const exported = await exportCapsule({ name: "facts-only", root: src, outDir: out, includeKinds: ["facts"] });
    assert.deepEqual(exported.manifest.files.map((file) => file.path), [kept.rel]);

    await importCapsule({ archivePath: exported.archivePath, root: dst });
    const restored = await readFile(path.join(dst, ...kept.rel.split("/")));
    assert.ok(restored.equals(kept.bytes));
  });
});
