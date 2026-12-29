import path from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { EXPORT_FORMAT, EXPORT_SCHEMA_VERSION } from "./constants.js";
import { listFilesRecursive, readUtf8FileStrict, sha256String, toPosixRelPath, writeJsonFile } from "./fs-utils.js";
import type { ExportBundleV1, ExportManifestV1, ExportMemoryRecordV1 } from "./types.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "./exclusions.js";
import { isNodeLocalStatePath } from "./node-local-state.js";
import { mapInBatches } from "../map-in-batches.js";

export interface ExportCommonOptions {
  memoryDir: string;
  outDir: string;
  includeTranscripts?: boolean;
  includeWorkspaceIdentity?: boolean;
  workspaceDir?: string;
  pluginVersion: string;
}

export async function exportJsonBundle(opts: ExportCommonOptions): Promise<void> {
  const includeTranscripts = opts.includeTranscripts === true;
  const outDirAbs = path.resolve(opts.outDir);
  await mkdir(outDirAbs, { recursive: true });

  const memoryDirAbs = path.resolve(opts.memoryDir);
  const outputRelPosix = computeTransferOutputRel(memoryDirAbs, outDirAbs);
  const filesAbs = await listFilesRecursive(memoryDirAbs);

  const records: ExportMemoryRecordV1[] = [];
  const manifestFiles: ExportManifestV1["files"] = [];

  // Eligibility is cheap sync work — resolve it up front so the per-file
  // reads below can run in batches instead of one serialized round-trip.
  const eligible: Array<{ abs: string; relPosix: string }> = [];
  for (const abs of filesAbs) {
    const relPosix = toPosixRelPath(abs, memoryDirAbs);
    if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
    if (isNodeLocalStatePath(relPosix)) continue;
    eligible.push({ abs, relPosix });
  }

  // Order is preserved by mapInBatches, so records/manifest land exactly
  // where the old serialized loop put them.
  const reads = await mapInBatches(eligible, (f) => readUtf8FileStrict(f.abs));
  for (let i = 0; i < eligible.length; i += 1) {
    const relPosix = eligible[i].relPosix;
    const { content, sha256, bytes } = reads[i];
    records.push({ path: relPosix, content });
    manifestFiles.push({ path: relPosix, sha256, bytes });
  }

  // Optionally include workspace identity file (outside memoryDir).
  if (opts.includeWorkspaceIdentity !== false && opts.workspaceDir) {
    const identityPath = path.join(opts.workspaceDir, "IDENTITY.md");
    try {
      const content = await readFile(identityPath, "utf-8");
      const relPath = "workspace/IDENTITY.md";
      records.push({ path: relPath, content });
      const { sha256, bytes } = sha256String(content);
      manifestFiles.push({ path: relPath, sha256, bytes });
    } catch {
      // identity optional
    }
  }

  const manifest: ExportManifestV1 = {
    format: EXPORT_FORMAT,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    pluginVersion: opts.pluginVersion,
    includesTranscripts: includeTranscripts,
    files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };

  const bundle: ExportBundleV1 = { manifest, records };

  await writeJsonFile(path.join(outDirAbs, "manifest.json"), manifest);
  await writeJsonFile(path.join(outDirAbs, "bundle.json"), bundle);
}
