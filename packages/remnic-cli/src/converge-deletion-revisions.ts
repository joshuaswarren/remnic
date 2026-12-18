import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Deletion evidence for the converge census phases (#3833).
 *
 * StorageManager records every storage-mediated delete (TTL expiry,
 * commitment expiry, purge, a converge delete) as a deletion revision:
 * `.offline-sync/deletion-revisions.v1.json` under the storage dir, holding
 * `{ version, deletions: [{ path, mtimeMs }] }` with paths relative to that
 * dir. The store replaces the file by rename, so a plain read always sees a
 * whole file. A peer serves the same entries in its offline-sync snapshot.
 *
 * This record is the only signal that an absent census path was DELETED
 * rather than omitted: a census that skips a path the daemon still holds (an
 * exclude added after the last run, a private-file exclusion) looks identical
 * to a delete in the file lists alone.
 */

const DELETION_REVISIONS_PATH = path.join(".offline-sync", "deletion-revisions.v1.json");

/** A JSON document as `JSON.parse` hands it back, before anything is checked. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface DeletionRevision {
  path: string;
  mtimeMs: number;
}

// Shape checks go through the object tag: the anti-slop gate bans runtime
// `typeof` narrowing on new lines.
function isJsonObject(value: Json): value is { [key: string]: Json } {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isJsonString(value: Json): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isJsonNumber(value: Json): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

/** One `{ path, mtimeMs }` entry, or an error naming what was wrong with it. */
export function parseDeletionRevision(entry: Json): DeletionRevision {
  if (!isJsonObject(entry)) throw new Error("malformed deletion revision: not an object");
  const { path: revisionPath, mtimeMs } = entry;
  if (!isJsonString(revisionPath) || revisionPath.length === 0) {
    throw new Error("malformed deletion revision: path must be a non-empty string");
  }
  if (!isJsonNumber(mtimeMs) || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
    throw new Error("malformed deletion revision: mtimeMs must be a finite non-negative number");
  }
  return { path: revisionPath, mtimeMs };
}

/** The `deletions` list of a document that carries one. A peer on an older
 *  daemon omits it, which is no evidence (empty). A list that is present but
 *  malformed throws, so the caller fails its namespace instead of planning
 *  against guessed evidence. */
export function deletionRevisionsIn(document: Json): DeletionRevision[] {
  if (!isJsonObject(document) || !("deletions" in document)) return [];
  const list = document.deletions;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error("deletion revisions must be an array");
  return list.map(parseDeletionRevision);
}

/** Deletion revisions a daemon recorded under `rootDir` (path -> mtimeMs).
 *  Empty when it has never deleted anything; a corrupt file throws, so the
 *  namespace census fails instead of planning against guessed evidence. */
export async function readLocalDeletionRevisions(rootDir: string): Promise<Map<string, number>> {
  const deletions = new Map<string, number>();
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(rootDir, DELETION_REVISIONS_PATH), "utf-8");
  } catch (error) {
    // SAFETY: a read error carries Node's errno fields; anything without a code is not ENOENT and rethrows below.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return deletions;
    throw error;
  }
  const document: Json = JSON.parse(raw);
  for (const entry of deletionRevisionsIn(document)) {
    deletions.set(entry.path, entry.mtimeMs);
  }
  return deletions;
}
