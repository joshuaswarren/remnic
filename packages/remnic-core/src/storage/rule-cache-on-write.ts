import { DERIVED_RULE_MEMORIES_LAYER, advanceRuleView, ruleViewCached } from "../memory-cache.js";
import type { MemoryFile } from "../types.js";
import { expectRuleViewChange, ruleViewBuildRunning, settleRuleViewChange } from "./rule-view-changes.js";

/** The storage facts the rule-cache write hook needs. */
export interface RuleCacheWriteHost {
  hotCacheKeyId(): string;
  getMemoryCorpusVersion(): number;
}

/** The corpus version one write produced, and whether it was the only change since `prevVersion`. */
export interface RuleCacheWrite {
  prevVersion: number;
  produced: number;
  exclusive: boolean;
  keyId: string;
}

/**
 * Call right after a single-file write bumped the corpus version. When a rule view is cached or being
 * built, this announces the change, so a view that needs it waits instead of being rebuilt. Returns
 * whether the written file must be parsed for the view.
 */
export function announceRuleCacheWrite(baseDir: string, write: RuleCacheWrite): boolean {
  if (!ruleViewCached(baseDir) && !ruleViewBuildRunning(baseDir)) return false;
  if (!write.exclusive || write.produced !== write.prevVersion + 1) return false;
  expectRuleViewChange(baseDir, write.produced, write.keyId);
  return true;
}

/**
 * Bring the derived rule view (semantic-rule-verifier) up to date after ONE single-file memory write,
 * instead of dropping it on the corpus-version bump (issue #15477). Must follow every
 * {@link announceRuleCacheWrite}, because a view may be waiting for the change.
 *
 * The view cannot claim a peer write it never saw: only a bump that was ours alone is recorded, and
 * the view stops at the first version without a record. Returns the cache layers the write path must
 * keep instead of evicting; undefined means the layer is evicted exactly as before.
 */
export function patchRuleCacheAfterSingleFileWrite(
  baseDir: string,
  host: RuleCacheWriteHost,
  write: RuleCacheWrite & { added?: MemoryFile; removedPath?: string },
): readonly string[] | undefined {
  const { added, removedPath } = write;
  const known = (added !== undefined || removedPath !== undefined) && host.hotCacheKeyId() === write.keyId;
  settleRuleViewChange(baseDir, write.produced, known ? { added, removedPath } : undefined);
  if (!known || advanceRuleView(baseDir, write.produced) === false) return undefined;
  return [DERIVED_RULE_MEMORIES_LAYER];
}
