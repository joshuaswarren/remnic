import { z } from "zod";

import { decodeUtf8Strict, sha256Bytes, validateArchiveRelativePath } from "./fs-utils.js";

/** Format written by `backup --encrypt`. Every record carries a checksum of the file's bytes. */
export const BACKUP_BUNDLE_FORMAT = "remnic.backup.v2";

/**
 * Format written by older builds. It read every file as loose UTF-8 and kept no
 * checksum, so bytes that were not UTF-8 are already lost as U+FFFD (#4069).
 */
const LEGACY_BACKUP_BUNDLE_FORMAT = "remnic.backup.v1";

const BackupRecordSchema = z.object({
  path: z.string(),
  encoding: z.enum(["utf8", "base64"]),
  content: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
});

const BackupBundleSchema = z.discriminatedUnion("format", [
  z.object({ format: z.literal(BACKUP_BUNDLE_FORMAT), records: z.array(BackupRecordSchema) }),
  z.object({
    format: z.literal(LEGACY_BACKUP_BUNDLE_FORMAT),
    records: z.array(z.object({ path: z.string(), content: z.string() })),
  }),
]);

export type BackupRecord = z.infer<typeof BackupRecordSchema>;

export interface DecodedBackupBundle {
  files: Array<{ path: string; content: Buffer }>;
  /** Files from a v1 bundle that contain U+FFFD, the mark that v1 left in place of lost bytes. */
  possiblyDamaged: string[];
}

/** Encode one file. Throws for a path that {@link decodeBackupBundle} would refuse. */
export function encodeBackupRecord(relPath: string, raw: Buffer): BackupRecord {
  validateArchiveRelativePath(relPath, "encodeBackupRecord");
  const text = decodeUtf8Strict(raw);
  return {
    path: relPath,
    ...(text === null
      ? { encoding: "base64" as const, content: raw.toString("base64") }
      : { encoding: "utf8" as const, content: text }),
    ...sha256Bytes(raw),
  };
}

/** Decode a backup bundle, refusing it as a whole when any record is unsafe or fails its checksum. */
export function decodeBackupBundle(json: string, errorPrefix: string): DecodedBackupBundle {
  const parsed = BackupBundleSchema.safeParse(JSON.parse(json));
  if (!parsed.success) {
    throw new Error(`${errorPrefix}: archive is not a Remnic backup bundle: ${parsed.error.message}`);
  }
  const bundle = parsed.data;

  const seen = new Set<string>();
  for (const record of bundle.records) {
    validateArchiveRelativePath(record.path, errorPrefix);
    if (seen.has(record.path)) {
      throw new Error(`${errorPrefix}: archive holds '${record.path}' more than once`);
    }
    seen.add(record.path);
  }

  if (bundle.format === LEGACY_BACKUP_BUNDLE_FORMAT) {
    return {
      files: bundle.records.map((r) => ({ path: r.path, content: Buffer.from(r.content, "utf-8") })),
      possiblyDamaged: bundle.records.filter((r) => r.content.includes("\uFFFD")).map((r) => r.path),
    };
  }

  const files = bundle.records.map((record) => {
    const content = Buffer.from(record.content, record.encoding);
    const actual = sha256Bytes(content);
    if (actual.sha256 !== record.sha256 || actual.bytes !== record.bytes) {
      throw new Error(`${errorPrefix}: checksum mismatch for '${record.path}'`);
    }
    return { path: record.path, content };
  });
  return { files, possiblyDamaged: [] };
}
