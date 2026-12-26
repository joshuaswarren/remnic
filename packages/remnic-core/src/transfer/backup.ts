import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { BACKUP_BUNDLE_FORMAT, type BackupRecord, decodeBackupBundle, encodeBackupRecord } from "./backup-bundle.js";
import { exportMarkdownBundle } from "./export-md.js";
import { decryptCapsuleFileInMemory, writeEncryptedCapsule } from "./capsule-crypto.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "./exclusions.js";
import {
  assertIsDirectoryNotSymlink,
  fileExists,
  fromPosixRelPath,
  listFilesRecursive,
  prepareSafeArchiveRoot,
  toPosixRelPath,
  writeSafeArchiveTarget,
} from "./fs-utils.js";
import { isSqliteDatabase, snapshotSqliteDatabase, SQLITE_SIDECAR_SUFFIXES } from "./sqlite-snapshot.js";

export interface BackupOptions {
  memoryDir: string;
  outDir: string;
  includeTranscripts?: boolean;
  retentionDays?: number;
  pluginVersion: string;
  /**
   * When `true`, produce an encrypted backup archive instead of a plaintext
   * directory. The secure-store keyring for `memoryDir` must be unlocked.
   *
   * An encrypted backup is a single `.backup.json.gz.enc` file instead of a
   * timestamped directory. It contains a gzip-compressed JSON bundle
   * (`backup-bundle.ts`) sealed with AES-256-GCM. Files that are not UTF-8 text
   * are carried as base64, so every file restores to the bytes it had. SQLite
   * databases are captured as a consistent snapshot without their sidecar files.
   * Read it back with {@link restoreEncryptedBackup}.
   *
   * Default: `false`.
   */
  encrypt?: boolean;
}

function timestampDirName(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

export async function backupMemoryDir(opts: BackupOptions): Promise<string> {
  const outDirAbs = path.resolve(opts.outDir);
  await mkdir(outDirAbs, { recursive: true });
  const ts = timestampDirName(new Date());

  if (opts.encrypt === true) {
    // Encrypted backup: produce a single <timestamp>.backup.json.gz.enc file.
    // The bundle is built, gzipped and sealed in memory, so a crash cannot
    // leave a plaintext archive in the backup directory.
    const memoryDirAbs = path.resolve(opts.memoryDir);
    const outputRelPosix = computeTransferOutputRel(memoryDirAbs, outDirAbs);
    const filesAbs = await listFilesRecursive(memoryDirAbs);
    const includeTranscripts = opts.includeTranscripts === true;

    const records: BackupRecord[] = [];
    // A snapshot already holds what the sidecar files hold. The list is sorted,
    // so a database always comes before its sidecar files.
    const sqliteSidecars = new Set<string>();
    for (const abs of filesAbs) {
      if (sqliteSidecars.has(abs)) continue;
      const relPosix = toPosixRelPath(abs, memoryDirAbs);
      if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
      try {
        let raw: Buffer = await readFile(abs);
        if (isSqliteDatabase(raw)) {
          raw = await snapshotSqliteDatabase(abs, raw);
          for (const suffix of SQLITE_SIDECAR_SUFFIXES) sqliteSidecars.add(`${abs}${suffix}`);
        }
        records.push(encodeBackupRecord(relPosix, raw));
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`backupMemoryDir: cannot back up '${relPosix}': ${reason}`, { cause });
      }
    }
    records.sort((a, b) => a.path.localeCompare(b.path));

    const bundle = {
      format: BACKUP_BUNDLE_FORMAT,
      createdAt: new Date().toISOString(),
      pluginVersion: opts.pluginVersion,
      records,
    };

    const encPath = path.join(outDirAbs, `${ts}.backup.json.gz.enc`);
    await writeEncryptedCapsule(gzipSync(Buffer.from(JSON.stringify(bundle), "utf-8")), encPath, opts.memoryDir);

    if (opts.retentionDays && opts.retentionDays > 0) {
      await enforceRetention(outDirAbs, opts.retentionDays);
    }

    return encPath;
  }

  const backupDir = path.join(outDirAbs, ts);

  await exportMarkdownBundle({
    memoryDir: opts.memoryDir,
    outDir: backupDir,
    includeTranscripts: opts.includeTranscripts,
    pluginVersion: opts.pluginVersion,
  });

  if (opts.retentionDays && opts.retentionDays > 0) {
    await enforceRetention(outDirAbs, opts.retentionDays);
  }

  return backupDir;
}

export interface RestoreEncryptedBackupOptions {
  /** The `.backup.json.gz.enc` file, under the name it was created with (the name is authenticated). */
  archivePath: string;
  /** Directory to restore into. It must be empty or not exist yet. */
  targetDir: string;
  /** Memory directory whose unlocked secure-store holds the key. Not needed with `passphrase`. */
  memoryDir?: string;
  passphrase?: string;
}

export interface RestoreEncryptedBackupResult {
  targetDir: string;
  restored: string[];
  /** Files that the older, lossy backup format has probably damaged. Empty for current backups. */
  possiblyDamaged: string[];
}

/**
 * Restore an archive made by {@link backupMemoryDir} with `encrypt: true`.
 * The whole archive is decrypted and verified first. The files are then written
 * to a private directory beside the target, which takes the target's place only
 * when it is complete, so a failed restore leaves the target as it was.
 */
export async function restoreEncryptedBackup(
  opts: RestoreEncryptedBackupOptions,
): Promise<RestoreEncryptedBackupResult> {
  const errorPrefix = "restoreEncryptedBackup";
  const gz = await decryptCapsuleFileInMemory(path.resolve(opts.archivePath), opts.memoryDir, {
    passphrase: opts.passphrase,
  });
  const { files, possiblyDamaged } = decodeBackupBundle(gunzipSync(gz).toString("utf-8"), errorPrefix);

  const targetDir = path.resolve(opts.targetDir);
  if (await fileExists(targetDir)) {
    await assertIsDirectoryNotSymlink(targetDir, errorPrefix, "targetDir");
    if ((await readdir(targetDir)).length > 0) {
      throw new Error(`${errorPrefix}: 'targetDir' must be empty: ${targetDir}`);
    }
    // Windows cannot rename onto an existing directory, and removing it first
    // could lose it when the rename then fails.
    if (process.platform === "win32") {
      throw new Error(`${errorPrefix}: on Windows, 'targetDir' must not exist yet: ${targetDir}`);
    }
  }

  const parentDir = path.dirname(targetDir);
  const firstCreatedDir = await mkdir(parentDir, { recursive: true });
  let stagingDir: string | undefined;
  try {
    stagingDir = await mkdtemp(`${targetDir}.restore-`);
    const root = await prepareSafeArchiveRoot(stagingDir, errorPrefix, "targetDir");
    for (const file of files) {
      // Paths are unique in the archive, but a case-insensitive file system can
      // still map two of them to one file.
      if (await fileExists(path.join(root.abs, fromPosixRelPath(file.path)))) {
        throw new Error(`${errorPrefix}: '${file.path}' names a file that is already restored on this file system`);
      }
      await writeSafeArchiveTarget(root, file.path, file.content);
    }
    // Replaces an empty target in one step, and refuses one that something else
    // filled in the meantime.
    await rename(stagingDir, targetDir);
  } catch (error) {
    if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (firstCreatedDir) await removeEmptyDirs(parentDir, firstCreatedDir).catch(() => undefined);
    throw error;
  }
  return { targetDir, restored: files.map((file) => file.path), possiblyDamaged };
}

/** Remove `dir` and its parents up to `topDir`. Rejects at the first one that is not empty. */
async function removeEmptyDirs(dir: string, topDir: string): Promise<void> {
  await rmdir(dir);
  if (path.relative(topDir, dir) !== "") await removeEmptyDirs(path.dirname(dir), topDir);
}

async function enforceRetention(outDirAbs: string, retentionDays: number): Promise<void> {
  const entries = await readdir(outDirAbs, { withFileTypes: true });
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  for (const ent of entries) {
    const name = ent.name;

    // --- Plaintext backup directories ---
    // Directory names are ISO8601 with [: .] replaced by "-" to be filesystem-friendly.
    // Example: 2026-02-11T05-06-07-123Z => 2026-02-11T05:06:07.123Z
    if (ent.isDirectory()) {
      const m = name.match(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
      );
      const iso = m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : null;
      const tsMs = iso ? Date.parse(iso) : NaN;
      if (!Number.isFinite(tsMs)) continue;
      if (tsMs < cutoffMs) {
        await rm(path.join(outDirAbs, name), { recursive: true, force: true });
      }
      continue;
    }

    // --- Encrypted backup files (.backup.json.gz.enc) ---
    // Same timestamp pattern in the filename prefix. (Codex P2 / Cursor — the
    // original sweep skipped non-directory entries, leaving encrypted backups
    // to accumulate indefinitely when retention is enabled.)
    if (ent.isFile() && name.endsWith(".backup.json.gz.enc")) {
      const m = name.match(
        /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/,
      );
      const iso = m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : null;
      const tsMs = iso ? Date.parse(iso) : NaN;
      if (!Number.isFinite(tsMs)) continue;
      if (tsMs < cutoffMs) {
        await rm(path.join(outDirAbs, name), { force: true });
      }
    }
  }
}
