/**
 * Corpus-version-cached, single-flight reader for the files directly under one
 * category's directory: `<memoryDir>/rules/` or `<memoryDir>/procedures/`.
 * Extracted as a neutral module so `semantic-rule-verifier.ts`,
 * `correction/instant-rule-promoter.ts` and `category-memory-view.ts` share it
 * without any circular import. Reads only that directory (never the full 100k+
 * memory corpus) with 32-way bounded concurrency, symlink checks, and at most
 * one concurrent scan per store directory and category.
 *
 * The corpus version moves on every write to the store, and most writes do not
 * touch this directory. So a scan keeps each parsed file with the stat stamp it
 * was read under, and the next scan reads only the files whose stamp changed.
 */
import type { Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { StorageManager } from "./storage.js";

export type RuleMemoryFastStorage = Pick<
  StorageManager,
  "dir" | "getMemoryCorpusVersion" | "hotCacheTtlMs" | "isHotCacheEnabled" | "hotCacheKeyId" | "readMemoryByPath"
>;
import type { MemoryFile } from "./types.js";
import { getCategoryDir } from "./utils/category-dir.js";

/** Categories small enough to list from their own directory on a recall. */
export type DirScannedCategory = "rule" | "procedure";

const MAX_RULE_CACHE_ENTRIES = 64;
const READ_CONCURRENCY = 32;

interface CachedInstantRules {
  version: number;
  fetchedAtMs: number;
  rules: MemoryFile[];
}

interface RuleScanResult {
  rules: MemoryFile[];
  ioError: Error | null;
  lockedError: Error | null;
}

interface InFlightRuleScan {
  cacheKey: string;
  version: number;
  cacheEnabled: boolean;
  generation: number;
  promise: Promise<RuleScanResult>;
}

/** What tells one version of a file from another without reading it. A storage write replaces the file, so `ino` changes even inside one clock tick. */
type FileStamp = Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "ino">;

/** A parsed file, the stamp its bytes were read under, and when they were read. */
interface KeptRuleFile extends FileStamp {
  readAtMs: number;
  memory: MemoryFile;
}

const instantRulesDirCache = new Map<string, CachedInstantRules>();
/** Kept files by real path, under the same keys as `instantRulesDirCache`. */
const keptRuleFilesByCacheKey = new Map<string, Map<string, KeptRuleFile>>();
const inFlightRuleScans = new Map<string, InFlightRuleScan>();
let cacheGeneration = 0;

export function invalidateRuleMemoriesFastCache(memoryDir?: string): void {
  cacheGeneration += 1;
  for (const cache of [instantRulesDirCache, keptRuleFilesByCacheKey]) {
    if (!memoryDir) {
      cache.clear();
      continue;
    }
    const resolvedPrefix = `${path.resolve(memoryDir)}::`;
    const rawPrefix = `${memoryDir}::`;
    for (const key of cache.keys()) {
      if (key.startsWith(resolvedPrefix) || key.startsWith(rawPrefix)) {
        cache.delete(key);
      }
    }
  }
}

function setBoundedRuleCache<V>(cache: Map<string, V>, key: string, entry: V): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_RULE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, entry);
}

function sameStamp(left: FileStamp, right: FileStamp): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.ino === right.ino;
}

function hasEnoentCode(err: NodeJS.ErrnoException): boolean {
  return err.code === "ENOENT";
}

/**
 * Loads the listed files, in list order. A file whose stamp is in `keptBefore`,
 * and whose last real read is younger than the cache time limit, is not read.
 * Without `keptBefore` the cache is off: every file is read and none is kept.
 */
async function loadRuleFiles(
  storage: RuleMemoryFastStorage,
  filePaths: readonly string[],
  rootPrefix: string,
  keptBefore: ReadonlyMap<string, KeptRuleFile> | undefined,
  noteError: (err: Error) => null,
): Promise<{ loaded: Array<MemoryFile | null>; keptNow: Map<string, KeptRuleFile>; oldestReadAtMs: number }> {
  const scanStartMs = Date.now();
  const ttlMs = storage.hotCacheTtlMs();
  const keptNow = new Map<string, KeptRuleFile>();
  const loaded: Array<MemoryFile | null> = new Array(filePaths.length).fill(null);
  let oldestReadAtMs = scanStartMs;
  // One lstat per file, all together: it holds no descriptor, and it is all an unchanged file costs.
  const stats = await Promise.all(filePaths.map((fp) => lstat(fp).catch(noteError)));
  const toRead: number[] = [];
  for (const [index, fp] of filePaths.entries()) {
    const st = stats[index];
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    // `fp` is a regular file in a folder that was just resolved, so it is its own real path.
    const kept = keptBefore?.get(fp);
    if (kept && sameStamp(kept, st) && (ttlMs === 0 || scanStartMs - kept.readAtMs < ttlMs)) {
      keptNow.set(fp, kept);
      loaded[index] = kept.memory;
      oldestReadAtMs = Math.min(oldestReadAtMs, kept.readAtMs);
    } else {
      toRead.push(index);
    }
  }
  for (let i = 0; i < toRead.length; i += READ_CONCURRENCY) {
    await Promise.all(
      toRead.slice(i, i + READ_CONCURRENCY).map(async (index) => {
        const fp = filePaths[index];
        const st = stats[index];
        if (!st) return;
        try {
          const realFile = await realpath(fp);
          if (!realFile.startsWith(rootPrefix)) return;
          const memory = await storage.readMemoryByPath(realFile);
          // Keep only bytes that no write overtook: the stamp must be the same after the read.
          const after = memory && keptBefore ? await lstat(fp).catch(() => null) : null;
          if (memory && after && sameStamp(st, after)) {
            keptNow.set(fp, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, readAtMs: scanStartMs, memory });
          }
          loaded[index] = memory;
        } catch (err) {
          noteError(err instanceof Error ? err : new Error(String(err)));
        }
      }),
    );
  }
  return { loaded, keptNow, oldestReadAtMs };
}

async function runRuleDirScan(
  storage: RuleMemoryFastStorage,
  category: DirScannedCategory,
  cacheKey: string,
  startKeyId: string,
  version: number,
  cacheEnabled: boolean,
  startGeneration: number,
): Promise<RuleScanResult> {
  let realMemoryDir: string;
  try {
    realMemoryDir = await realpath(storage.dir);
  } catch (err) {
    if (err instanceof Error && hasEnoentCode(err)) return { rules: [], ioError: null, lockedError: null };
    return { rules: [], ioError: err instanceof Error ? err : new Error(String(err)), lockedError: null };
  }
  const expectedRulesRoot = path.resolve(getCategoryDir(realMemoryDir, category));
  let rulesRoot: string;
  try {
    const st = await lstat(expectedRulesRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return { rules: [], ioError: null, lockedError: null };
    rulesRoot = await realpath(expectedRulesRoot);
    if (rulesRoot !== expectedRulesRoot) return { rules: [], ioError: null, lockedError: null };
  } catch (err) {
    if (err instanceof Error && hasEnoentCode(err)) {
      if (cacheEnabled && cacheGeneration === startGeneration && storage.getMemoryCorpusVersion() === version && storage.hotCacheKeyId() === startKeyId) {
        setBoundedRuleCache(instantRulesDirCache, cacheKey, { version, fetchedAtMs: Date.now(), rules: [] });
      }
      return { rules: [], ioError: null, lockedError: null };
    }
    return { rules: [], ioError: err instanceof Error ? err : new Error(String(err)), lockedError: null };
  }

  const rootPrefix = rulesRoot.endsWith(path.sep) ? rulesRoot : `${rulesRoot}${path.sep}`;
  let firstIoError: Error | null = null;
  let firstLockedError: Error | null = null;
  let entries;
  try {
    entries = await readdir(rulesRoot, { withFileTypes: true });
  } catch (err) {
    if (err instanceof Error && hasEnoentCode(err)) return { rules: [], ioError: null, lockedError: null };
    return { rules: [], ioError: err instanceof Error ? err : new Error(String(err)), lockedError: null };
  }

  const dirs = entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink())
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  const topFiles = entries
    .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));

  /** A missing file or folder is skipped without a report; any other failure is reported to the caller. */
  const noteError = (err: Error): null => {
    if (hasEnoentCode(err)) return null;
    if (err.name === "SecureStoreLockedError") firstLockedError ??= err;
    else firstIoError ??= err;
    return null;
  };
  const listSubDir = async (dirName: string): Promise<string[]> => {
    const subDir = path.resolve(rulesRoot, dirName);
    if (!subDir.startsWith(rootPrefix)) return [];
    try {
      const subSt = await lstat(subDir);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) return [];
      const realSubDir = await realpath(subDir);
      if (!realSubDir.startsWith(rootPrefix)) return [];
      return (await readdir(realSubDir, { withFileTypes: true }))
        .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md"))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a))
        .map((f) => path.resolve(realSubDir, f))
        .filter((resolved) => resolved.startsWith(rootPrefix));
    } catch (err) {
      noteError(err instanceof Error ? err : new Error(String(err)));
      return [];
    }
  };
  // The dated folders are listed together: one after another, each of the three calls per folder waits its turn on a busy daemon.
  const filePaths: string[] = [];
  for (let i = 0; i < dirs.length; i += READ_CONCURRENCY) {
    filePaths.push(...(await Promise.all(dirs.slice(i, i + READ_CONCURRENCY).map(listSubDir))).flat());
  }
  for (const f of topFiles) {
    const resolved = path.resolve(rulesRoot, f);
    if (resolved.startsWith(rootPrefix)) filePaths.push(resolved);
  }

  const keptBefore = cacheEnabled ? (keptRuleFilesByCacheKey.get(cacheKey) ?? new Map<string, KeptRuleFile>()) : undefined;
  const { loaded, keptNow, oldestReadAtMs } = await loadRuleFiles(storage, filePaths, rootPrefix, keptBefore, noteError);
  const rules = loaded.filter(
    (m): m is MemoryFile =>
      m !== null &&
      m.frontmatter.category === category &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten",
  );

  // Kept files do not depend on the corpus version: each one is checked against the disk before use.
  if (cacheEnabled && cacheGeneration === startGeneration && storage.hotCacheKeyId() === startKeyId) {
    setBoundedRuleCache(keptRuleFilesByCacheKey, cacheKey, keptNow);
  }
  if (
    cacheEnabled &&
    !firstIoError &&
    !firstLockedError &&
    cacheGeneration === startGeneration &&
    storage.getMemoryCorpusVersion() === version &&
    storage.hotCacheKeyId() === startKeyId
  ) {
    // The age of the oldest real read, so a kept file is still read again once per time limit.
    setBoundedRuleCache(instantRulesDirCache, cacheKey, { version, fetchedAtMs: oldestReadAtMs, rules });
  }
  return { rules, ioError: firstIoError, lockedError: firstLockedError };
}

export function readRuleMemoriesFast(
  storage: RuleMemoryFastStorage,
  options: { throwOnIoError?: boolean } = {},
): Promise<MemoryFile[]> {
  return readCategoryMemoriesFast(storage, "rule", options);
}

export async function readCategoryMemoriesFast(
  storage: RuleMemoryFastStorage,
  category: DirScannedCategory,
  options: { throwOnIoError?: boolean } = {},
): Promise<MemoryFile[]> {
  const storeKey = path.resolve(storage.dir);
  const flightKey = `${storeKey}::${category}`;

  while (true) {
    const version = storage.getMemoryCorpusVersion();
    const ttlMs = storage.hotCacheTtlMs();
    const cacheEnabled = storage.isHotCacheEnabled() && ttlMs >= 0;
    const startKeyId = storage.hotCacheKeyId();
    const cacheKey = `${storeKey}::${category}::${startKeyId}`;
    if (cacheEnabled) {
      const cached = instantRulesDirCache.get(cacheKey);
      if (
        cached &&
        cached.version === version &&
        (ttlMs === 0 || Date.now() - cached.fetchedAtMs < ttlMs)
      ) {
        return cached.rules;
      }
    }

    const existing = inFlightRuleScans.get(flightKey);
    if (existing) {
      if (cacheEnabled && existing.cacheEnabled && existing.cacheKey === cacheKey && existing.version === version && existing.generation === cacheGeneration) {
        const result = await existing.promise;
        if (result.lockedError) throw result.lockedError;
        if (options.throwOnIoError && result.ioError) {
          throw result.ioError;
        }
        return result.rules;
      }
      // Another scan for this store (different version or key) is already in flight:
      // serialize behind it so stalled scans never accumulate across version changes.
      await existing.promise;
      continue;
    }

    const startGeneration = cacheGeneration;
    const scanPromise = runRuleDirScan(storage, category, cacheKey, startKeyId, version, cacheEnabled, startGeneration);
    const flight: InFlightRuleScan = {
      cacheKey,
      version,
      cacheEnabled,
      generation: startGeneration,
      promise: scanPromise,
    };
    inFlightRuleScans.set(flightKey, flight);
    try {
      const result = await scanPromise;
      if (result.lockedError) throw result.lockedError;
      if (options.throwOnIoError && result.ioError) {
        throw result.ioError;
      }
      return result.rules;
    } finally {
      if (inFlightRuleScans.get(flightKey) === flight) {
        inFlightRuleScans.delete(flightKey);
      }
    }
  }
}
