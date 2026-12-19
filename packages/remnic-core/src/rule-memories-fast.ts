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
const MAX_RULE_DIR_FILES = 1000;

interface CachedInstantRules {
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

export async function readRuleMemoriesFast(storage: StorageManager): Promise<MemoryFile[]> {
  const version = storage.getMemoryCorpusVersion();
  const cacheEnabled = storage.isHotCacheEnabled();
  const cacheKey = `${storage.dir}::${storage.hotCacheKeyId()}::v${version}`;
  if (cacheEnabled) {
    const cached = instantRulesDirCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAtMs < INSTANT_RULES_CACHE_TTL_MS) {
      return cached.rules;
    }
  }

  const rulesRoot = path.resolve(getCategoryDir(storage.dir, "rule"));
  const rootPrefix = rulesRoot.endsWith(path.sep) ? rulesRoot : `${rulesRoot}${path.sep}`;
  try {
    const st = await lstat(rulesRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
  } catch {
    if (cacheEnabled) instantRulesDirCache.set(cacheKey, { fetchedAtMs: Date.now(), rules: [] });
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
    if (filePaths.length >= MAX_RULE_DIR_FILES) break;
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
        if (filePaths.length >= MAX_RULE_DIR_FILES) break;
      }
    }
  }
  for (const f of topFiles) {
    if (filePaths.length >= MAX_RULE_DIR_FILES) break;
    const resolved = path.resolve(rulesRoot, f);
    if (resolved.startsWith(rootPrefix)) filePaths.push(resolved);
  }

  const loaded = await Promise.all(
    filePaths.map((fp) => storage.readMemoryByPath(fp).catch(() => null)),
  );
  const rules = loaded.filter(
    (m): m is MemoryFile =>
      m !== null &&
      m.frontmatter.category === "rule" &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten",
  );

  if (cacheEnabled) {
    instantRulesDirCache.set(cacheKey, { fetchedAtMs: Date.now(), rules });
  }
  return rules;
}
