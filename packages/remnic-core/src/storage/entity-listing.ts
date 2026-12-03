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
): Promise<{ names: string[]; listing: Map<string, string> } | null> {
  if (!(await isTrustedEntitiesRoot(deps.baseDir, deps.entitiesDir))) return null;
  let listed: string[];
  try {
    listed = await readdir(deps.entitiesDir);
  } catch {
    return null;
  }
  const { kept: names, ignored } = withoutMacOsReplicationJunk(listed, (name) => name);
  if (warn) {
    warnIgnoredMacOsReplicationJunk(deps.entitiesDir, ignored, (message) => {
      log.warn(`entity load ${message}`);
    });
  }
  const listing = new Map<string, string>();
  const BATCH = 200;
  for (let i = 0; i < names.length; i += BATCH) {
    checkCorpusReadAbort(options);
    await Promise.all(names.slice(i, i + BATCH).map(async (name) => {
      try {
        const st = await stat(path.join(deps.entitiesDir, name));
        listing.set(name, `${st.mtimeMs}:${st.size}`);
      } catch {
        // A racing rename/delete: mark unreadable so any mismatch against a
        // stored snapshot forces a rebuild — never a false validation pass.
        listing.set(name, "missing");
      }
    }));
  }
  return { names, listing };
}

/** COS-825: does a fresh listing scan match the cached snapshot exactly? */
export async function entitiesListingUnchanged(
  deps: EntityListingDeps,
  listing: ReadonlyMap<string, string>,
  options?: CorpusReadOptions,
): Promise<boolean> {
  const scanned = await scanEntitiesDir(deps, /* warn */ false, options);
  if (!scanned || scanned.listing.size !== listing.size) return false;
  checkCorpusReadAbort(options);
  for (const [name, token] of listing) {
    if (scanned.listing.get(name) !== token) return false;
  }
  return true;
}
