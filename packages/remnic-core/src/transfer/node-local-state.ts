import path from "node:path";
import { matchesOfflineSyncDefaultExclude } from "../offline-sync-exclude-globs.js";

// `state/.memory-corpus-version.log`, `state/.entity-mention-epoch.log` and
// the other append-only logs whose byte size is a version number. Matched by
// name shape, so a `-version` or `-epoch` log added later is covered.
// Case-insensitive because APFS and NTFS resolve a differently cased path to
// the same file.
const VERSION_SENTINEL_PATTERN = /(?:^|\/)state\/\.[a-z-]{1,64}-(?:version|epoch)\.log$/i;

/**
 * True for a version sentinel under a `state/` directory. Warm caches are
 * keyed on its size, so it may only grow. A copy from another directory counts
 * that directory's writes: writing it here can move the version backwards, and
 * a cache filled at the lower version then matches again.
 */
export function isVersionSentinelPath(relPosix: string): boolean {
  return VERSION_SENTINEL_PATTERN.test(path.posix.normalize(relPosix));
}

/**
 * True for state that belongs to one node and never travels in an archive of
 * text records (capsule, JSON, SQLite). Exporters leave it out. Importers
 * refuse it too, because archives written by earlier versions carry it.
 *
 * Markdown bundles do not use this rule: backups are made with them, so they
 * keep the SQLite databases. Their importer refuses version sentinels only.
 */
export function isNodeLocalStatePath(relPosix: string): boolean {
  return isVersionSentinelPath(relPosix) || matchesOfflineSyncDefaultExclude(path.posix.normalize(relPosix));
}
