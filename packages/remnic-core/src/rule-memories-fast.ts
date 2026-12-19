/**
 * Corpus-version-cached reader for `category: rule` files directly under
 * `<memoryDir>/rules/`. Extracted as a neutral module so both
 * `semantic-rule-verifier.ts` and `correction/instant-rule-promoter.ts` share
 * it without any circular import. Reads only `<memoryDir>/rules/` (never the
 * full 100k+ memory corpus) with 32-way bounded concurrency and symlink checks.
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";
import { getCategoryDir } from "./utils/category-dir.js";

const MAX_RULE_CACHE_ENTRIES = 64;
const READ_CONCURRENCY = 32;

interface CachedInstantRules {
  version: number;
  fetchedAtMs: number;
  rules: MemoryFile[];
}

const instantRulesDirCache = new Map<string, CachedInstantRules>();

export function invalidateRuleMemoriesFastCache(memoryDir?: string): void {
  if (!memoryDir) {
    instantRulesDirCache.clear();
    return;
  }
  const prefix = `${memoryDir}::`;
  for (const key of instantRulesDirCache.keys()) {
    if (key.startsWith(prefix)) instantRulesDirCache.delete(key);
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

export async function readRuleMemoriesFast(
  storage: StorageManager,
  options: { throwOnIoError?: boolean } = {},
): Promise<MemoryFile[]> {
  const version = storage.getMemoryCorpusVersion();
  const ttlMs = storage.hotCacheTtlMs();
  const cacheEnabled = storage.isHotCacheEnabled() && ttlMs > 0;
  const cacheKey = `${storage.dir}::${storage.hotCacheKeyId()}`;
  if (cacheEnabled) {
    const cached = instantRulesDirCache.get(cacheKey);
    if (
      cached &&
      cached.version === version &&
      Date.now() - cached.fetchedAtMs < ttlMs
    ) {
      return cached.rules;
    }
  }

  const rulesRoot = path.resolve(getCategoryDir(storage.dir, "rule"));
  const rootPrefix = rulesRoot.endsWith(path.sep) ? rulesRoot : `${rulesRoot}${path.sep}`;
  try {
    const st = await lstat(rulesRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
  } catch (err) {
    if (err instanceof Error && hasEnoentCode(err)) {
      if (cacheEnabled) {
        setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), rules: [] });
      }
      return [];
    }
    if (options.throwOnIoError) throw err;
    return [];
  }

  let hadIoError = false;
  let entries;
  try {
    entries = await readdir(rulesRoot, { withFileTypes: true });
  } catch (err) {
    if (err instanceof Error && hasEnoentCode(err)) return [];
    if (options.throwOnIoError) throw err;
    return [];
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
    let subEntries;
    try {
      subEntries = await readdir(subDir, { withFileTypes: true });
    } catch (err) {
      if (err instanceof Error && hasEnoentCode(err)) continue;
      if (options.throwOnIoError) throw err;
      hadIoError = true;
      continue;
    }
    const subFiles = subEntries
      .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md"))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
    for (const f of subFiles) {
      const resolved = path.resolve(subDir, f);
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
      slice.map((fp) =>
        storage.readMemoryByPath(fp).catch((err) => {
          if (err instanceof Error && hasEnoentCode(err)) return null;
          if (options.throwOnIoError) throw err;
          hadIoError = true;
          return null;
        }),
      ),
    );
    for (let j = 0; j < batch.length; j += 1) {
      loaded[i + j] = batch[j] ?? null;
    }
  }
  const rules = loaded.filter(
    (m): m is MemoryFile =>
      m !== null &&
      m.frontmatter.category === "rule" &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten",
  );

  if (cacheEnabled && !hadIoError) {
    setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), rules });
  }
  return rules;
}
