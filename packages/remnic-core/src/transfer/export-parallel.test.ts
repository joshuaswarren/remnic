import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EXPORT_FORMAT, EXPORT_SCHEMA_VERSION } from "./constants.js";
import { exportJsonBundle, type ExportCommonOptions } from "./export-json.js";
import { exportMarkdownBundle, type ExportMdOptions } from "./export-md.js";
import { exportSqlite } from "./export-sqlite.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import {
  listFilesRecursive,
  readUtf8FileStrict,
  sha256File,
  toPosixRelPath,
} from "./fs-utils.js";
import type { ExportBundleV1, ExportManifestV1 } from "./types.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "./exclusions.js";
import { isNodeLocalStatePath } from "./node-local-state.js";

const SERIAL = { concurrency: false } as const;

async function corpus(dir: string, files: number): Promise<void> {
  for (let i = 0; i < files; i += 1) {
    const sub = i % 3 === 0 ? "facts" : i % 3 === 1 ? "decisions" : "transcripts";
    const rel = `${sub}/memory-${String(i).padStart(4, "0")}.md`;
    const abs = path.join(dir, ...rel.split("/"));
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(
      abs,
      `---\nid: ${sub}-${i}\ncategory: fact\n---\nbody ${i} ${"filler ".repeat(30 + (i % 40))}\n`,
      "utf-8",
    );
  }
}

/** Verbatim copy of the pre-change export-json record loop. */
async function referenceJsonRecords(
  memoryDirAbs: string,
  outDirAbs: string,
  includeTranscripts: boolean,
): Promise<{ records: ExportBundleV1["records"]; manifestFiles: ExportManifestV1["files"] }> {
  const outputRelPosix = computeTransferOutputRel(memoryDirAbs, outDirAbs);
  const filesAbs = await listFilesRecursive(memoryDirAbs);
  const records: ExportBundleV1["records"] = [];
  const manifestFiles: ExportManifestV1["files"] = [];
  for (const abs of filesAbs) {
    const relPosix = toPosixRelPath(abs, memoryDirAbs);
    if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
    if (isNodeLocalStatePath(relPosix)) continue;
    const { content, sha256, bytes } = await readUtf8FileStrict(abs);
    records.push({ path: relPosix, content });
    manifestFiles.push({ path: relPosix, sha256, bytes });
  }
  return { records, manifestFiles };
}

/** Verbatim copy of the pre-change export-md copy loop (two reads per file). */
async function referenceMdManifest(
  memDirAbs: string,
  outDirAbs: string,
  includeTranscripts: boolean,
): Promise<ExportManifestV1["files"]> {
  const outputRelPosix = computeTransferOutputRel(memDirAbs, outDirAbs);
  const filesAbs = await listFilesRecursive(memDirAbs);
  const manifestFiles: ExportManifestV1["files"] = [];
  for (const abs of filesAbs) {
    const relPosix = toPosixRelPath(abs, memDirAbs);
    if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
    const dstAbs = path.join(outDirAbs, ...relPosix.split("/"));
    await mkdir(path.dirname(dstAbs), { recursive: true });
    const content = await readFile(abs);
    await writeFile(dstAbs, content);
    const { sha256, bytes } = await sha256File(abs);
    manifestFiles.push({ path: relPosix, sha256, bytes });
  }
  return manifestFiles;
}

test(
  "batched JSON export emits byte-identical records and manifest entries",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-export-json-"));
    try {
      const memoryDir = path.join(dir, "mem");
      const outDir = path.join(dir, "out-json");
      await corpus(memoryDir, 60);

      const opts: ExportCommonOptions = {
        memoryDir,
        outDir,
        includeTranscripts: true,
        includeWorkspaceIdentity: false,
        pluginVersion: "test",
      };
      await exportJsonBundle(opts);

      // SAFETY: both files were just written by exportJsonBundle, which emits
      // exactly these schema types.
      const bundle = JSON.parse(await readFile(path.join(outDir, "bundle.json"), "utf-8")) as ExportBundleV1;
      // SAFETY: same just-written exportJsonBundle output; the manifest arm emits
      // exactly this schema type.
      const manifest = JSON.parse(await readFile(path.join(outDir, "manifest.json"), "utf-8")) as ExportManifestV1;
      assert.equal(bundle.manifest.format, EXPORT_FORMAT);
      assert.equal(bundle.manifest.schemaVersion, EXPORT_SCHEMA_VERSION);

      const ref = await referenceJsonRecords(path.resolve(memoryDir), path.resolve(outDir), true);
      assert.deepEqual(bundle.records, ref.records);
      const expected = [...ref.manifestFiles].sort((a, b) => a.path.localeCompare(b.path));
      assert.deepEqual(manifest.files, expected);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "batched Markdown export copies identical bytes and manifest entries",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-export-md-"));
    try {
      const memoryDir = path.join(dir, "mem");
      const outDir = path.join(dir, "out-md");
      const refOutDir = path.join(dir, "out-md-ref");
      await corpus(memoryDir, 60);

      const opts: ExportMdOptions = {
        memoryDir,
        outDir,
        includeTranscripts: true,
        pluginVersion: "test",
      };
      await exportMarkdownBundle(opts);

      // SAFETY: the file was just written by exportMarkdownBundle, which emits
      // exactly this schema type.
      const manifest = JSON.parse(await readFile(path.join(outDir, "manifest.json"), "utf-8")) as ExportManifestV1;
      const refManifestFiles = await referenceMdManifest(path.resolve(memoryDir), refOutDir, true);
      const expected = [...refManifestFiles].sort((a, b) => a.path.localeCompare(b.path));
      assert.deepEqual(manifest.files, expected);

      for (const rel of ["facts/memory-0000.md", "decisions/memory-0001.md", "transcripts/memory-0002.md"]) {
        const got = await readFile(path.join(outDir, ...rel.split("/")));
        const want = await readFile(path.join(memoryDir, ...rel.split("/")));
        assert.deepEqual(got, want, `${rel} must copy byte-identically`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "batched SQLite export lands identical rows",
  SERIAL,
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-export-sqlite-"));
    try {
      const memoryDir = path.join(dir, "mem");
      const outFile = path.join(dir, "out.sqlite");
      await corpus(memoryDir, 30);
      await exportSqlite({
        memoryDir,
        outFile,
        includeTranscripts: true,
        pluginVersion: "test",
      });

      const db = openBetterSqlite3(outFile, { readonly: true });
      try {
        const files = db.prepare("SELECT path_rel, bytes, sha256, content FROM files ORDER BY path_rel").all();
        const memoryDirAbs = path.resolve(memoryDir);
        const outputRelPosix = computeTransferOutputRel(memoryDirAbs, path.resolve(outFile));
        const filesAbs = await listFilesRecursive(memoryDirAbs);
        const expected: Array<{ path_rel: string; bytes: number; sha256: string; content: string }> = [];
        for (const abs of filesAbs) {
          const relPosix = toPosixRelPath(abs, memoryDirAbs);
          if (isTransferPathExcluded(relPosix, { includeTranscripts: true, outputRelPosix })) continue;
          if (isNodeLocalStatePath(relPosix)) continue;
          const { content, sha256, bytes } = await readUtf8FileStrict(abs);
          expected.push({ path_rel: relPosix, bytes, sha256, content });
        }
        expected.sort((a, b) => a.path_rel.localeCompare(b.path_rel));
        assert.deepEqual(files, expected);
      } finally {
        db.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
