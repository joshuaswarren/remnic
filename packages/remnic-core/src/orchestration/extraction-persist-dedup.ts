//! Dedup-path maintenance: when an exact duplicate short-circuits a write,
//! the pass still (a) lets the duplicate advance the per-entity CUSUM
//! contradiction gate and resolve when it alarms, and (b) backfills
//! bi-temporal bounds onto the surviving copy. Both are gated on the same
//! evidence-eligibility checks the normal write path applies before
//! contradiction resolution — a duplicate that would fail them must not
//! observe or resolve either.

import type { StorageManager } from "../storage.js";
import type { ExtractedFact, ImportanceLevel, MemoryCategory, PluginConfig } from "../types.js";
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

/** Repeated identical evidence still advances the per-entity CUSUM gate —
 *  skipping the check would freeze the accumulator below alarm forever.
 *  Detection runs against the surviving copy; when the alarm fires the
 *  resolve targets that same copy (the complete dedup predicate — same
 *  category, active, normalized content, connector — picks the survivor the
 *  confirm matched, never a content-only lookalike), and every detected
 *  verdict records a `contradicts` link on it for review. */
async function observeAndResolveDedupContradiction(ctx: DedupPostConfirmContext): Promise<void> {
  let contradiction:
    | {
        supersededId: string;
        confidence: number;
        reason: string;
        supersededPath: string;
        supersededCreated: string;
        supersededTags: string[];
        supersedeAuthorized?: boolean;
      }
    | null
    | undefined;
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
  if (!contradiction) return;
  const existing = await findActiveConnectorDuplicate(ctx.storage, ctx.dedupMatchOpts);
  if (!existing) {
    log.debug(
      "dedup: CUSUM gate alarmed for a duplicate whose surviving copy was not found; leaving for the next write",
    );
    return;
  }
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
    }
  }
  // Every detected verdict annotates the surviving copy — alarmed or merely
  // accumulating, the contradiction link is recorded for review instead of
  // being discarded with the verdict.
  try {
    await ctx.storage.addLinksToMemory(existing.frontmatter.id, [
      {
        targetId: contradiction.supersededId,
        linkType: "contradicts",
        strength: contradiction.confidence,
        reason: contradiction.reason,
      },
    ]);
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
