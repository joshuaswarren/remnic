/**
 * Knowledge-index stale-while-revalidate (#3817).
 *
 * Extracted from EntityStore (storage.ts decomposition, #1526 playbook) so
 * entity-store.ts stays under the 1200-line review ratchet; the behavior is
 * the entity-store's own: the scored corpus cache serves stale while one
 * background rebuild refreshes it.
 */
import type { StorageManager } from "../storage.js";
import type { EntityFile, PluginConfig, ScoredEntity } from "../types.js";

/** The EntityStoreDeps subset the knowledge-index path touches (structural). */
export interface KnowledgeIndexSwrDeps {
  readonly storageManagerClass: typeof StorageManager;
  knowledgeIndexCache: { scored: ScoredEntity[]; builtAt: number; revision: number; keyId: string } | null;
  getEntityMutationVersion(): number;
  getEntityCacheSecureStoreKey(): string;
  normalizeEntityName(raw: string, type: string): string;
  readAllEntityFiles(): Promise<EntityFile[]>;
}

/** The caller-supplied limit when finite (explicit 0 keeps a valid 0), else the configured default. */
function overrideLimit(value: number | undefined, fallback: number): number {
  return finiteNumber(value) ? Math.max(0, Math.floor(value)) : fallback;
}

/** Type guard: Number.isFinite narrows to number for TS control flow. */
function finiteNumber(value: number | undefined): value is number {
  return Number.isFinite(value);
}

export class KnowledgeIndexSwr {
  /** The stored finally-chain: one rebuild at a time; see the kick site. */
  private rebuildChain: Promise<void> | null = null;

  whenFresh(): Promise<void> | null {
    return this.rebuildChain;
  }

  async build(
    config: PluginConfig,
    overrides?: { maxEntities?: number; maxChars?: number },
  ): Promise<{ result: string; cached: boolean }> {
    // The cache holds the SCORED corpus, not a rendered string: limits are
    // applied on every call, so explicit maxEntities/maxChars (which recall
    // always passes) reuse the same index instead of bypassing it into a
    // full entity-corpus reread (issue #3529).
    let scored: ScoredEntity[];
    let cached = false;
    const cache = this.deps.knowledgeIndexCache;
    // The shared entity mutation revision advances on every peer write
    // (knowledge-index-peer-write.test.ts): a TTL-fresh cache at a stale
    // revision would serve a corpus the directory has already outgrown.
    const liveRevision = this.deps.getEntityMutationVersion();
    // The corpus under the index is encrypted: the cache entry must also name
    // the secure-store key it was built under. A lock or relock mid-scan does
    // not advance the entity revision, so a revision-only stamp would let a
    // decrypted corpus publish past the lock and serve while locked (#3530).
    const liveKeyId = this.deps.getEntityCacheSecureStoreKey();
    if (
      cache &&
      cache.revision === liveRevision &&
      cache.keyId === liveKeyId &&
      Date.now() - cache.builtAt < this.deps.storageManagerClass.KNOWLEDGE_INDEX_CACHE_TTL_MS
    ) {
      scored = cache.scored;
      cached = true;
    } else if (cache) {
      // Stale while revalidate: a previous corpus (even an outdated one) is
      // infinitely better to serve than a 15-20 s full-corpus rebuild on the
      // event loop. Recall latency becomes independent of corpus size; the
      // rebuild runs in the background and publishes atomically under the
      // same revision/key guard as an inline build. One rebuild at a time.
      scored = cache.scored;
      cached = true;
      if (!this.rebuildChain) {
        // The field stores the finally-chain: its rejection is consumed by the
        // trailing catch so a failed rebuild never surfaces as an unhandled
        // rejection; awaiters read the same chain through whenFresh() and
        // handle it. The finally callback compares against the CHAIN (what
        // the field stores), not the inner rebuild, or the identity mismatch
        // never clears the slot.
        const chain = this.rebuild(liveRevision, liveKeyId)
          .finally(() => {
            if (this.rebuildChain === chain) this.rebuildChain = null;
          })
          .catch(() => {});
        this.rebuildChain = chain;
      }
    } else {
      scored = this.scoreCorpus(await this.deps.readAllEntityFiles(), new Date());
      // Publish only when the shared revision held across the corpus read:
      // a peer write landing mid-scan must not pin a half-seen corpus under
      // a revision the next call already knows is stale. The secure-store key
      // must also hold: a lock landing mid-scan leaves the revision untouched
      // while the just-read plaintext must not persist into a locked cache.
      if (
        this.deps.getEntityMutationVersion() === liveRevision &&
        this.deps.getEntityCacheSecureStoreKey() === liveKeyId
      ) {
        this.deps.knowledgeIndexCache = { scored, builtAt: Date.now(), revision: liveRevision, keyId: liveKeyId };
      }
    }

    // Sort by score descending, take top N
    const maxEntities = overrideLimit(overrides?.maxEntities, config.knowledgeIndexMaxEntities);
    const topN = scored.slice(0, maxEntities);

    if (topN.length === 0) return { result: "", cached };

    // Build markdown table
    const header = "## Knowledge Index\n\n| Entity | Type | Summary | Connected to |\n|--------|------|---------|-------------|";
    const rows: string[] = [];
    let totalChars = header.length;
    const maxChars = overrideLimit(overrides?.maxChars, config.knowledgeIndexMaxChars);

    for (const entity of topN) {
      const summary = entity.summary || `${entity.factCount} facts`;
      const connected = entity.topRelationships.length > 0
        ? entity.topRelationships.join(", ")
        : "—";
      const row = `| ${entity.name} | ${entity.type} | ${summary} | ${connected} |`;

      if (totalChars + row.length + 1 > maxChars) break;
      rows.push(row);
      totalChars += row.length + 1;
    }

    const result = rows.length === 0 ? "" : `${header}\n${rows.join("\n")}\n`;
    return { result, cached };
  }

  /**
   * Incrementally patch the written entity into the cached scored corpus
   * (#3817 deploy finding): a same-manager mutation must be visible on the
   * next recall (#3529) WITHOUT the 15-20 s inline full-corpus rebuild, so
   * the mutation upserts its own scored row and re-stamps the cache at the
   * current revision. Score consistency across the whole corpus converges
   * on the next background rebuild. No-op on a cold cache (the next build
   * picks the entity up) or on a secure-store key change (never serve a
   * corpus decrypted under a different key, #3530).
   */
  patchWrittenEntity(entity: EntityFile, preBumpRevision: number): void {
    const cache = this.deps.knowledgeIndexCache;
    if (!cache || this.deps.getEntityCacheSecureStoreKey() !== cache.keyId) return;
    // Advance only over the cache's own known state: if a peer write bumped
    // the shared revision between the cache's build and this mutation
    // (cache.revision !== preBumpRevision), stamping the current revision
    // would mask the peer write for a full TTL. Leave the cache stale in
    // that case - the SWR branch serves it and the background rebuild
    // converges both the peer write and this one.
    if (cache.revision !== preBumpRevision) return;
    // Drop only the rows for THIS entity, keyed on the canonical entity
    // identity: stored row names are raw input names (entity-store.ts:372),
    // so case/punctuation-only rewrites (ALICE, Mary-Jane vs Mary Jane)
    // resolve to the same file and must replace the old row, while
    // same-name entities of other types (person-alice vs project-alice)
    // are distinct rows. The full rebuild converges fuzzy-alias edges.
    const identityKey = this.deps.normalizeEntityName(entity.name, entity.type).toLowerCase();
    const scored = cache.scored.filter(
      (row) =>
        this.deps.normalizeEntityName(row.name, row.type).toLowerCase() !== identityKey ||
        row.type.toLowerCase() !== entity.type.toLowerCase(),
    );
    scored.unshift({
      name: entity.name,
      type: entity.type,
      score: this.deps.storageManagerClass.scoreEntity(entity, new Date()),
      factCount: entity.facts.length,
      summary: entity.synthesis ?? entity.summary,
      topRelationships: entity.relationships.slice(0, 3).map((r) => r.target),
    });
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
    this.deps.knowledgeIndexCache = {
      scored,
      // Keep the FULL build's age: restarting the TTL on every write would
      // let a write cadence faster than the TTL starve the background
      // rebuild forever (CodeRabbit #3818).
      builtAt: cache.builtAt,
      revision: this.deps.getEntityMutationVersion(),
      keyId: cache.keyId,
    };
  }

  /** The corpus read + score + publish, guarded by the same revision/key checks as an inline build. */
  private async rebuild(liveRevision: number, liveKeyId: string, rekick = true): Promise<void> {
    const scored = this.scoreCorpus(await this.deps.readAllEntityFiles(), new Date());
    if (this.deps.getEntityCacheSecureStoreKey() !== liveKeyId) {
      // A lock landing mid-scan must not persist just-read plaintext (#3530):
      // give up; the next recall kicks a fresh rebuild once unlocked.
      return;
    }
    if (this.deps.getEntityMutationVersion() === liveRevision) {
      this.deps.knowledgeIndexCache = { scored, builtAt: Date.now(), revision: liveRevision, keyId: liveKeyId };
      return;
    }
    // The revision advanced mid-scan (a write burst). One immediate re-scan
    // with the fresh revision lets the rebuild converge after the burst
    // instead of waiting for the next recall to kick it (Kilo #3817 round 2).
    // Bounded to one re-kick: under truly continuous writes each scan still
    // serves the stale corpus, which is the SWR contract.
    if (rekick) {
      await this.rebuild(this.deps.getEntityMutationVersion(), liveKeyId, false);
    }
  }

  private scoreCorpus(entities: EntityFile[], now: Date): ScoredEntity[] {
    const scored = entities.map((e) => ({
      name: e.name,
      type: e.type,
      score: this.deps.storageManagerClass.scoreEntity(e, now),
      factCount: e.facts.length,
      summary: e.synthesis ?? e.summary,
      topRelationships: e.relationships.slice(0, 3).map((r) => r.target),
    }));
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
    return scored;
  }

  constructor(private readonly deps: KnowledgeIndexSwrDeps) {}
}
