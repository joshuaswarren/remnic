/**
 * Recall response assembly (issue #1906), extracted from access-recall-surface.ts
 * to keep that grandfathered file within its structural-ratchet ceiling
 * (#1520/#1995). Verbatim move of `AccessRecallSurface.assembleRecallResponse`
 * as a free function taking the surface's dependency bundle; behavior unchanged.
 */
import type { LastRecallSnapshot } from "./recall-state.js";
import type { AccessAuditResult } from "./access-audit.js";
import type { AccessRecallSurfaceDeps } from "./access-recall-surface.js";
import {
  EngramAccessInputError,
  type EngramAccessMemorySummary,
  type EngramAccessRecallRequest,
  type EngramAccessRecallResponse,
} from "./access-service.js";
import { type BudgetDecision, toBudgetWarning } from "./cross-namespace-budget.js";
import { decideDisclosureEscalation } from "./recall-disclosure-escalation.js";
import { type TagMatchMode, applyTagFilter, normalizeTags, parseTagMatch } from "./recall-tag-filter.js";
import { resolveRecallAuxiliaryCapabilities } from "./capabilities.js";
import type { IncludedMemory } from "./included-memories.js";
import { filterRenderedRecallMemories, recallMemoryKey, type RenderedRecallMemories } from "./recall-rendered-memories.js";
import type { RecallDisclosure, RecallPlanMode } from "./types.js";
import { displaySafeRecallSnapshot } from "./orchestration/recall-result-formatter.js";
import {
  boundRecallContextComposition,
  composeMissingMemoryContext,
  composeRecallContext,
  type RecallContextComposition,
} from "./recall-context-composition.js";
import { applyRecallFraming, resolveRecallFraming } from "./recall-framing.js";
import { parseRecallHoldoutRate, planRecallHoldout, recallHoldoutLedgerFor } from "./recall-holdout.js";

/**
 * Build the recall response from the completed pipeline (issue #1906 review
 * #5). Extracted so executeRecall can wrap the ENTIRE post-reservation
 * operation — this method plus orchestrator.recall — in one rollback guard,
 * releasing the reserved budget entry on any failure through response
 * construction. `budgetRecordPrincipal` is threaded back unchanged.
 */
export async function assembleRecallResponse(
  deps: AccessRecallSurfaceDeps,
  params: {
  request: EngramAccessRecallRequest;
  context: string;
  contextComposition?: RecallContextComposition;
  renderedMemories?: RenderedRecallMemories;
  snapshot: LastRecallSnapshot | null;
  storageCorpusVersionsAtRecallStart: Array<{ namespace: string; version: number | null }>;
  query: string;
  mode: RecallPlanMode | undefined;
  namespace: string;
  requestedDisclosure: RecallDisclosure;
  callerProvidedDisclosure: boolean;
  topK: number | undefined;
  principal: string;
  authenticatedPrincipal: string | undefined;
  startedAt: number;
  budgetDecision: BudgetDecision;
  budgetRecordPrincipal: string | null;
}): Promise<{
  response: EngramAccessRecallResponse;
  budgetRecordPrincipal: string | null;
}> {
  const {
    request,
    context,
    contextComposition,
    renderedMemories,
    snapshot,
    storageCorpusVersionsAtRecallStart,
    query,
    mode,
    namespace,
    requestedDisclosure,
    callerProvidedDisclosure,
    topK,
    principal,
    authenticatedPrincipal,
    startedAt,
    budgetDecision,
    budgetRecordPrincipal,
  } = params;
  const effectiveNamespace = snapshot?.namespace
    ? deps.resolveNamespace(snapshot.namespace)
    : namespace;
  // Auto-escalation policy (issue #677 PR 4/4).  When the operator
  // configured `recallDisclosureEscalation: "auto"` AND the caller
  // did not explicitly choose a disclosure level AND recall produced
  // a low-confidence result set (proxied by fill ratio: results
  // returned / topK requested), we escalate the default `chunk`
  // shape to `section` so the LLM gets richer context to compensate
  // for ambiguous retrieval.  Manual mode and explicit caller
  // disclosure both bypass the policy.  Documented in
  // `recall-disclosure-escalation.ts` and unit-tested there.
  // Confidence-proxy denominator: priority order is
  //   1. `snapshot.budgetsApplied.appliedTopK` (ALWAYS wins) — this is
  //      the limit the orchestrator actually applied after planner /
  //      minimal-mode / section-cap narrowing.  Codex P1 rounds 2+3
  //      on #705 emphasize that even a caller's explicit `request.topK`
  //      is wrong when the orchestrator caps below it (e.g. topK=50
  //      but appliedTopK=3 makes a 2-hit recall actually 0.67, not
  //      0.04).
  //   2. The caller's explicit `topK` when the snapshot lacks
  //      `budgetsApplied` (early-return paths, error cases).
  //   3. Config `qmdMaxResults` as a last-resort fallback.
  // Floor at observed-results so the ratio stays in [0, 1] even if
  // any of the signals drifts below the actual hit count.
  const resultsReturned = snapshot?.memoryIds?.length ?? 0;
  const appliedTopK = snapshot?.budgetsApplied?.appliedTopK;
  const configMaxResults =
    typeof deps.orchestrator.config.qmdMaxResults === "number" &&
    Number.isFinite(deps.orchestrator.config.qmdMaxResults) &&
    deps.orchestrator.config.qmdMaxResults > 0
      ? deps.orchestrator.config.qmdMaxResults
      : 0;
  const topKDenominator =
    typeof appliedTopK === "number" &&
    Number.isFinite(appliedTopK) &&
    appliedTopK > 0
      ? Math.max(appliedTopK, resultsReturned)
      : typeof topK === "number" && topK > 0
        ? Math.max(topK, resultsReturned)
        : Math.max(configMaxResults, resultsReturned, 1);
  // When the recall produced no snapshot (sessionless / namespace
  // mismatch / early-return path), there is no confidence signal to
  // base escalation on.  Pass `undefined` so the helper takes its
  // `no-top-k-confidence` branch instead of computing 0/N=0 and
  // forcing auto-escalation on every sessionless caller (Codex P2
  // review on PR #705).
  const topKConfidence =
    snapshot && topKDenominator > 0
      ? Math.min(1, resultsReturned / topKDenominator)
      : undefined;
  const escalationDecision = decideDisclosureEscalation({
    mode: deps.orchestrator.config.recallDisclosureEscalation,
    threshold: deps.orchestrator.config.recallDisclosureEscalationThreshold,
    originalDisclosure: requestedDisclosure,
    callerProvidedDisclosure,
    topKConfidence,
  });
  const disclosure = escalationDecision.effective;
  // Gate the raw-excerpt LCM read with the SAME read-authorization namespace
  // `lcmSearch` + the in-prompt LCM sections use (#1505 thread 2f7), so
  // `disclosure: "raw"` never attaches `<principal>-project-*` overlay rows
  // when the principal can WRITE but not READ its self base (or
  // `defaultRecallNamespaces` omits `self`). Computed ONLY for raw disclosure:
  // it is the sole consumer, and resolving the overlay on every chunk/section
  // recall would be wasted work — keeping non-raw recall byte-for-byte
  // unchanged.
  // Trim the sessionKey to match what `orchestrator.recall(...)` already does
  // (`request.sessionKey?.trim() || undefined`) and what the x-ray raw-excerpt
  // path uses (cursor "Raw excerpt key not trimmed"). A whitespace-padded key
  // otherwise drives recall under one identity but resolves the raw-excerpt
  // overlay namespace + LCM `session_id` under a DIFFERENT (untrimmed) prefix,
  // so excerpts are gated/queried inconsistently with recall and the x-ray path.
  const trimmedSessionKey = request.sessionKey?.trim() || undefined;
  const rawExcerptNamespace =
    disclosure === "raw"
      ? deps.resolveRawExcerptReadNamespace(
          request.namespace,
          trimmedSessionKey,
          authenticatedPrincipal,
        )
      : undefined;
  // `undefined` for an IMPLICIT raw recall means NO readable LCM namespace
  // exists (restrictive `default` READ policy, no readable overlay/self) —
  // suppress excerpts rather than fall back to the write/overlay namespace the
  // read gate excludes (#1505 thread NBHWz). An EXPLICIT namespace always
  // resolves (or throws) above, so suppression only applies to the implicit
  // path.
  const hasExplicitNamespace =
    typeof request.namespace === "string" &&
    request.namespace.trim().length > 0;
  const rawExcerptsSuppressed =
    disclosure === "raw" &&
    !hasExplicitNamespace &&
    rawExcerptNamespace === undefined;
  // Ordered, read-authorized LCM read key SET (#1505 fallback unification) so
  // raw disclosure finds excerpts a branch-scoped session archived at
  // project/root scope — exactly as recall + `lcmSearch` do. Only with a
  // concrete sessionKey; already read-gated.
  const rawExcerptSessionIds =
    disclosure === "raw" && rawExcerptNamespace && trimmedSessionKey
      ? deps.resolveLcmReadSessionIds(
          request.namespace,
          rawExcerptNamespace,
          trimmedSessionKey,
          authenticatedPrincipal,
        )
      : undefined;
  const includedByResult = new Map<EngramAccessMemorySummary, IncludedMemory>();
  let results = await deps.serializeRecallResults(snapshot, disclosure, {
    query,
    sessionKey: trimmedSessionKey,
    includedByResult,
    ...(rawExcerptNamespace ? { rawExcerptNamespace } : {}),
    ...(rawExcerptSessionIds !== undefined ? { rawExcerptSessionIds } : {}),
    ...(rawExcerptsSuppressed ? { rawExcerptsSuppressed } : {}),
  });

  // Tag filter (issue #689). Applied post-recall, post-serialization so
  // the actual frontmatter tags are already loaded onto each result. When
  // `tags` is absent or empty the filter is a no-op; an invalid `tagMatch`
  // throws via `parseTagMatch` (CLAUDE.md rule 51).
  const filterTags = normalizeTags(request.tags);
  let tagMatchMode: TagMatchMode | undefined;
  try {
    tagMatchMode = parseTagMatch(request.tagMatch);
  } catch (err) {
    throw new EngramAccessInputError(
      err instanceof Error ? err.message : String(err),
    );
  }
  // Opt-in PAWL holdout (Workbook #363). An out-of-range rate is an input
  // error for an in-process caller too, never a silent default.
  let holdoutRate: number | undefined;
  try {
    holdoutRate = parseRecallHoldoutRate(request.holdoutRate);
  } catch (err) {
    throw new EngramAccessInputError(
      err instanceof Error ? err.message : String(err),
    );
  }
  let effectiveComposition: RecallContextComposition = contextComposition ?? { context };
  let tagsDroppedResults = false;
  if (filterTags && filterTags.length > 0) {
    const beforeCount = results.length;
    const { results: admitted } = applyTagFilter(results, {
      tags: filterTags,
      tagMatch: tagMatchMode,
    });
    results = admitted;
    tagsDroppedResults = results.length < beforeCount;
    // Codex P1: `context` was generated by orchestrator.recall(...)
    // BEFORE the tag filter ran, so it can contain memories that don't
    // match the requested tags. Surfaces consuming `context` (the
    // prompt-injection string) would leak excluded content into the
    // LLM. When the filter actually drops any result, rebuild context
    // from the admitted set so excluded content is unreachable through
    // any field of the response. The rebuilt context concatenates each
    // admitted result's available text (full content at section/raw
    // disclosure, otherwise the preview) — a different wire format
    // than the orchestrator's native context, but a strict subset
    // safe to inject.
    const admittedIds = new Set(results.map((r) => r.id));
    // A rejected/absent/empty snapshot serializes to zero results, so the
    // count comparison already covers it and nothing in `context` is
    // tag-verified - a nonempty tag filter must still suppress that
    // unverified memory text (#3514 review). Sessionless recalls record an
    // empty-but-nonnull snapshot, which counts the same as absent here.
    // The one exception is a locked secure store: its early-return context
    // is a non-memory diagnostic (the unlock instructions), not recall text,
    // so it survives the filter (#3514 review).
    const secureStoreLocked =
      snapshot === null &&
      resolveRecallAuxiliaryCapabilities(deps.orchestrator.config).secureStore &&
      !deps.orchestrator.storage.isSecureStoreUnlocked();
    // Skip the rebuild when rendered rows are available: the filtered path
    // below preserves citations, while a rebuild would invalidate the row
    // offsets it relies on.
    const droppedAny =
      tagsDroppedResults ||
      (!secureStoreLocked && results.length === 0 && effectiveComposition.context.trim().length > 0);
    if (droppedAny && !(snapshot && renderedMemories)) {
      const priorDegradation = effectiveComposition.degradation;
      const filteredContext = results
        .map((result) => result.content || result.preview)
        .filter((s) => s.length > 0)
        .join("\n\n");
      const rebuilt = boundRecallContextComposition({
        context: filteredContext,
        footer: effectiveComposition.footer,
        maxChars: deps.orchestrator.config.recallBudgetChars,
      });
      effectiveComposition =
        priorDegradation?.reason === "backend-unavailable"
          ? rebuilt.context.trim().length === 0
            ? composeMissingMemoryContext({ detail: priorDegradation.detail })
            : {
                ...rebuilt,
                degradation: {
                  state: "degraded" as const,
                  reason: "backend-unavailable" as const,
                  detail: priorDegradation.detail,
                  ...(rebuilt.degradation?.budget ? { budget: rebuilt.degradation.budget } : {}),
                },
              }
          : rebuilt;
    }
  }
  // Reconcile rendered rows against materialized results on every recall,
  // not just tag-filtered ones: rows whose memory failed to serialize after
  // retrieval (e.g. deleted between recall and read) must not stay in the
  // injected context even when no tag filter ran.
  if (snapshot && renderedMemories) {
    const admitted = new Set(results.flatMap((result) => {
      const included = includedByResult.get(result);
      return included ? [recallMemoryKey(included)] : [];
    }));
    const reconciled = filterRenderedRecallMemories(
      effectiveComposition, renderedMemories, admitted, tagsDroppedResults,
    );
    if (holdoutRate !== undefined && trimmedSessionKey) {
      // Only a result with a row in the injected context can be withheld or
      // counted: the rest was not going to reach the model either way.
      const renderedKeys = new Set(renderedMemories.rows.flatMap(({ reference }) =>
        reference ? [recallMemoryKey(reference)] : []));
      const holdout = planRecallHoldout(results, {
        sessionKey: trimmedSessionKey,
        rate: holdoutRate,
        isInjectable: (result) => {
          const included = includedByResult.get(result);
          return included !== undefined && renderedKeys.has(recallMemoryKey(included));
        },
      });
      const held = holdout.withheld.length > 0
        ? filterRenderedRecallMemories(
            effectiveComposition,
            renderedMemories,
            new Set(holdout.kept.flatMap((result) => {
              const included = includedByResult.get(result);
              return included ? [recallMemoryKey(included)] : [];
            })),
            tagsDroppedResults,
          )
        : effectiveComposition;
      // The filter hands back the same composition when it could not cut the
      // rows out. Then nothing was withheld: the results stay whole and the
      // memories are recorded as injected, which is what the model saw.
      const applied = held !== effectiveComposition;
      if (applied) results = holdout.kept;
      effectiveComposition = applied ? held : reconciled;
      // Bookkeeping must never fail or delay the recall.
      void recallHoldoutLedgerFor(deps.orchestrator.config.memoryDir)
        .recordAssignment({
          sessionKey: trimmedSessionKey,
          injected: applied ? holdout.injected : [...holdout.injected, ...holdout.withheld],
          withheld: applied ? holdout.withheld : [],
        })
        .catch(() => undefined);
    } else {
      effectiveComposition = reconciled;
    }
    // A tag filter that empties the rendered context on a degraded backend
    // must still surface the missing-memory recovery instead of returning a
    // silent empty context (mirrors the rebuild path above).
    if (
      tagsDroppedResults &&
      effectiveComposition.degradation?.reason === "backend-unavailable" &&
      effectiveComposition.context.trim().length === 0
    ) {
      effectiveComposition = composeMissingMemoryContext({
        detail: effectiveComposition.degradation.detail,
      });
    }
  }
  // Opt-in QCQ framing (Workbooks #273): query before and after the context.
  const effectiveContext = applyRecallFraming(
    composeRecallContext(effectiveComposition),
    resolveRecallFraming(request.qcq),
    query,
  );
  const filteredMemoryIds = results.map((result) => result.id);
  const debug = await deps.buildRecallDebug(
    snapshot,
    effectiveNamespace,
    request.includeDebug === true,
    request.sessionKey,
  );
  // Relativize the debug snapshot's absolute internal paths (#2077). The
  // snapshot returned by buildRecallDebug is the LIVE cached object (kept
  // absolute for tracking/x-ray), so build a display-safe COPY rather than
  // mutating it — mirroring the top-level `budgetsApplied` relativization.
  const debugSnapshot = debug?.snapshot;
  const safeDebug =
    debug && debugSnapshot
      ? { ...debug, snapshot: displaySafeRecallSnapshot(debugSnapshot, deps.orchestrator.config.memoryDir) }
      : debug;

  // Fire-and-forget audit recording. Must never block or crash recall.
  let auditAnomalies: AccessAuditResult["anomalies"] | undefined;
  if (deps.auditAdapter) {
    try {
      const resolvedAgentId = principal ?? "__anonymous__";
      const auditEntry = {
        ts: new Date().toISOString(),
        sessionKey: request.sessionKey ?? "",
        agentId: resolvedAgentId,
        trigger: "access-surface",
        queryText: query,
        candidateMemoryIds: snapshot?.memoryIds ?? [],
        // Audit must reflect what was actually injected, not what
        // recall produced before the tag filter. Using `context`
        // (pre-filter) overstates injectedChars and can leak content
        // from excluded memories into the audit summary (cursor
        // Medium on PR #712).
        summary: effectiveContext.slice(0, 200) || null,
        injectedChars: effectiveContext.length,
        toggleState: "enabled" as const,
        latencyMs: Date.now() - startedAt,
        plannerMode: snapshot?.plannerMode ?? mode,
        requestedMode: mode,
        fallbackUsed: snapshot?.fallbackUsed ?? false,
        ...(effectiveComposition.degradation
          ? { degradation: effectiveComposition.degradation }
          : {}),
      };
      const auditResult = await deps.auditAdapter.record(
        resolvedAgentId || "__anonymous__",
        auditEntry,
      );
      auditAnomalies = auditResult.anomalies;
    } catch {
      // Audit failures must never crash the recall path.
    }
  }

  const retrievalFailure =
    effectiveComposition.degradation?.reason === "backend-unavailable"
      ? {
          reason: "backend_unavailable" as const,
          detail: effectiveComposition.degradation.detail ?? "backend_unavailable",
        }
      : undefined;

  return {
    response: {
      query,
      sessionKey: request.sessionKey,
      namespace: effectiveNamespace,
      context: effectiveContext,
      contextComposition: effectiveComposition,
      storageCorpusVersionsAtRecallStart,
      ...(retrievalFailure ? { retrievalFailure } : {}),
      count: results.length,
      memoryIds: filteredMemoryIds,
      results,
      recordedAt: snapshot?.recordedAt,
      // Caller-supplied ID echoes even when no matching snapshot exists —
      // sessionless recalls and timed-out recalls never recorded one (#3499).
      traceId: snapshot?.traceId ?? request.traceId,
      plannerMode: snapshot?.plannerMode ?? mode,
      fallbackUsed: snapshot?.fallbackUsed ?? false,
      sourcesUsed: snapshot?.sourcesUsed ?? [],
      disclosure,
      budgetsApplied: snapshot
        ? displaySafeRecallSnapshot(snapshot, deps.orchestrator.config.memoryDir).budgetsApplied
        : undefined,
      auditAnomalies,
      budgetWarning: toBudgetWarning(budgetDecision),
      latencyMs: snapshot?.latencyMs ?? (Date.now() - startedAt),
      timings: snapshot?.timings,
      debug: safeDebug,
    },
    // Non-null when this recall reserved a cross-namespace budget event at
    // admission (#1906). Single-flight followers use it to record their OWN
    // per-caller budget event (the pipeline — and its reserve — ran once).
    budgetRecordPrincipal,
  };
}


