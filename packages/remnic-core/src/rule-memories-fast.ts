/**
 * Bounded, corpus-version-cached reader for `category: rule` files directly
 * under `<memoryDir>/rules/`. Extracted as a neutral module so both
 * `semantic-rule-verifier.ts` and `correction/instant-rule-promoter.ts` share
 * it without any circular import.
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";
import { getCategoryDir } from "./utils/category-dir.js";

const INSTANT_RULES_CACHE_TTL_MS = 60_000;
const MAX_RULE_CACHE_ENTRIES = 64;

interface CachedInstantRules {
  version: number;
  fetchedAtMs: number;
  maxFiles: number;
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

export async function readRuleMemoriesFast(
  storage: StorageManager,
  options: { maxFiles?: number } = {},
): Promise<MemoryFile[]> {
  const maxFiles =
    options.maxFiles !== undefined && Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : Number.POSITIVE_INFINITY;
  const version = storage.getMemoryCorpusVersion();
  const cacheEnabled = storage.isHotCacheEnabled();
  const boundTag = Number.isFinite(maxFiles) ? String(maxFiles) : "all";
  const cacheKey = `${storage.dir}::${storage.hotCacheKeyId()}::${boundTag}`;
  if (cacheEnabled) {
    const cached = instantRulesDirCache.get(cacheKey);
    if (
      cached &&
      cached.version === version &&
      cached.maxFiles === maxFiles &&
      Date.now() - cached.fetchedAtMs < INSTANT_RULES_CACHE_TTL_MS
    ) {
      return cached.rules;
    }
  }

  const rulesRoot = path.resolve(getCategoryDir(storage.dir, "rule"));
  const rootPrefix = rulesRoot.endsWith(path.sep) ? rulesRoot : `${rulesRoot}${path.sep}`;
  try {
    const st = await lstat(rulesRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
  } catch {
    if (cacheEnabled) {
      setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), maxFiles, rules: [] });
    }
    return [];
  }

  const entries = await readdir(rulesRoot, { withFileTypes: true }).catch(() => []);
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
    if (filePaths.length >= maxFiles) break;
    const subDir = path.resolve(rulesRoot, dirName);
    if (!subDir.startsWith(rootPrefix)) continue;
    const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => []);
    const subFiles = subEntries
      .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md"))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
    for (const f of subFiles) {
      const resolved = path.resolve(subDir, f);
      if (resolved.startsWith(rootPrefix)) {
        filePaths.push(resolved);
        if (filePaths.length >= maxFiles) break;
      }
    }
  }
  for (const f of topFiles) {
    if (filePaths.length >= maxFiles) break;
    const resolved = path.resolve(rulesRoot, f);
    if (resolved.startsWith(rootPrefix)) filePaths.push(resolved);
  }

  const READ_CONCURRENCY = 32;
  const loaded: Array<MemoryFile | null> = new Array(filePaths.length).fill(null);
  for (let i = 0; i < filePaths.length; i += READ_CONCURRENCY) {
    const slice = filePaths.slice(i, i + READ_CONCURRENCY);
    const batch = await Promise.all(
      slice.map((fp) => storage.readMemoryByPath(fp).catch(() => null)),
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

  if (cacheEnabled) {
    setBoundedRuleCache(cacheKey, { version, fetchedAtMs: Date.now(), maxFiles, rules });
  }
  return rules;
}
