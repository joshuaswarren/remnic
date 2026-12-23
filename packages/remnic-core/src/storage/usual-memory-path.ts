/** Finds memory files by id at the place where `writeMemory` puts them, without listing the store. */
import { realpath } from "node:fs/promises";
import path from "node:path";
import { categoryDirName } from "../utils/category-dir.js";

const PROBE_CONCURRENCY = 32;

/**
 * The place where `writeMemory` puts this id: `<category dir>/<day>/<id>.md`.
 * Null when the id does not have that form. The id comes from a memory file, so
 * it must not lead out of the store: the pattern allows no path separator.
 */
function usualRelativePath(id: string): string | null {
  const match = /^([a-z_]{1,32})-(\d{13})-[0-9a-f-]{1,64}$/.exec(id);
  if (!match?.[1] || !match[2]) return null;
  const dir = categoryDirName(match[1]);
  const day = new Date(Number(match[2])).toISOString().slice(0, 10);
  return dir === "corrections" ? path.join(dir, `${id}.md`) : path.join(dir, day, `${id}.md`);
}

/** Files that are at their usual place. As in the walk, a path through a symlink does not count. */
export async function probeUsualPaths(memoryDir: string, ids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const root = await realpath(memoryDir).catch(() => null);
  if (root === null) return found;
  for (let start = 0; start < ids.length; start += PROBE_CONCURRENCY) {
    await Promise.all(ids.slice(start, start + PROBE_CONCURRENCY).map(async (id) => {
      const relative = usualRelativePath(id);
      if (relative === null) return;
      const real = await realpath(path.join(root, relative)).catch(() => null);
      if (real === path.join(root, relative)) found.set(id, path.join(memoryDir, relative));
    }));
  }
  return found;
}
