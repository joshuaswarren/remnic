import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { assertPathInsideRoot } from "../utils/path-containment.js";

/**
 * Scan-scoped read for a corpus walk: resolve the root/entities realpaths once
 * and reuse them across N entity files instead of paying the per-file ancestor
 * lstat walk + 3 realpaths. Containment is preserved: each target must still be
 * a regular, non-symlink file inside `entities` (which is proven to be
 * `root/entities` by the shared realpaths).
 */
export async function createStoreFileScanner(memoryDir: string): Promise<(filePath: string) => Promise<Buffer>> {
  const root = path.resolve(memoryDir);
  const entities = path.join(root, "entities");
  const [realRoot, realEntities] = await Promise.all([realpath(root), realpath(entities)]);
  if (realEntities !== path.join(realRoot, "entities")) {
    throw new Error(`Refusing unsafe entity directory: ${entities}.`);
  }
  return async (filePath: string): Promise<Buffer> => {
    const target = path.resolve(filePath);
    const relative = path.relative(realEntities, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return readFile(filePath);
    }
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const [opened, entry, realTarget] = await Promise.all([handle.stat(), lstat(target), realpath(target)]);
      if (!opened.isFile() || entry.isSymbolicLink() || !entry.isFile()
        || opened.dev !== entry.dev || opened.ino !== entry.ino) {
        throw new Error(`Refusing unsafe entity file: ${filePath}.`);
      }
      assertPathInsideRoot(realEntities, realTarget, filePath);
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  };
}

export async function readStoreFileBuffer(filePath: string, memoryDir: string): Promise<Buffer> {
  const root = path.resolve(memoryDir);
  const entities = path.join(root, "entities");
  const target = path.resolve(filePath);
  const relative = path.relative(entities, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return readFile(filePath);
  }
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
      const info = await lstat(parent);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`Refusing unsafe entity directory: ${parent}.`);
      }
      if (parent === root) break;
    }
    const [opened, entry, realRoot, realEntities, realTarget] = await Promise.all([
      handle.stat(), lstat(target), realpath(root), realpath(entities), realpath(target),
    ]);
    if (!opened.isFile() || entry.isSymbolicLink() || !entry.isFile()
      || opened.dev !== entry.dev || opened.ino !== entry.ino
      || realEntities !== path.join(realRoot, "entities")) {
      throw new Error(`Refusing unsafe entity file: ${filePath}.`);
    }
    assertPathInsideRoot(realEntities, realTarget, filePath);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}


/**
 * Atomic-replacement-tolerant variant: entity writes ship as temp-file +
 * rename, so an open/lstat identity mismatch during a concurrent write is an
 * ordinary race, not tampering. Retry a bounded number of times with fresh
 * containment checks before surfacing the mismatch as unsafe.
 */
export async function readStoreFileBufferTolerant(filePath: string, memoryDir: string, attempts = 3): Promise<Buffer> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readStoreFileBuffer(filePath, memoryDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const identityRace = /unsafe entity (?:file|directory)/.test(message);
      if (!identityRace || attempt >= attempts - 1) throw err;
    }
  }
}
