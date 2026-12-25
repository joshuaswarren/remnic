import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Stale-projection-temp housekeeping.
 *
 * Rebuilds stage the new projection at `${outputPath}.tmp-<unique>` and only
 * then copy it into the live one (publishProjection). A crash mid-write leaves the
 * staging file and its SQLite sidecars behind; nothing else ever removes
 * them. A staging database and its sidecars age as one set:
 * a WAL can receive new writes without touching the database file.
 */
export const PROJECTION_TEMP_MAX_AGE_MS = 15 * 60 * 1000;

/** Sidecars better-sqlite3 can leave next to a staging db. */
const SQLITE_SIDECAR_SUFFIXES = ["-journal", "-wal", "-shm"] as const;

/** Remove a staged projection db and any SQLite sidecars it left behind. */
export async function removeProjectionTemp(tempPath: string): Promise<void> {
  await rm(tempPath, { force: true });
  await Promise.all(
    SQLITE_SIDECAR_SUFFIXES.map((suffix) =>
      rm(`${tempPath}${suffix}`, { force: true }).catch(() => undefined),
    ),
  );
}

/** Delete staged files only when every file in their SQLite set is older than the max age. */
export async function sweepStaleProjectionTemps(
  outputPath: string,
  maxAgeMs: number = PROJECTION_TEMP_MAX_AGE_MS,
): Promise<void> {
  const dir = path.dirname(outputPath);
  const prefix = `${path.basename(outputPath)}.tmp-`;
  const cutoff = Date.now() - maxAgeMs;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // directory may not exist yet on first build
  }
  const staged = new Map<string, string[]>();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const suffix = SQLITE_SIDECAR_SUFFIXES.find((entry) => name.endsWith(entry));
    const database = suffix ? name.slice(0, -suffix.length) : name;
    const files = staged.get(database) ?? [];
    files.push(path.join(dir, name));
    staged.set(database, files);
  }

  await Promise.all(
    [...staged.values()].map(async (files) => {
      try {
        const stats = await Promise.all(files.map((file) => stat(file)));
        if (stats.every(({ mtimeMs }) => mtimeMs < cutoff)) {
          await Promise.all(files.map((file) => rm(file, { force: true })));
        }
      } catch {
        /* raced writer — leave the remaining files */
      }
    }),
  );
}
