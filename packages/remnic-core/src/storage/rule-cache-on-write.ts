import {
  DERIVED_RULE_MEMORIES_LAYER,
  getCachedRuleMemories,
  patchCachedRuleMemoriesOnWrite,
} from "../memory-cache.js";
import type { MemoryFile } from "../types.js";

/** The storage facts the rule-cache write hook needs. */
export interface RuleCacheWriteHost {
  hotCacheKeyId(): string;
  getMemoryCorpusVersion(): number;
}

/** True when this dir holds a rule view at `version` for this key identity. */
export function ruleCacheEntryWarm(baseDir: string, version: number, keyId: string, ttlMs: number): boolean {
  return getCachedRuleMemories(baseDir, version, keyId, ttlMs) !== null;
}

/**
 * Patch the derived rule view (semantic-rule-verifier) after ONE single-file
 * memory write, instead of dropping it on the corpus-version bump (issue
 * #15477). A warm store used to evict the whole rule cache on every write, so
 * the next recall's `searchVerifiedSemanticRules` rebuilt the view from
 * `readAllMemories()` — a scan of every memory file on a 100k+ corpus. This is
 * the derived-view sibling of the hot-memories re-key: the write path already
 * parsed the one written file, so the view is patched in place and re-keyed to
 * the version the write produced.
 *
 * The same exclusivity guard as the hot re-key applies: only when the bump was
 * ours alone (produced === prevVersion + 1, still current, same key identity)
 * so the view cannot claim a peer write it never saw. Returns the cache layers
 * the write path must keep instead of evicting; undefined means the layer is
 * evicted exactly as before.
 */
export function patchRuleCacheAfterSingleFileWrite(
  baseDir: string,
  host: RuleCacheWriteHost,
  prevVersion: number,
  write: {
    produced: number;
    exclusive: boolean;
    keyId: string;
    added?: MemoryFile;
    removedPath?: string;
  },
): readonly string[] | undefined {
  if (write.added === undefined && write.removedPath === undefined) return undefined;
  if (!write.exclusive || write.produced !== prevVersion + 1) return undefined;
  if (host.getMemoryCorpusVersion() !== write.produced) return undefined;
  if (host.hotCacheKeyId() !== write.keyId) return undefined;
  const patched = patchCachedRuleMemoriesOnWrite(
    baseDir,
    { added: write.added, removedPath: write.removedPath },
    prevVersion,
    write.produced,
    write.keyId,
  );
  return patched ? [DERIVED_RULE_MEMORIES_LAYER] : undefined;
}
