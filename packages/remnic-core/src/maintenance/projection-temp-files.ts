import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Stale-projection-temp housekeeping.
 *
 * Rebuilds stage the new projection at `${outputPath}.tmp-<unique>` and only
 * then copy it into the live one (publishProjection). A crash mid-write leaves the
 * staging file and its SQLite sidecars behind; nothing else ever removes
 * them. Files are only deleted once they are older than
 * PROJECTION_TEMP_MAX_AGE_MS, and an in-flight rebuild refreshes its staging
 * file's mtime on every chunk write, so a legitimately running rebuild is
 * never swept.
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

/** Delete every `${outputPath}.tmp-*` staging file older than the max age. */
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
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix))
      .map(async (name) => {
        const filePath = path.join(dir, name);
        try {
          const { mtimeMs } = await stat(filePath);
          if (mtimeMs < cutoff) await rm(filePath, { force: true });
        } catch {
          /* raced writer — leave it */
        }
      }),
  );
}
