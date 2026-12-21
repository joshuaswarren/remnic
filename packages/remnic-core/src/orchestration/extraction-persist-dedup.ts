//! Dedup-path maintenance: when an exact duplicate short-circuits a write,
//! the pass still (a) lets the duplicate advance the per-entity CUSUM
//! contradiction gate and resolve when it alarms, and (b) backfills
//! bi-temporal bounds onto the surviving copy. Both are gated on the same
//! evidence-eligibility checks the normal write path applies before
//! contradiction resolution — a duplicate that would fail them must not
//! observe or resolve either.

import type { StorageManager } from "../storage.js";
import type {
  ExtractedFact,
  ImportanceLevel,
  MemoryCategory,
  MemoryFile,
  MemoryFrontmatter,
  PluginConfig,
} from "../types.js";
import type { FactEventTime } from "../event-time.js";
import type { FaithfulnessResult } from "../extraction-faithfulness.js";
import type { JudgeVerdict } from "../extraction-judge.js";
import { isAboveImportanceThreshold } from "../importance.js";
import { resolveRecallEnhancementCapabilities } from "../capabilities.js";
import { log } from "../logger.js";
import { findActiveConnectorDuplicate, type FactDedupMatchOptions } from "./fact-dedup-window.js";
import type { ExtractionAnchorSnapshot } from "./extraction-anchor-snapshot.js";
import type { ExtractionPersistDeps } from "./extraction-persist-deps.js";

/** Backfill callback for promoted shared/profile copies — provided by the
 *  persist coordinator, which owns the promotion-resolution context. */
export type DedupPromotionBackfill = (args: {
  sourceStorage: StorageManager;
  content: string;
  category: string;
  confidence: number;
  entityRef?: string;
  structuredAttributes?: Record<string, string>;
  sourceConnector?: string;
  bounds: {
    invalidAt?: string;
    validFrom?: string;
    observedAt?: string;
    eventTimeSource?: "extracted" | "assumed";
  };
}) => Promise<void>;

export interface DedupPostConfirmContext {
  deps: ExtractionPersistDeps;
  storage: StorageManager;
  fact: ExtractedFact;
  writeCategory: MemoryCategory;
  factLoopIndex: number;
  importanceLevel: ImportanceLevel;
  faithfulnessMode: PluginConfig["extractionFaithfulnessGate"];
  faithfulnessResultsByFactIndex?: Map<number, FaithfulnessResult> | null;
  judgeVerdictsByFactIndex?: Map<number, JudgeVerdict> | null;
  biTemporal?: FactEventTime;
  contentHashDedupKey: string;
  dedupMatchOpts: FactDedupMatchOptions;
  sourceConnector?: string;
  anchorSnapshots: ExtractionAnchorSnapshot;
  backfillPromotionCopies: DedupPromotionBackfill;
}

/** Evidence eligibility shared by the temporal-bounds backfill and the
 *  dedup-path contradiction observation. The normal write path never lets a
 *  fact that fails these gates reach contradiction resolution
 *  (faithfulness, requireSpans, judge durability, #372 importance), so a
 *  duplicate that would fail them must not observe or resolve either. */
export function dedupFactEligibleForResolution(ctx: DedupPostConfirmContext): boolean {
  const fr = ctx.faithfulnessResultsByFactIndex?.get(ctx.factLoopIndex);
  const faithfulnessWouldPending =
    ctx.faithfulnessMode === "enforce" &&
    fr?.ok === true &&
    (fr.verdict === "unsupported" || fr.verdict === "contradicted");
  const requireSpansWouldPending =
    ctx.deps.config.provenance?.requireSpans === true &&
    ctx.fact.requireSpansPending === true;
  const judgeVerdict = ctx.judgeVerdictsByFactIndex?.get(ctx.factLoopIndex);
  const judgeWouldGate =
    !ctx.deps.config.extractionJudgeShadow &&
    judgeVerdict !== undefined &&
    !judgeVerdict.durable;
  // Importance gate (cursor PRRT_OvKnS): below-threshold duplicates would
  // never persist (#372) and carry no judge verdict (the pre-filter skips
  // them), so they must not expire an active fact.
  return (
    isAboveImportanceThreshold(ctx.importanceLevel, ctx.deps.config.extractionMinImportanceLevel) &&
    !faithfulnessWouldPending &&
    !requireSpansWouldPending &&
    !judgeWouldGate
  );
}

/** The verdict shape `checkForContradiction` returns — hoisted so the
 *  window-suppression paths can hand an already-detected verdict back in. */
export type DedupContradictionVerdict = {
  supersededId: string;
  confidence: number;
  reason: string;
  supersededPath: string;
  supersededCreated: string;
  supersededTags: string[];
  supersedeAuthorized?: boolean;
};

/** Repeated identical evidence still advances the per-entity CUSUM gate —
 *  skipping the check would freeze the accumulator below alarm forever.
 *  Detection runs against the surviving copy; when the alarm fires the
 *  resolve targets that same copy (the complete dedup predicate — same
 *  category, active, normalized content, connector — picks the survivor the
 *  confirm matched, never a content-only lookalike), and every detected
 *  verdict records a `contradicts` link on it for review. */
async function observeAndResolveDedupContradiction(ctx: DedupPostConfirmContext): Promise<void> {
  let contradiction: DedupContradictionVerdict | null | undefined;
  if (
    resolveRecallEnhancementCapabilities(ctx.deps.config).contradictionDetection &&
    dedupFactEligibleForResolution(ctx)
  ) {
    const targetNamespace = ctx.deps.storageDirNamespace(ctx.storage.dir);
    contradiction = await ctx.deps.checkForContradiction(
      ctx.fact.content,
      ctx.writeCategory,
      targetNamespace,
      {
        entityRef: ctx.fact.entityRef,
        structuredAttributes: ctx.fact.structuredAttributes,
        storageSnapshot: await ctx.anchorSnapshots.get(ctx.storage, ctx.fact.entityRef),
      },
    );
  }
  await resolveDedupContradictionOnSurvivor(ctx, contradiction);
}

/** Apply an already-detected verdict to the surviving duplicate: retire the
 *  old memory under the survivor's id when the gate authorized it, then
 *  annotate the survivor. Shared by the post-confirm observe path (fresh
 *  verdict) and the fact-dedup-window suppression paths — a write that
 *  loses the window race must still land its alarmed verdict on the winner,
 *  because re-detecting would double-advance the CUSUM accumulator and the
 *  suppressed caller otherwise discards an authorization the gate already
 *  consumed. */
export async function resolveDedupContradictionOnSurvivor(
  ctx: DedupPostConfirmContext,
  contradiction: DedupContradictionVerdict | null | undefined,
): Promise<void> {
  if (!contradiction) return;
  const existing = await findActiveConnectorDuplicate(ctx.storage, ctx.dedupMatchOpts);
  if (!existing) {
    log.debug(
      "dedup: CUSUM gate alarmed for a duplicate whose surviving copy was not found; leaving for the next write",
    );
    return;
  }
  let survivorIsReplacement = false;
  if (contradiction.supersedeAuthorized && ctx.deps.config.contradictionAutoResolve) {
    // Resolve against the already-persisted copy, not a new write: it is
    // the replacement the gate has now authorized.
    const outcome = await ctx.deps.applyDeferredContradictionResolve(
      contradiction,
      ctx.storage,
      existing.frontmatter.id,
      false,
    );
    // Mirror the write paths: the retired memory leaves the per-pass anchor
    // snapshot so a later fact in this pass cannot re-target it as a
    // contradiction candidate.
    if (outcome === "resolved" || outcome === "lost_race") {
      await ctx.anchorSnapshots.remove(ctx.storage, contradiction.supersededId);
      // The forward `supersedes` edge belongs on the survivor only when the
      // retire actually landed under its id — a lost race may have retired
      // the old memory under a different replacement, and claiming
      // supersession there would fork the chain.
      try {
        const retired = await ctx.storage.getMemoryByIdIncludingArchived(
          contradiction.supersededId,
        );
        survivorIsReplacement =
          retired?.frontmatter.status === "superseded" &&
          retired.frontmatter.supersededBy === existing.frontmatter.id;
      } catch (err) {
        log.warn(`dedup: supersession state read for ${contradiction.supersededId} failed: ${err}`);
      }
    }
  }
  // Every detected verdict annotates the surviving copy — alarmed or merely
  // accumulating — with the contradiction link recorded for review, plus
  // `supersedes` when this resolve made the survivor the replacement (the
  // normal write path persists both on the new write's envelope).
  // `existing` may live on the cold tier: `findActiveConnectorDuplicate`
  // unions hot+cold, but `addLinksToMemory` scans hot only and returns
  // false, so patch the returned MemoryFile by path instead. The write is
  // fingerprint-checked first; on a concurrent change re-lookup once and
  // patch the fresh snapshot.
  const annotate = (target: MemoryFile): Partial<MemoryFrontmatter> => {
    const links = [...(target.frontmatter.links ?? [])];
    if (
      !links.some(
        (l) => l.targetId === contradiction.supersededId && l.linkType === "contradicts",
      )
    ) {
      links.push({
        targetId: contradiction.supersededId,
        linkType: "contradicts",
        strength: contradiction.confidence,
        reason: contradiction.reason,
      });
    }
    const patch: Partial<MemoryFrontmatter> = {
      links,
      updated: new Date().toISOString(),
    };
    if (survivorIsReplacement && target.frontmatter.id === existing.frontmatter.id) {
      patch.supersedes = contradiction.supersededId;
    }
    return patch;
  };
  try {
    let target: MemoryFile | null = existing;
    let wrote = await ctx.storage.writeMemoryFrontmatterIfUnchanged(target, annotate(target));
    if (!wrote) {
      target = await findActiveConnectorDuplicate(ctx.storage, ctx.dedupMatchOpts);
      if (target) {
        wrote = await ctx.storage.writeMemoryFrontmatterIfUnchanged(target, annotate(target));
      }
    }
    if (!wrote) {
      log.warn(
        `dedup: recording contradiction link on surviving copy ${existing.frontmatter.id} failed`,
      );
    }
  } catch (err) {
    log.warn(`dedup: recording contradiction link on surviving copy failed: ${err}`);
  }
}

/** Backfill bi-temporal bounds onto the surviving copy when a duplicate
 *  short-circuits (#1671/#1707): persist-time hit OR a raced duplicate
 *  suppressed inside the fact-dedup window. Facts only; a corrected start
 *  bound counts. Skipped when a downstream gate would reject the candidate. */
export async function backfillDuplicateTemporalBounds(ctx: DedupPostConfirmContext): Promise<void> {
  if (
    !(
      ctx.biTemporal &&
      ctx.writeCategory === "fact" &&
      (ctx.biTemporal.validUntil || ctx.biTemporal.validFrom)
    )
  ) {
    return;
  }
  if (!dedupFactEligibleForResolution(ctx)) return;
  await ctx.deps.backfillTemporalBoundsOnDedupHit(
    ctx.storage,
    ctx.contentHashDedupKey,
    {
      invalidAt: ctx.biTemporal.validUntil,
      // #1707 thread 2 — carry the corrected start bound too.
      validFrom: ctx.biTemporal.validFrom,
      observedAt: ctx.biTemporal.observedAt,
      eventTimeSource: ctx.biTemporal.eventTimeSource,
    },
    ctx.fact.entityRef,
    ctx.sourceConnector,
  );
  // #1707 thread 1 — a short-circuited source branch never reaches the
  // promotion dedup paths, so promoted shared/profile copies written before
  // the source fact carried resolved bounds stay stale and cross-namespace
  // recall surfaces an expired fact. Backfill the promotion targets too
  // (fail-open, backfill-only — never writes a new promoted copy).
  await ctx.backfillPromotionCopies({
    sourceStorage: ctx.storage,
    content: ctx.fact.content,
    category: ctx.writeCategory,
    confidence: ctx.fact.confidence,
    entityRef: ctx.fact.entityRef,
    structuredAttributes: ctx.fact.structuredAttributes,
    sourceConnector: ctx.sourceConnector,
    bounds: {
      invalidAt: ctx.biTemporal.validUntil,
      validFrom: ctx.biTemporal.validFrom,
      observedAt: ctx.biTemporal.observedAt,
      eventTimeSource: ctx.biTemporal.eventTimeSource,
    },
  });
}

/** Everything the dedup short-circuit path does after a confirmed duplicate:
 *  gate observation/resolve plus the bi-temporal bounds backfill. */
export async function runDedupPostConfirm(ctx: DedupPostConfirmContext): Promise<void> {
  await observeAndResolveDedupContradiction(ctx);
  await backfillDuplicateTemporalBounds(ctx);
}
