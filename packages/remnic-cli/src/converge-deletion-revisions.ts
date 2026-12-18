import * as fs from "node:fs";
import * as path from "node:path";
import { validateArchiveRelativePath } from "@remnic/core/transfer/fs-utils.js";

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

/** One `{ path, mtimeMs }` entry, or an error naming what was wrong with it.
 *  The checks are the planner's own (a safe POSIX relative path and a
 *  timestamp `new Date()` accepts), so a record the planner would reject fails
 *  its namespace at census time instead of stopping every namespace later. */
export function parseDeletionRevision(entry: Json): DeletionRevision {
  if (!isJsonObject(entry)) throw new Error("malformed deletion revision: not an object");
  const { path: revisionPath, mtimeMs } = entry;
  if (!isJsonString(revisionPath) || revisionPath.length === 0) {
    throw new Error("malformed deletion revision: path must be a non-empty string");
  }
  try {
    validateArchiveRelativePath(revisionPath, "malformed deletion revision");
  } catch (error) {
    // SAFETY: validateArchiveRelativePath throws Error instances only.
    throw new Error(`malformed deletion revision: ${(error as Error).message}`);
  }
  if (!isJsonNumber(mtimeMs) || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
    throw new Error("malformed deletion revision: mtimeMs must be a finite non-negative number");
  }
  if (!Number.isFinite(new Date(mtimeMs).getTime())) {
    throw new Error("malformed deletion revision: mtimeMs is outside the supported date range");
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

/**
 * Deletion revisions a daemon recorded under `rootDir` (path -> mtimeMs).
 * Empty when it has never deleted anything; a corrupt file throws, so the
 * namespace census fails instead of planning against guessed evidence.
 *
 * The local file is held to the storage reader's contract: exactly the keys
 * `deletions` and `version`, `version === 1`, and unique path identities. (A
 * peer snapshot carries a different envelope, which `deletionRevisionsIn`
 * keeps accepting.)
 */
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
  if (
    !isJsonObject(document) ||
    Object.keys(document).sort().join(",") !== "deletions,version" ||
    document.version !== 1 ||
    !Array.isArray(document.deletions)
  ) {
    throw new Error("deletion revision metadata is invalid");
  }
  // The storage reader takes an entry with exactly `mtimeMs` and `path`; the
  // shared entry parser would drop an extra key, so check the raw keys first.
  for (const rawEntry of document.deletions) {
    if (!isJsonObject(rawEntry) || Object.keys(rawEntry).sort().join(",") !== "mtimeMs,path") {
      throw new Error("deletion revision metadata is invalid: an entry must carry exactly path and mtimeMs");
    }
  }
  // Two spellings that fold to one identity (NFC, case) are one path, so a
  // file holding both is corrupt, exactly as the storage reader treats it.
  const identities = new Set<string>();
  for (const entry of deletionRevisionsIn(document)) {
    const identity = entry.path.normalize("NFC").toUpperCase().toLowerCase();
    if (identities.has(identity)) {
      throw new Error(`deletion revision metadata is invalid: duplicate path ${entry.path}`);
    }
    identities.add(identity);
    deletions.set(entry.path, entry.mtimeMs);
  }
  return deletions;
}
