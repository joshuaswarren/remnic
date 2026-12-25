import path from "node:path";
import { mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { BACKUP_BUNDLE_FORMAT, type BackupRecord, decodeBackupBundle, encodeBackupRecord } from "./backup-bundle.js";
import { exportMarkdownBundle } from "./export-md.js";
import { decryptCapsuleFileInMemory, encryptCapsuleFile } from "./capsule-crypto.js";
import { computeTransferOutputRel, isTransferPathExcluded } from "./exclusions.js";
import { listFilesRecursive, prepareSafeArchiveRoot, toPosixRelPath, writeSafeArchiveTarget } from "./fs-utils.js";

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
   * are carried as base64, so every file restores to the bytes it had. Read it
   * back with {@link restoreEncryptedBackup}.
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
    // We collect the memory directory records manually, gzip them, write a
    // temp plaintext archive, encrypt it, then remove the plaintext.
    // Per gotcha #54: write the encrypted file before removing the plaintext
    // so a crash mid-encrypt cannot destroy the only readable copy.
    const memoryDirAbs = path.resolve(opts.memoryDir);
    const outputRelPosix = computeTransferOutputRel(memoryDirAbs, outDirAbs);
    const filesAbs = await listFilesRecursive(memoryDirAbs);
    const includeTranscripts = opts.includeTranscripts === true;

    const records: BackupRecord[] = [];
    for (const abs of filesAbs) {
      const relPosix = toPosixRelPath(abs, memoryDirAbs);
      if (isTransferPathExcluded(relPosix, { includeTranscripts, outputRelPosix })) continue;
      try {
        records.push(encodeBackupRecord(relPosix, await readFile(abs)));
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

    const tempGzPath = path.join(outDirAbs, `${ts}.backup.json.gz`);
    const gz = gzipSync(Buffer.from(JSON.stringify(bundle), "utf-8"));
    await writeFile(tempGzPath, gz);

    // Encrypt and remove plaintext.
    let encPath: string;
    try {
      ({ encPath } = await encryptCapsuleFile({
        sourceGzPath: tempGzPath,
        memoryDir: opts.memoryDir,
      }));
      await unlink(tempGzPath);
    } catch (error) {
      try {
        await unlink(tempGzPath);
      } catch {
        // Best-effort cleanup: do not leave a plaintext backup after failed encryption.
      }
      throw error;
    }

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
 * The whole archive is decrypted and verified before the first file is written.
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
  await mkdir(targetDir, { recursive: true });
  const root = await prepareSafeArchiveRoot(targetDir, errorPrefix, "targetDir");
  if ((await readdir(root.abs)).length > 0) {
    throw new Error(`${errorPrefix}: 'targetDir' must be empty: ${root.abs}`);
  }

  for (const file of files) {
    await writeSafeArchiveTarget(root, file.path, file.content);
  }
  return { targetDir, restored: files.map((file) => file.path), possiblyDamaged };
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
