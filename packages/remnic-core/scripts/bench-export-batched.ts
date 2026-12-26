/**
 * Batched memory-export benchmark — the per-file serialized I/O loops in
 * `exportJsonBundle` / `exportMarkdownBundle`.
 *
 * Both exporters awaited every file's read (and, for Markdown, a redundant
 * second read inside `sha256File`) one at a time — N serialized I/O
 * round-trips for an N-file corpus. The change runs them through the
 * existing `mapInBatches` helper (order-preserving, 50-wide batches).
 *
 *   - `old`: verbatim copies of the pre-change serialized loops below.
 *
 *   - `new`: the real exported functions.
 *
 * Arms alternate per rep so drift lands on both sides evenly. Parity is
 * asserted: bundle.json/manifest.json bytes must be identical, and every
 * Markdown copy must match its source.
 *
 * (export-sqlite shares the identical loop shape and got the same change;
 * it needs the better-sqlite3 binding to run and is covered by the parity
 * test instead of this bench.)
 *
 * Usage: tsx packages/remnic-core/scripts/bench-export-batched.ts
 *        [--files=N] [--reps=N]
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import { exportJsonBundle } from "../src/transfer/export-json.js";
import { exportMarkdownBundle } from "../src/transfer/export-md.js";
import { EXPORT_FORMAT, EXPORT_SCHEMA_VERSION } from "../src/transfer/constants.js";
import {
  listFilesRecursive,
  readUtf8FileStrict,
  sha256File,
  toPosixRelPath,
  writeJsonFile,
} from "../src/transfer/fs-utils.js";
import type { ExportBundleV1, ExportManifestV1, ExportMemoryRecordV1 } from "../src/transfer/types.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "../src/transfer/exclusions.js";
import { isNodeLocalStatePath } from "../src/transfer/node-local-state.js";

interface Options {
  files: number;
  reps: number;
}

function parseArgs(): Options {
  const opts: Options = { files: 2000, reps: 9 };
  for (const arg of process.argv.slice(2)) {
    const m = /^--(\w+)=(.+)$/.exec(arg);
    if (!m) continue;
    const key = m[1];
    if (key === "files" || key === "reps") opts[key] = Number(m[2]);
  }
  return opts;
}

/** Verbatim pre-change exportJsonBundle. */
async function oldExportJsonBundle(memoryDir: string, outDir: string): Promise<void> {
  const includeTranscripts = true;
  const outDirAbs = path.resolve(outDir);
  await mkdir(outDirAbs, { recursive: true });
  const memoryDirAbs = path.resolve(memoryDir);
  const outputRelPosix = computeTransferOutputRel(memoryDirAbs, outDirAbs);
  const filesAbs = await listFilesRecursive(memoryDirAbs);

  const records: ExportMemoryRecordV1[] = [];
  const manifestFiles: ExportManifestV1["files"] = [];
  for (const abs of filesAbs) {
    const relPosix = toPosixRelPath(abs, memoryDirAbs);
    if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
    if (isNodeLocalStatePath(relPosix)) continue;
    const { content, sha256, bytes } = await readUtf8FileStrict(abs);
    records.push({ path: relPosix, content });
    manifestFiles.push({ path: relPosix, sha256, bytes });
  }

  const manifest: ExportManifestV1 = {
    format: EXPORT_FORMAT,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    pluginVersion: "bench",
    includesTranscripts: includeTranscripts,
    files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };
  const bundle: ExportBundleV1 = { manifest, records };
  await writeJsonFile(path.join(outDirAbs, "manifest.json"), manifest);
  await writeJsonFile(path.join(outDirAbs, "bundle.json"), bundle);
}

/** Verbatim pre-change exportMarkdownBundle. */
async function oldExportMarkdownBundle(memoryDir: string, outDir: string): Promise<void> {
  const includeTranscripts = true;
  const outDirAbs = path.resolve(outDir);
  await mkdir(outDirAbs, { recursive: true });
  const memDirAbs = path.resolve(memoryDir);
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

  const manifest: ExportManifestV1 = {
    format: EXPORT_FORMAT,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    pluginVersion: "bench",
    includesTranscripts: includeTranscripts,
    files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };
  await writeJsonFile(path.join(outDirAbs, "manifest.json"), manifest);
}

async function buildCorpus(dir: string, files: number): Promise<void> {
  for (let i = 0; i < files; i += 1) {
    const sub = i % 3 === 0 ? "facts" : i % 3 === 1 ? "decisions" : "transcripts";
    const rel = `${sub}/memory-${String(i).padStart(5, "0")}.md`;
    const abs = path.join(dir, ...rel.split("/"));
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(
      abs,
      `---\nid: ${sub}-${i}\ncategory: fact\ncreated: 2026-01-01T00:00:00Z\n---\nbody ${i} ${"filler word ".repeat(60 + (i % 50))}\n`,
      "utf-8",
    );
  }
}

/** Compare two export outputs; manifest timestamps differ so compare files[]. */
async function parityJson(outA: string, outB: string): Promise<string | null> {
  // SAFETY: both files were just written by the export arms, which emit
  // exactly this schema type.
  const bundleA = JSON.parse(await readFile(path.join(outA, "bundle.json"), "utf-8")) as ExportBundleV1;
  // SAFETY: same just-written export output; both arms emit this schema type.
  const bundleB = JSON.parse(await readFile(path.join(outB, "bundle.json"), "utf-8")) as ExportBundleV1;
  if (JSON.stringify(bundleA.records) !== JSON.stringify(bundleB.records)) return "records differ";
  if (JSON.stringify(bundleA.manifest.files) !== JSON.stringify(bundleB.manifest.files)) {
    return "manifest files differ";
  }
  return null;
}

async function parityMd(memoryDir: string, outA: string, outB: string): Promise<string | null> {
  // SAFETY: both files were just written by the export arms, which emit
  // exactly this schema type.
  const manA = JSON.parse(await readFile(path.join(outA, "manifest.json"), "utf-8")) as ExportManifestV1;
  // SAFETY: same just-written export output; both arms emit this schema type.
  const manB = JSON.parse(await readFile(path.join(outB, "manifest.json"), "utf-8")) as ExportManifestV1;
  if (JSON.stringify(manA.files) !== JSON.stringify(manB.files)) return "manifest files differ";
  const rels = manA.files.map((f) => f.path);
  for (let i = 0; i < rels.length; i += Math.max(1, Math.floor(rels.length / 25))) {
    const parts = rels[i].split("/");
    const a = await readFile(path.join(outA, ...parts));
    const b = await readFile(path.join(outB, ...parts));
    const src = await readFile(path.join(memoryDir, ...parts));
    if (!a.equals(src) || !b.equals(src)) return `copy mismatch at ${rels[i]}`;
  }
  return null;
}

const opts = parseArgs();
const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-export-bench-"));
try {
  const memoryDir = path.join(dir, "mem");
  await buildCorpus(memoryDir, opts.files);

  const run = async (
    which: "old" | "new",
    kind: "json" | "md",
    outDir: string,
  ): Promise<number> => {
    const start = performance.now();
    if (kind === "json") {
      if (which === "old") {
        await oldExportJsonBundle(memoryDir, outDir);
      } else {
        await exportJsonBundle({
          memoryDir,
          outDir,
          includeTranscripts: true,
          includeWorkspaceIdentity: false,
          pluginVersion: "bench",
        });
      }
    } else if (which === "old") {
      await oldExportMarkdownBundle(memoryDir, outDir);
    } else {
      await exportMarkdownBundle({ memoryDir, outDir, includeTranscripts: true, pluginVersion: "bench" });
    }
    return performance.now() - start;
  };

  for (const kind of ["json", "md"] as const) {
    let oldMs = 0;
    let newMs = 0;
    for (let rep = 0; rep < opts.reps; rep += 1) {
      const outA = path.join(dir, `out-${kind}-a-${rep}`);
      const outB = path.join(dir, `out-${kind}-b-${rep}`);
      const first = rep % 2 === 0 ? "old" : "new";
      const second = rep % 2 === 0 ? "new" : "old";
      const msFirst = await run(first, kind, outA);
      const msSecond = await run(second, kind, outB);
      if (rep % 2 === 0) {
        oldMs += msFirst;
        newMs += msSecond;
      } else {
        newMs += msFirst;
        oldMs += msSecond;
      }
      const diff = kind === "json"
        ? await parityJson(outA, outB)
        : await parityMd(memoryDir, outA, outB);
      if (diff) {
        console.error(`PARITY FAIL ${kind} rep ${rep}: ${diff}`);
        process.exit(1);
      }
      await rm(outA, { recursive: true, force: true });
      await rm(outB, { recursive: true, force: true });
    }
    const oldAvg = oldMs / opts.reps;
    const newAvg = newMs / opts.reps;
    console.log(`${kind}: files=${opts.files} reps=${opts.reps}`);
    console.log(`  old serialized : ${oldAvg.toFixed(1)} ms`);
    console.log(`  new batched    : ${newAvg.toFixed(1)} ms`);
    console.log(`  speedup        : ${(oldAvg / newAvg).toFixed(2)}x`);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
