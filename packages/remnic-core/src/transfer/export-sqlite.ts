import path from "node:path";
import { mkdir } from "node:fs/promises";
import { SQLITE_SCHEMA_VERSION, SQLITE_TABLES_SQL } from "./sqlite-schema.js";
import { listFilesRecursive, readUtf8FileStrict, toPosixRelPath } from "./fs-utils.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "./exclusions.js";
import { isNodeLocalStatePath } from "./node-local-state.js";
import { mapInBatches } from "../map-in-batches.js";

export interface ExportSqliteOptions {
  memoryDir: string;
  outFile: string;
  includeTranscripts?: boolean;
  pluginVersion: string;
}

export async function exportSqlite(opts: ExportSqliteOptions): Promise<void> {
  const includeTranscripts = opts.includeTranscripts === true;
  const memDirAbs = path.resolve(opts.memoryDir);
  const outAbs = path.resolve(opts.outFile);
  const outputRelPosix = computeTransferOutputRel(memDirAbs, outAbs);

  const filesAbs = await listFilesRecursive(memDirAbs);
  // Eligibility is cheap sync work — resolve it up front so the per-file
  // reads below can run in batches instead of one serialized round-trip.
  const eligible: Array<{ abs: string; relPosix: string }> = [];
  for (const abs of filesAbs) {
    const relPosix = toPosixRelPath(abs, memDirAbs);
    if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
    if (isNodeLocalStatePath(relPosix)) continue;
    eligible.push({ abs, relPosix });
  }
  const reads = await mapInBatches(eligible, (f) => readUtf8FileStrict(f.abs));
  const rows = eligible.map(({ relPosix }, i) => ({
    rel: relPosix,
    bytes: reads[i].bytes,
    sha256: reads[i].sha256,
    content: reads[i].content,
  }));

  await mkdir(path.dirname(outAbs), { recursive: true });

  const db = openBetterSqlite3(outAbs);
  try {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(SQLITE_TABLES_SQL);

    const insertMeta = db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)");
    const insertFile = db.prepare(
      "INSERT OR REPLACE INTO files(path_rel, bytes, sha256, content) VALUES (?,?,?,?)",
    );

    const tx = db.transaction((rows: Array<{ rel: string; bytes: number; sha256: string; content: string }>) => {
      db.prepare("DELETE FROM meta").run();
      db.prepare("DELETE FROM files").run();
      insertMeta.run("schemaVersion", String(SQLITE_SCHEMA_VERSION));
      insertMeta.run("createdAt", new Date().toISOString());
      insertMeta.run("pluginVersion", opts.pluginVersion);
      insertMeta.run("includesTranscripts", includeTranscripts ? "true" : "false");
      for (const r of rows) insertFile.run(r.rel, r.bytes, r.sha256, r.content);
    });

    tx(rows);
  } finally {
    db.close();
  }
}
