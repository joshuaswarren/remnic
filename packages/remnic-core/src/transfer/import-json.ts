import path from "node:path";
import { bumpMemoryCorpusVersionForDir } from "../memory-corpus-version.js";
import { ExportBundleV1Schema } from "./types.js";
import {
  fileExists,
  prepareSafeArchiveRoot,
  readJsonFile,
  resolveSafeArchiveTarget,
  type SafeArchiveRoot,
  writeSafeArchiveTarget,
} from "./fs-utils.js";
import { parseConflictPolicy, type ConflictPolicy } from "./conflict-policy.js";
import { validateExportBundleRecords } from "./integrity.js";
import { isNodeLocalStatePath } from "./node-local-state.js";

export type { ConflictPolicy };

export interface ImportJsonOptions {
  targetMemoryDir: string;
  fromDir: string;
  conflict?: ConflictPolicy;
  dryRun?: boolean;
  workspaceDir?: string;
}

function normalizeForDedupe(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export async function importJsonBundle(opts: ImportJsonOptions): Promise<{ written: number; skipped: number }> {
  const conflict = parseConflictPolicy(opts.conflict, "importJsonBundle");
  const fromDirAbs = path.resolve(opts.fromDir);
  const bundlePath = path.join(fromDirAbs, "bundle.json");
  const bundle = ExportBundleV1Schema.parse(await readJsonFile(bundlePath));
  validateExportBundleRecords(bundle.manifest, bundle.records, "importJsonBundle");

  const memDirAbs = path.resolve(opts.targetMemoryDir);
  const memoryRoot = await prepareSafeArchiveRoot(
    memDirAbs,
    "importJsonBundle",
    "targetMemoryDir",
  );
  const written: Array<{ root: SafeArchiveRoot; relPath: string; content: string }> = [];

  let skipped = 0;
  let workspaceRoot: SafeArchiveRoot | null = null;

  for (const rec of bundle.records) {
    const isWorkspace = rec.path.startsWith("workspace/");
    let writeRoot: SafeArchiveRoot;
    let writeRelPath: string;
    let absTarget: string;
    if (isWorkspace) {
      if (!opts.workspaceDir) {
        skipped += 1;
        continue;
      }
      workspaceRoot ??= await prepareSafeArchiveRoot(
        path.resolve(opts.workspaceDir),
        "importJsonBundle",
        "workspaceDir",
      );
      writeRoot = workspaceRoot;
      writeRelPath = rec.path.slice("workspace/".length);
      absTarget = await resolveSafeArchiveTarget(
        workspaceRoot,
        writeRelPath,
      );
    } else {
      writeRoot = memoryRoot;
      writeRelPath = rec.path;
      absTarget = await resolveSafeArchiveTarget(writeRoot, writeRelPath);
      if (isNodeLocalStatePath(writeRelPath)) {
        skipped += 1;
        continue;
      }
    }

    const exists = await fileExists(absTarget);
    if (exists) {
      if (conflict === "skip") {
        skipped += 1;
        continue;
      }
      if (conflict === "dedupe") {
        try {
          const existing = await (await import("node:fs/promises")).readFile(absTarget, "utf-8");
          if (normalizeForDedupe(existing) === normalizeForDedupe(rec.content)) {
            skipped += 1;
            continue;
          }
        } catch {
          // if can't read, fall through to overwrite
        }
      }
      // overwrite: proceed
    }

    written.push({ root: writeRoot, relPath: writeRelPath, content: rec.content });
  }

  if (opts.dryRun) {
    return { written: 0, skipped };
  }

  try {
    for (const w of written) {
      await writeSafeArchiveTarget(w.root, w.relPath, w.content);
    }
  } finally {
    // Also after a failed write: the records before it are on disk, and a
    // process with a warm cache must read them.
    if (written.some((w) => w.root === memoryRoot)) bumpMemoryCorpusVersionForDir(memDirAbs);
  }

  return { written: written.length, skipped };
}

export function looksLikeEngramJsonExport(fromDir: string): Promise<boolean> {
  const dir = path.resolve(fromDir);
  return Promise.all([
    fileExists(path.join(dir, "manifest.json")),
    fileExists(path.join(dir, "bundle.json")),
  ]).then(([m, b]) => m && b);
}
