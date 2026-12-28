import { resolveNamespaceCapabilities, resolveRecallAuxiliaryCapabilities } from "../capabilities.js";
import { readCategoryMemories } from "../category-memory-view.js";
import { warmCorpusLanguage } from "../cross-lingual-recall.js";
import { readEntityIndexState } from "../entity-mention-index-state.js";
import { log } from "../logger.js";
import { readRecallRules } from "../semantic-rule-verifier.js";
import type { StorageManager } from "../storage.js";
import { loadIrcPreferences } from "./compounding-recall-sections.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";
import { resolveVerifiedRulesPlan } from "./verified-rules-plan.js";

type RecallCacheWarmupDeps = Pick<
  RecallInternalDeps,
  "config" | "isRecallSectionEnabled" | "getRecallSectionNumber" | "storage"
>;

/**
 * Load what the first recalls after a restart would otherwise load while the
 * caller waits. Consolidated preferences matter most: they come from the whole
 * corpus, and the hot-memories cache expires, so a first recall that arrives
 * after its TTL re-reads every memory file.
 *
 * Runs after the corpus cache is warm, through the same loaders and gates that
 * recall uses, so the cache keys match and a disabled section costs nothing.
 * It only reads: no recall snapshot, impression or access count is written.
 * Steps run one at a time so a recall that arrives meanwhile is not starved,
 * and it joins a load already in flight. A failed step is logged and skipped,
 * and the recall then loads that part itself.
 *
 * `storage` is the router's storage for the default namespace, which the
 * sections read through. `deps.storage` is the primary storage: recall samples
 * the corpus language from that one, and the two can be different directories.
 */
export async function warmRecallCaches(
  deps: RecallCacheWarmupDeps,
  storage: StorageManager,
  signal: AbortSignal,
): Promise<void> {
  const { config } = deps;
  const steps: Array<[name: string, load: () => Promise<void>]> = [];

  // With the hot-memories cache off these reads are never kept.
  if (storage.isHotCacheEnabled()) {
    steps.push(["preferences", async () => void (await loadIrcPreferences(deps, [storage], "warmup"))]);
    const rules = resolveVerifiedRulesPlan(deps);
    // The rule search opens its own storage without a secure-store key, so it
    // looks its caches up under the empty key id. Rules loaded under a key
    // would never be found there.
    if (rules.enabled && rules.maxResults > 0 && storage.hotCacheKeyId() === "") {
      steps.push(["rules", async () => void (await readRecallRules(storage, rules.instantOnly))]);
    }
    if (config.procedural?.enabled === true && deps.isRecallSectionEnabled("procedure-recall", true)) {
      // Without a projection this loads nothing: procedure recall then reads the
      // whole corpus, which is kept only for the hot-memories TTL and which the
      // fact-hash build at startup has already read through this storage.
      steps.push(["procedures", async () => void (await readCategoryMemories(storage, "procedure"))]);
    }
  }
  // With namespaces on, recall never answers from the saved index, and it can be tens of MB.
  if (
    !resolveNamespaceCapabilities(config).namespaces &&
    resolveRecallAuxiliaryCapabilities(config).entityRetrieval &&
    deps.isRecallSectionEnabled("entity-retrieval", true)
  ) {
    steps.push(["entity index", async () => void (await readEntityIndexState(storage, signal))]);
  }
  steps.push(["corpus language", () => warmCorpusLanguage(deps.storage)]);

  const startedAt = Date.now();
  for (const [name, load] of steps) {
    if (signal.aborted) return;
    try {
      await load();
    } catch (err) {
      log.debug(`recall cache warmup: ${name} failed (non-fatal): ${err}`);
    }
  }
  log.info(`Recall cache warmup: complete in ${Date.now() - startedAt}ms`);
}
