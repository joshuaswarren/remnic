/**
 * The entity files of each store as they were last read, so that a changed
 * entity does not make the next read parse all the others again.
 *
 * A file is reused only while its stamp is the same. The stamp holds the inode
 * and the change time besides size and modification time, so a replaced file is
 * noticed even if its old modification time was restored. Files that changed
 * just before they were read are left out: within one tick of the file system
 * clock a second change would not show.
 */
import { beginScanSnapshot, isHotReuseAllowed, isScanForgotten } from "../hot-cache-retention.js";
import type { EntityFile } from "../types.js";

export interface ReadEntityFile {
  /** The file's stamp when it was read, see `scanEntitiesDir`. */
  stamp: string;
  id: string;
  content: string;
  entity: EntityFile;
}

const NOTHING: ReadonlyMap<string, ReadEntityFile> = new Map();
const filesByDir = new Map<string, { key: string; files: ReadonlyMap<string, ReadEntityFile> }>();

/**
 * `key` names everything besides the file that shapes the result: the
 * encryption key identity and the entity schemas.
 */
export function reusableEntityFiles(baseDir: string, key: string): ReadonlyMap<string, ReadEntityFile> {
  const entry = isHotReuseAllowed(baseDir) ? filesByDir.get(baseDir) : undefined;
  return entry?.key === key ? entry.files : NOTHING;
}

/** The files one read collects. Tied to its start, so that a release meanwhile is noticed. */
export function beginEntityFiles(baseDir: string): Map<string, ReadEntityFile> {
  return beginScanSnapshot<ReadEntityFile>(baseDir);
}

export function keepEntityFiles(baseDir: string, key: string, files: Map<string, ReadEntityFile>): void {
  if (!isHotReuseAllowed(baseDir) || isScanForgotten(baseDir, files)) return;
  filesByDir.set(baseDir, { key, files });
}

/** After a changed encryption key or a purge the text must not stay in this process. */
export function forgetEntityFiles(baseDir: string): void {
  filesByDir.delete(baseDir);
}

export function clearEntityFiles(): void {
  filesByDir.clear();
}
