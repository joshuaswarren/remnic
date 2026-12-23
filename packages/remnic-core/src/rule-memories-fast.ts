/**
 * Corpus-version-cached, single-flight reader for the files directly under one
 * category's directory: `<memoryDir>/rules/` or `<memoryDir>/procedures/`.
 * Extracted as a neutral module so `semantic-rule-verifier.ts`,
 * `correction/instant-rule-promoter.ts` and `category-memory-view.ts` share it
 * without any circular import. Reads only that directory (never the full 100k+
 * memory corpus) with 32-way bounded concurrency, symlink checks, and at most
 * one concurrent scan per store directory and category.
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { StorageManager } from "./storage.js";

export type RuleMemoryFastStorage = Pick<
  StorageManager,
  "dir" | "getMemoryCorpusVersion" | "hotCacheTtlMs" | "isHotCacheEnabled" | "hotCacheKeyId" | "readMemoryByPath"
>;
import type { MemoryFile } from "./types.js";
import { readMemoryUnlessUnchanged } from "./unchanged-memory-reads.js";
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

const instantRulesDirCache = new Map<string, CachedInstantRules>();
const inFlightRuleScans = new Map<string, InFlightRuleScan>();
let cacheGeneration = 0;

export function invalidateRuleMemoriesFastCache(memoryDir?: string): void {
  cacheGeneration += 1;
  if (!memoryDir) {
    instantRulesDirCache.clear();
    return;
  }
  const resolved = path.resolve(memoryDir);
  const resolvedPrefix = `${resolved}::`;
  const rawPrefix = `${memoryDir}::`;
  for (const key of instantRulesDirCache.keys()) {
    if (key.startsWith(resolvedPrefix) || key.startsWith(rawPrefix)) {
      instantRulesDirCache.delete(key);
    }
  }
}

function setBoundedRuleCache(key: string, entry: CachedInstantRules): void {
  if (instantRulesDirCache.has(key)) {
    instantRulesDirCache.delete(key);
  } else if (instantRulesDirCache.size >= MAX_RULE_CACHE_ENTRIES) {
    const oldestKey = instantRulesDirCache.keys().next().value;
    if (oldestKey !== undefined) instantRulesDirCache.delete(oldestKey);
  }
  instantRulesDirCache.set(key, entry);
}

function hasEnoentCode(err: NodeJS.ErrnoException): boolean {
  return err.code === "ENOENT";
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
        setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), rules: [] });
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

  const filePaths: string[] = [];
  for (const dirName of dirs) {
    const subDir = path.resolve(rulesRoot, dirName);
    if (!subDir.startsWith(rootPrefix)) continue;
    let realSubDir: string;
    try {
      const subSt = await lstat(subDir);
      if (subSt.isSymbolicLink() || !subSt.isDirectory()) continue;
      realSubDir = await realpath(subDir);
    } catch (err) {
      if (err instanceof Error && hasEnoentCode(err)) continue;
      if (!firstIoError) firstIoError = err instanceof Error ? err : new Error(String(err));
      continue;
    }
    if (!realSubDir.startsWith(rootPrefix)) continue;
    let subEntries;
    try {
      subEntries = await readdir(realSubDir, { withFileTypes: true });
    } catch (err) {
      if (err instanceof Error && hasEnoentCode(err)) continue;
      if (!firstIoError) firstIoError = err instanceof Error ? err : new Error(String(err));
      continue;
    }
    const subFiles = subEntries
      .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md"))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
    for (const f of subFiles) {
      const resolved = path.resolve(realSubDir, f);
      if (resolved.startsWith(rootPrefix)) {
        filePaths.push(resolved);
      }
    }
  }
  for (const f of topFiles) {
    const resolved = path.resolve(rulesRoot, f);
    if (resolved.startsWith(rootPrefix)) filePaths.push(resolved);
  }

  const loaded: Array<MemoryFile | null> = new Array(filePaths.length).fill(null);
  for (let i = 0; i < filePaths.length; i += READ_CONCURRENCY) {
    const slice = filePaths.slice(i, i + READ_CONCURRENCY);
    const batch = await Promise.all(
      slice.map(async (fp) => {
        try {
          const st = await lstat(fp);
          if (st.isSymbolicLink() || !st.isFile()) return null;
          const realFile = await realpath(fp);
          if (!realFile.startsWith(rootPrefix)) return null;
          return await readMemoryUnlessUnchanged(storage, realFile);
        } catch (err) {
          if (err instanceof Error && hasEnoentCode(err)) return null;
          if (err instanceof Error && err.name === "SecureStoreLockedError") {
            if (!firstLockedError) firstLockedError = err;
            return null;
          }
          if (!firstIoError) firstIoError = err instanceof Error ? err : new Error(String(err));
          return null;
        }
      }),
    );
    for (let j = 0; j < batch.length; j += 1) {
      loaded[i + j] = batch[j] ?? null;
    }
  }
  const rules = loaded.filter(
    (m): m is MemoryFile =>
      m !== null &&
      m.frontmatter.category === category &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten",
  );

  if (
    cacheEnabled &&
    !firstIoError &&
    !firstLockedError &&
    cacheGeneration === startGeneration &&
    storage.getMemoryCorpusVersion() === version &&
    storage.hotCacheKeyId() === startKeyId
  ) {
    setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), rules });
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
