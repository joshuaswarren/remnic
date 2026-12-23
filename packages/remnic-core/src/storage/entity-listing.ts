import { readdir, stat } from "node:fs/promises";
import { checkCorpusReadAbort, type CorpusReadOptions } from "../corpus-read-cancellation.js";
import path from "node:path";
import { isTrustedEntitiesRoot } from "./entity-migration-completion-cache.js";
import { log } from "../logger.js";
import {
  warnIgnoredMacOsReplicationJunk,
  withoutMacOsReplicationJunk,
} from "../utils/macos-replication-junk.js";

/** The slice of the entity store the listing scan needs. */
export interface EntityListingDeps {
  baseDir: string;
  entitiesDir: string;
}

/** A file changed this shortly before the scan could change again without a new stamp. */
const SETTLED_AFTER_MS = 100;

export interface EntityListing {
  names: string[];
  /** Name to stamp. A replaced or edited file gets another stamp even if its modification time was restored. */
  listing: Map<string, string>;
  /** Files whose stamp proves nothing yet, because they changed just now. */
  unsettled: Set<string>;
  /** How many entries were skipped as replication junk. */
  ignored: number;
}

export function warnIgnoredEntityFiles(entitiesDir: string, ignored: number): void {
  warnIgnoredMacOsReplicationJunk(entitiesDir, ignored, (message) => {
    log.warn(`entity load ${message}`);
  });
}

/**
 * COS-825: one readdir + stat pass over the entities dir. `warn` is true on
 * the rebuild path (junk entries log once per rebuild); validation passes
 * quietly so cache reads never spam. Returns null when the root is untrusted
 * (#3207: resolve empty) or the directory cannot be listed. Honors
 * cancellation at each batch boundary (#2291 class).
 */
export async function scanEntitiesDir(
  deps: EntityListingDeps,
  warn: boolean,
  options?: CorpusReadOptions,
): Promise<EntityListing | null> {
  if (!(await isTrustedEntitiesRoot(deps.baseDir, deps.entitiesDir))) return null;
  let listed: string[];
  try {
    listed = await readdir(deps.entitiesDir);
  } catch {
    return null;
  }
  const { kept: names, ignored } = withoutMacOsReplicationJunk(listed, (name) => name);
  if (warn) warnIgnoredEntityFiles(deps.entitiesDir, ignored);
  const listing = new Map<string, string>();
  const unsettled = new Set<string>();
  const BATCH = 200;
  for (let i = 0; i < names.length; i += BATCH) {
    checkCorpusReadAbort(options);
    await Promise.all(names.slice(i, i + BATCH).map(async (name) => {
      try {
        const st = await stat(path.join(deps.entitiesDir, name));
        listing.set(name, `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`);
        if (Date.now() - st.ctimeMs < SETTLED_AFTER_MS) unsettled.add(name);
      } catch {
        // A racing rename/delete: mark unreadable so any mismatch against a
        // stored snapshot forces a rebuild — never a false validation pass.
        listing.set(name, "missing");
      }
    }));
  }
  return { names, listing, unsettled, ignored };
}

/** COS-825: does a fresh listing scan match the cached snapshot exactly? */
export function isSameListing(scanned: ReadonlyMap<string, string>, cached: ReadonlyMap<string, string>): boolean {
  if (scanned.size !== cached.size) return false;
  for (const [name, stamp] of cached) {
    if (scanned.get(name) !== stamp) return false;
  }
  return true;
}
