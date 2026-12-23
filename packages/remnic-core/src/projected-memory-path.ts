import fs from "node:fs";
import path from "node:path";

/** Paths in the projection are data: a row must never lead a reader out of the memory dir. */
function resolveMemoryDirRoot(memoryDir: string): string {
  try {
    return fs.realpathSync(memoryDir);
  } catch {
    return path.resolve(memoryDir);
  }
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function resolveProjectedMemoryPath(
  memoryDir: string,
  pathRel: string,
  requireExisting = false,
): string | null {
  if (path.isAbsolute(pathRel)) return null;
  const root = resolveMemoryDirRoot(memoryDir);
  const candidate = path.resolve(root, pathRel);
  if (!isPathInsideRoot(candidate, root)) return null;
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideRoot(realCandidate, root)) return null;
  } catch {
    if (requireExisting) return null;
    // Missing files are handled by callers. Still keep the lexical guard above.
  }
  return candidate;
}

/**
 * `resolveProjectedMemoryPath` for many rows of one projection: the memory dir and
 * each folder are resolved once, not once per row. The answers are the same as long
 * as no folder is replaced while the batch runs, so a caller that opens the file
 * must still check its real path then, as `readHarmonicSourceMemory` does.
 */
export function createProjectedPathResolver(memoryDir: string): (pathRel: string) => string | null {
  const root = resolveMemoryDirRoot(memoryDir);
  /** Lexical folder → whether its real path is inside the root; undefined when it cannot be resolved. */
  const folders = new Map<string, { inside: boolean } | undefined>();
  const folderOf = (folder: string) => {
    if (folders.has(folder)) return folders.get(folder);
    let resolved: { inside: boolean } | undefined;
    try {
      resolved = { inside: isPathInsideRoot(fs.realpathSync(folder), root) };
    } catch {
      // A missing folder: its files are missing too, which callers handle.
    }
    folders.set(folder, resolved);
    return resolved;
  };
  return (pathRel) => {
    if (path.isAbsolute(pathRel)) return null;
    const candidate = path.resolve(root, pathRel);
    if (candidate === root) return candidate;
    if (!isPathInsideRoot(candidate, root)) return null;
    const folder = folderOf(path.dirname(candidate));
    if (folder === undefined) return candidate;
    try {
      const stats = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (stats === undefined) return candidate;
      if (stats.isSymbolicLink()) return isPathInsideRoot(fs.realpathSync(candidate), root) ? candidate : null;
    } catch {
      return candidate;
    }
    return folder.inside ? candidate : null;
  };
}
