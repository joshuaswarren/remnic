import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { assertPathInsideRoot } from "../utils/path-containment.js";

/**
 * Realpath reuse for a corpus walk: seed the resolved root/entities realpaths
 * once so the per-file read below skips the ancestor-lstat walk + 2 realpath()
 * calls, keeping only the per-file realpath + stat checks containment needs.
 * The cache is a module-level Map keyed by memoryDir — it is NOT scan-scoped:
 * every later readStoreFileBuffer for that dir (writes, other reads) reuses
 * the seeded identity until the dirs' dev/ino change. That is intentional —
 * the seed is revalidated on each call and drops to the full path on move.
 */
const resolvedRootsCache = new Map<string, {
  entities: string; // unresolved `root/entities` (for the relative check)
  realEntities: string; // realpath(entities) — what assertPathInsideRoot needs
  rootDev: number; rootIno: number;
  entitiesDev: number; entitiesIno: number;
}>();

export async function createStoreFileScanner(memoryDir: string): Promise<void> {
  const root = path.resolve(memoryDir);
  const entities = path.join(root, "entities");
  const [rootStat, entitiesStat] = await Promise.all([
    lstat(root).catch(() => null),
    lstat(entities).catch(() => null),
  ]);
  // Refuse a symlinked root or entities explicitly (not just via the realpath
  // mismatch downstream): a seeded symlinked dir must never satisfy the
  // containment realpath.
  if (!rootStat || !entitiesStat || rootStat.isSymbolicLink() || entitiesStat.isSymbolicLink()) return;
  const realEntities = await realpath(entities).catch(() => null);
  if (!realEntities) return;
  resolvedRootsCache.set(memoryDir, {
    entities, realEntities,
    rootDev: rootStat.dev, rootIno: rootStat.ino,
    entitiesDev: entitiesStat.dev, entitiesIno: entitiesStat.ino,
  });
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
    const cached = resolvedRootsCache.get(memoryDir);
    let ancestorsVerified = false;
    let realEntities: string | null = null;
    if (cached) {
      const [rootStat, entitiesStat] = await Promise.all([
        lstat(root).catch(() => null),
        lstat(entities).catch(() => null),
      ]);
      // Reuse only when the dirs still carry the seeded identity; a rename or
      // replacement drops to the full ancestor-walk below.
      ancestorsVerified = !!(rootStat && entitiesStat
        && rootStat.dev === cached.rootDev && rootStat.ino === cached.rootIno
        && entitiesStat.dev === cached.entitiesDev && entitiesStat.ino === cached.entitiesIno);
      if (ancestorsVerified) realEntities = cached.realEntities;
    }
    if (!ancestorsVerified) {
      for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
        const info = await lstat(parent);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(`Refusing unsafe entity directory: ${parent}.`);
        }
        if (parent === root) break;
      }
    }
    const [opened, entry, realTarget, realEntitiesFallback] = await Promise.all([
      handle.stat(), lstat(target), realpath(target),
      realEntities ? Promise.resolve(realEntities) : realpath(entities),
    ]);
    if (!opened.isFile() || entry.isSymbolicLink() || !entry.isFile()
      || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error(`Refusing unsafe entity file: ${filePath}.`);
    }
    assertPathInsideRoot(realEntities ?? realEntitiesFallback, realTarget, filePath);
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
