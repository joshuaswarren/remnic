/**
 * Recall X-ray snapshot schema (issue #570, PR 1).
 *
 * The X-ray surface is the unified, per-result attribution document that
 * merges the tier that served each memory, its score decomposition, any
 * graph path, an audit entry id, and the exact filter/eligibility ladder
 * that either admitted or rejected each candidate.  This file defines the
 * schema and an in-memory builder + builder-state helper.
 *
 * Scope for PR 1 (this slice):
 *   - Types only + pure builder functions (no IO, no rendering).
 *   - Orchestrator plumbing captures a snapshot when the caller passes
 *     `xrayCapture: true`.  No behavior change when the flag is absent.
 *   - NO new public surfaces here — CLI/HTTP/MCP land in later slices.
 *
 * The shared renderer lands in PR 2 at `recall-xray-renderer.ts`.  Do not
 * fork formatting logic into other surfaces; extend the renderer.
 */

import { randomUUID } from "node:crypto";

import { normalizeRetrievedMemoryProvenance, type RetrievedMemoryProvenance } from "./memory-provenance.js";
import { estimateTokenCount } from "./token-estimate.js";
import type { AnswerVerdicts, MemoryVerdict } from "./recall-xray-verdict.js";
import type { RecallDisclosure, RecallTierExplain } from "./types.js";
import type { StateLabel } from "./recall-state-view.js";
import { isRecallDisclosure } from "./types.js";
import type { RecallContextDegradation } from "./recall-context-composition.js";

/**
 * Estimate token cost of a payload for X-ray disclosure accounting.
 */
export function estimateRecallTokens(text: string | null | undefined): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  return estimateTokenCount(text);
}

/**
 * Aggregated per-disclosure token spend summary, computed by the
 * renderer from a snapshot's results.  Non-negative integers.
 */
export interface RecallXrayDisclosureSummary {
  chunk: { count: number; estimatedTokens: number };
  section: { count: number; estimatedTokens: number };
  raw: { count: number; estimatedTokens: number };
  /** Number of results without a recorded disclosure level. */
  unspecified: { count: number; estimatedTokens: number };
}

/**
 * Which retrieval source produced a given result.  This is the X-ray
 * tier ladder called out in issue #570 and is *distinct* from the
 * `RetrievalTier` enum (which describes issue #518's tier-explain
 * block).  Keeping the sets separate lets the two observability
 * surfaces evolve without conflating their vocabularies:
 *
 *   - `RetrievalTier`     — direct-answer eligibility ladder.
 *   - `RecallXrayServedBy` — which source materialized each result.
 */
export type RecallXrayServedBy =
  | "direct-answer"
  | "hybrid"
  | "graph"
  | "recent-scan"
  | "procedural"
  | "review-context"
  | "lcm-file-parts"
  | "lcm-tool-parts";

export const RECALL_XRAY_SERVED_BY_VALUES: readonly RecallXrayServedBy[] = [
  "direct-answer",
  "hybrid",
  "graph",
  "recent-scan",
  "procedural",
  "review-context",
  "lcm-file-parts",
  "lcm-tool-parts",
] as const;

export function isRecallXrayServedBy(
  value: unknown,
): value is RecallXrayServedBy {
  return (
    typeof value === "string" &&
    (RECALL_XRAY_SERVED_BY_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Score decomposition for a single X-ray result.
 *
 * All fields are optional because different tiers populate different
 * terms: `hybrid` reports vector + bm25 + mmr penalty, `direct-answer`
 * reports importance + tier prior, etc.  The only guaranteed field is
 * `final`, which is the post-combination score used for ordering.
 */
export interface RecallXrayScoreDecomposition {
  vector?: number;
  bm25?: number;
  importance?: number;
  mmrPenalty?: number;
  tierPrior?: number;
  /** Additive boost from `reinforcement_count` frontmatter (issue #687 PR 3/4). */
  reinforcementBoost?: number;
  /**
   * True only when `final` was captured from the retrieval pipeline; a
   * defaulted `final: 0` on an aligned/injected row carries no marker, so
   * consumers can tell a real zero score from missing evidence (#17819).
   */
  scoreCaptured?: boolean;
  final: number;
}

/**
 * Per-result breakdown inside an X-ray snapshot.
 */
export interface RecallXrayResult {
  memoryId: string;
  path: string;
  servedBy: RecallXrayServedBy;
  scoreDecomposition: RecallXrayScoreDecomposition;
  graphPath?: string[];
  /**
   * Issue #681 PR 3/3 — per-edge confidence values aligned with
   * `graphPath`. When present, `graphEdgeConfidences[i]` is the
   * confidence of the edge between `graphPath[i]` and `graphPath[i+1]`,
   * so the array length is one less than `graphPath`. Legacy edges
   * without a recorded confidence render as `1.0`. Operators use this
   * to attribute floor-pruning and PageRank ranking decisions back to
   * specific edges. The renderer drops the line when the array is
   * empty or absent so legacy snapshots round-trip cleanly.
   */
  graphEdgeConfidences?: number[];
  /** Graph activation node ids recorded for path-scoring provenance. */
  pathNodeIds?: string[];
  /** True when a graph path penalty was applied. */
  pathPenaltyApplied?: boolean;
  auditEntryId?: string;
  /** Human-readable list of filters the candidate *passed*. */
  admittedBy: string[];
  /**
   * First filter that *would have* rejected the candidate, or undefined
   * when the candidate was admitted without a rejection trace.  When
   * present, `admittedBy` may still contain filters the candidate passed
   * before the rejecting gate; consumers should render both.
   */
  rejectedBy?: string;
  /**
   * Disclosure depth used to render this result's payload (issue #677
   * PR 3/4).  Mirrors the per-result disclosure already exposed in the
   * recall response so X-ray consumers can attribute token spend to
   * the depth that produced it.
   */
  disclosure?: RecallDisclosure;
  /**
   * Estimated token cost of the rendered payload at the chosen
   * disclosure depth.  Non-negative integer.  Computed by callers via
   * `estimateRecallTokens(text)`; the renderer aggregates these into
   * a per-disclosure summary so operators can see where their budget
   * went.
   */
  estimatedTokens?: number;
  /**
   * Free-form tags from the memory's YAML frontmatter (issue #689 PR 3/3).
   * Populated by the X-ray capture path when the caller passes a `tags`
   * filter so per-result tags are available alongside the filter trace
   * in `snapshot.filters`.  Also populated without a filter when the
   * orchestrator decorates results via `xrayCapture: true` so all X-ray
   * consumers can inspect memory labels without a separate storage read.
   * Absent (not `[]`) when the frontmatter has no tags or the memory
   * could not be read.
   */
  tags?: string[];
  /**
   * Per-result memory provenance and safety context. Populated by recall
   * capture when the memory frontmatter was already loaded by retrieval.
   */
  provenance?: RetrievedMemoryProvenance;
  /**
   * Claim-level provenance span (issue #1575 PR 3). The first source excerpt
   * backing this memory, surfaced so X-ray consumers can see the literal
   * utterance each fact derives from alongside retrieval provenance. Absent
   * when the memory carries no source spans (legacy or `provenance: "none"`).
   */
  sourceSpan?: {
    /** Verbatim quote excerpt (capped at write time by `provenance.maxQuoteChars`). */
    quote: string;
    /** ISO timestamp of the source turn. */
    observedAt: string;
    /** Coarse strength tag from the frontmatter. */
    provenance: "verified" | "unverified" | "none";
  };
  /**
   * Issue #1577 — per-result trust score, band, and components from the
   * unified TrustScore recall stage. Present when `trustScoreEnabled` is on.
   * Quarantined items appear here with `quarantined: true` and a reason so
   * exclusion never looks like "no result" (rule 34).
   */
  trust?: {
    score: number;
    band: "high" | "medium" | "low" | "quarantine";
    components: Record<string, { value: number; weight: number }>;
    multiplier: number;
    quarantined: boolean;
    quarantineReason?: string;
  };
  /**
   * #1952 — recall state-view label for this result (`current`,
   * `historical`, or `transition`). Present only when state views were
   * active for the recall AND the result was annotated at the inject
   * seam; absent otherwise, so legacy snapshots round-trip unchanged.
   */
  stateView?: StateLabel;
  /**
   * Issue #15827 — counterfactual logprob-drop attribution for this
   * result's memory, populated only when the caller opted in via
   * `attribution: "counterfactual-logprob"` on the x-ray surface AND the
   * memory text was readable. `scoreDrop` is the leave-one-out drop in
   * the support score when this chunk is removed from the context;
   * `share` normalizes over positive drops (null when every drop ≤ 0).
   * Absent on legacy snapshots and whenever the diagnostic was not run.
   */
  counterfactualAttribution?: {
    scoreDrop: number;
    share: number | null;
    /** `attribution: "counterfactual-answer"` only; absent when the answer does not hang on this memory alone. */
    verdict?: MemoryVerdict;
  };
}

/**
 * Trace entry for a filter the orchestrator evaluated during recall.
 * Captures the name of the filter, how many candidates it saw, and how
 * many it let through.  Used by X-ray consumers to render the filter
 * ladder above the per-result breakdown.
 */
export interface RecallFilterTrace {
  name: string;
  considered: number;
  admitted: number;
  /** Optional human-readable reason for any rejections. */
  reason?: string;
}

/**
 * Peer-profile injection annotation (issue #679 completion).
 *
 * When `peerProfileRecallEnabled` is true and a peer is registered for
 * the session, the orchestrator injects a `## Peer Profile` section into
 * the recall context. This annotation records which peer was injected and
 * how many profile fields were included so operators can correlate
 * retrieval quality with peer-context enrichment.
 *
 * `null` means no peer profile was injected (peer not registered, feature
 * disabled, or peer has no profile fields).
 */
export interface RecallXrayPeerProfileInjection {
  /** The peer id whose profile was injected. */
  peerId: string;
  /**
   * Number of profile fields included after the `peerProfileRecallMaxFields`
   * cap was applied.  Zero means the profile existed but had no fields.
   */
  fieldsInjected: number;
}

/**
 * The unified X-ray snapshot.  CLI, HTTP, and MCP surfaces all render
 * this same shape through the shared renderer (CLAUDE.md rule 22).
 */
export interface RecallXraySnapshot {
  /** Stable v1 tag so downstream consumers can version-gate their parsers. */
  schemaVersion: "1";
  query: string;
  /** UUID minted per capture; unique across snapshots within a process. */
  snapshotId: string;
  /** Epoch milliseconds the snapshot was captured. */
  capturedAt: number;
  /**
   * Tier-explain block from issue #518, carried verbatim when present.
   * `null` means direct-answer tier did not run (disabled, or another
   * tier served the query).
   */
  tierExplain: RecallTierExplain | null;
  results: RecallXrayResult[];
  appliedResultLimit: number;
  appliedResults: RecallXrayResult[];
  headroomResults: RecallXrayResult[];
  filters: RecallFilterTrace[];
  /**
   * Character budget accounting for the final assembled recall payload.
   * `used` is the rendered-context length; `chars` is the cap.  Both are
   * non-negative integers in `[0, 2**31)`.
   */
  budget: { chars: number; used: number };
  /** Optional session-scope fields carried for downstream filtering. */
  sessionKey?: string;
  namespace?: string;
  traceId?: string;
  /**
   * Peer-profile injection metadata (issue #679 completion).
   * Non-null when `peerProfileRecallEnabled` is true and a peer profile
   * was successfully injected into this recall's context. `null` (or
   * absent) means no peer profile was injected.
   */
  peerProfileInjection?: RecallXrayPeerProfileInjection | null;
  /**
   * Injected-context degradation (#2972). Absent on a healthy recall so
   * the snapshot stays byte-stable. Budget warnings ride here, never
   * in the injected text.
   */
  degradation?: RecallContextDegradation;
  /**
   * Whether the recall fell back to minimal retrieval. Absent (falsy) on
   * a healthy recall so the snapshot stays byte-stable; readers treat a
   * missing flag as no fallback.
   */
  minimumFallback?: boolean;
  /**
   * Issue #15827 — counterfactual attribution run summary. Present only
   * when the caller opted in (`attribution: "counterfactual-logprob"`)
   * and the diagnostic completed; `scored` counts the results whose
   * memory text was readable enough to enter the leave-one-out set.
   * `latencyMs` records diagnostic wall-time so operators can see what
   * the opt-in pass cost. Absent on legacy snapshots.
   */
  counterfactualAttribution?: {
    mode: "leave-one-out";
    /** Scorer identity, e.g. "lexical-logprob-proxy". */
    scorer: string;
    /** What the scorer graded: a supplied answer or the recall query. */
    target: "answer" | "query";
    baseline: number;
    scored: number;
    /** `attribution: "counterfactual-answer"` only: what the model answered and whether the check could run. */
    answerCheck?: Pick<AnswerVerdicts, "answer" | "status" | "modelCalls">;
    latencyMs: number;
  };
}

// ─── Builder ──────────────────────────────────────────────────────────────

export interface BuildXraySnapshotInput {
  query: string;
  tierExplain?: RecallTierExplain | null;
  results?: RecallXrayResult[];
  appliedResultLimit?: number;
  appliedResults?: RecallXrayResult[];
  headroomResults?: RecallXrayResult[];
  filters?: RecallFilterTrace[];
  budget?: { chars?: number; used?: number };
  sessionKey?: string;
  namespace?: string;
  traceId?: string;
  /** Peer-profile injection metadata (issue #679 completion). */
  peerProfileInjection?: RecallXrayPeerProfileInjection | null;
  /** Injected-context degradation (#2972). Omit on a healthy recall. */
  degradation?: RecallContextDegradation;
  minimumFallback?: boolean;
  /** Optional injected timestamp for deterministic tests. */
  now?: () => number;
  /** Optional injected id generator for deterministic tests. */
  snapshotIdGenerator?: () => string;
}

/**
 * Build a `RecallXraySnapshot` from explicit input fields.  Pure
 * function; safe to call from anywhere.  All array/object inputs are
 * shallow-copied so caller mutation after build cannot tear the
 * returned snapshot.
 */
export function buildXraySnapshot(
  input: BuildXraySnapshotInput,
): RecallXraySnapshot {
  const now = input.now ?? Date.now;
  const snapshotIdGenerator = input.snapshotIdGenerator ?? randomUUID;

  const results = Array.isArray(input.results)
    ? input.results.map(cloneResult)
    : [];
  const appliedResults = Array.isArray(input.appliedResults)
    ? input.appliedResults.map(cloneResult)
    : [];
  const headroomResults = Array.isArray(input.headroomResults)
    ? input.headroomResults.map(cloneResult)
    : [];
  const filters = Array.isArray(input.filters)
    ? input.filters.map(cloneFilter)
    : [];

  const budgetChars = nonNegativeInt(input.budget?.chars);
  const budgetUsed = nonNegativeInt(input.budget?.used);

  const tierExplain =
    input.tierExplain && typeof input.tierExplain === "object"
      ? cloneTierExplain(input.tierExplain)
      : null;

  // Peer-profile injection annotation (issue #679 completion).
  // Deep-copy via structuredClone so the caller can't mutate the snapshot
  // after build. Accept null explicitly (no injection) or a valid object.
  let peerProfileInjection: RecallXrayPeerProfileInjection | null | undefined;
  if (input.peerProfileInjection && typeof input.peerProfileInjection === "object") {
    const raw = input.peerProfileInjection;
    const peerId = nonEmptyString(raw.peerId);
    if (peerId !== undefined) {
      peerProfileInjection = {
        peerId,
        fieldsInjected: nonNegativeInt(raw.fieldsInjected),
      };
    }
  } else if (input.peerProfileInjection === null) {
    peerProfileInjection = null;
  }

  const out: RecallXraySnapshot = {
    schemaVersion: "1",
    query: typeof input.query === "string" ? input.query : "",
    snapshotId: snapshotIdGenerator(),
    capturedAt: now(),
    tierExplain,
    results,
    appliedResultLimit: nonNegativeInt(input.appliedResultLimit),
    appliedResults,
    headroomResults,
    filters,
    budget: { chars: budgetChars, used: budgetUsed },
    sessionKey: nonEmptyString(input.sessionKey),
    namespace: nonEmptyString(input.namespace),
    traceId: nonEmptyString(input.traceId),
  };
  if (peerProfileInjection !== undefined) {
    out.peerProfileInjection = peerProfileInjection;
  }
  if (input.minimumFallback === true) out.minimumFallback = true;
  if (input.degradation && typeof input.degradation === "object") {
    out.degradation = { ...input.degradation };
    if (input.degradation.budget) {
      out.degradation.budget = { ...input.degradation.budget };
    }
  }
  return out;
}

/**
 * Mutable builder used by the orchestrator to accumulate X-ray fields
 * as recall progresses.  Call `build()` to get the finalized
 * immutable-ish snapshot.  All inputs are validated at insert time so
 * a malformed entry cannot poison the snapshot later.
 */
export class RecallXrayBuilder {
  private readonly query: string;
  private readonly sessionKey: string | undefined;
  private namespace: string | undefined;
  private traceId: string | undefined;
  private tierExplain: RecallTierExplain | null = null;
  private readonly results: RecallXrayResult[] = [];
  private readonly filters: RecallFilterTrace[] = [];
  private budgetChars = 0;
  private budgetUsed = 0;
  private peerProfileInjection: RecallXrayPeerProfileInjection | null | undefined;

  constructor(opts: {
    query: string;
    sessionKey?: string;
    namespace?: string;
    traceId?: string;
  }) {
    this.query = typeof opts.query === "string" ? opts.query : "";
    this.sessionKey = nonEmptyString(opts.sessionKey);
    this.namespace = nonEmptyString(opts.namespace);
    this.traceId = nonEmptyString(opts.traceId);
  }

  setNamespace(namespace: string | undefined): void {
    this.namespace = nonEmptyString(namespace);
  }

  setTraceId(traceId: string | undefined): void {
    this.traceId = nonEmptyString(traceId);
  }

  setTierExplain(tierExplain: RecallTierExplain | null | undefined): void {
    this.tierExplain =
      tierExplain && typeof tierExplain === "object"
        ? cloneTierExplain(tierExplain)
        : null;
  }

  setBudget(budget: { chars?: number; used?: number }): void {
    this.budgetChars = nonNegativeInt(budget.chars);
    this.budgetUsed = nonNegativeInt(budget.used);
  }

  /**
   * Record peer-profile injection metadata for this recall snapshot
   * (issue #679 completion). Pass `null` to explicitly record that no
   * injection happened (feature enabled but no peer / no profile fields).
   */
  setPeerProfileInjection(
    injection: RecallXrayPeerProfileInjection | null,
  ): void {
    this.peerProfileInjection = injection;
  }

  recordResult(result: RecallXrayResult): void {
    this.results.push(cloneResult(result));
  }

  recordFilter(filter: RecallFilterTrace): void {
    this.filters.push(cloneFilter(filter));
  }

  build(opts: {
    now?: () => number;
    snapshotIdGenerator?: () => string;
  } = {}): RecallXraySnapshot {
    return buildXraySnapshot({
      query: this.query,
      tierExplain: this.tierExplain,
      results: this.results,
      filters: this.filters,
      budget: { chars: this.budgetChars, used: this.budgetUsed },
      sessionKey: this.sessionKey,
      namespace: this.namespace,
      traceId: this.traceId,
      peerProfileInjection: this.peerProfileInjection,
      now: opts.now,
      snapshotIdGenerator: opts.snapshotIdGenerator,
    });
  }
}

// ─── Internals ────────────────────────────────────────────────────────────

function cloneResult(result: RecallXrayResult): RecallXrayResult {
  if (!result || typeof result !== "object") {
    throw new TypeError("RecallXrayResult must be an object");
  }
  if (!isRecallXrayServedBy(result.servedBy)) {
    throw new TypeError(
      `RecallXrayResult.servedBy must be one of ${RECALL_XRAY_SERVED_BY_VALUES.join(
        ", ",
      )}; got ${JSON.stringify(result.servedBy)}`,
    );
  }
  const memoryId = typeof result.memoryId === "string" ? result.memoryId : "";
  const path = typeof result.path === "string" ? result.path : "";
  const admittedBy = Array.isArray(result.admittedBy)
    ? result.admittedBy.filter((x): x is string => typeof x === "string")
    : [];
  const graphPath = Array.isArray(result.graphPath)
    ? result.graphPath.filter((x): x is string => typeof x === "string")
    : undefined;
  // Issue #681 PR 3/3 — per-edge confidences alongside graph path.
  // Each entry is clamped into [0, 1]; the array is rejected wholesale
  // when alignment cannot be verified so downstream surfaces can rely
  // on `graphEdgeConfidences[i]` describing the edge between
  // `graphPath[i]` and `graphPath[i+1]`.
  //
  // Cursor review (#735): the input array length MUST match
  // `graphPath.length - 1` *before* any per-element filtering. The
  // earlier implementation skipped non-finite entries via `continue`
  // and then length-checked the cleaned array — that would silently
  // shift surviving values to earlier positions. Example: input
  // `[0.5, NaN, 0.7]` for a 3-edge path would collapse to
  // `[0.5, 0.7]`, length-check would pass against `expected = 2`, and
  // the renderer would mis-attribute `0.7` to edge B→C when it really
  // came from edge C→D. Reject on either size mismatch or any
  // non-finite entry so misalignment is impossible.
  let graphEdgeConfidences: number[] | undefined;
  if (Array.isArray(result.graphEdgeConfidences) && graphPath && graphPath.length > 1) {
    const expected = graphPath.length - 1;
    const raw = result.graphEdgeConfidences;
    if (raw.length === expected) {
      const cleaned: number[] = [];
      let allFinite = true;
      for (const value of raw) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          allFinite = false;
          break;
        }
        cleaned.push(Math.min(1, Math.max(0, value)));
      }
      if (allFinite) {
        graphEdgeConfidences = cleaned;
      }
    }
  }
  const pathNodeIds = Array.isArray(result.pathNodeIds)
    ? result.pathNodeIds.filter((x): x is string => typeof x === "string")
    : undefined;
  const pathPenaltyApplied =
    typeof result.pathPenaltyApplied === "boolean"
      ? result.pathPenaltyApplied
      : undefined;
  const stateView =
    result.stateView === "current" || result.stateView === "historical" || result.stateView === "transition"
      ? result.stateView
      : undefined;
  const auditEntryId = nonEmptyString(result.auditEntryId);
  const rejectedBy = nonEmptyString(result.rejectedBy);
  const scoreDecomposition = cloneScoreDecomposition(result.scoreDecomposition);
  const out: RecallXrayResult = {
    memoryId,
    path,
    servedBy: result.servedBy,
    scoreDecomposition,
    admittedBy,
  };
  if (graphPath !== undefined) out.graphPath = graphPath;
  if (graphEdgeConfidences !== undefined) {
    out.graphEdgeConfidences = graphEdgeConfidences;
  }
  if (pathNodeIds !== undefined) out.pathNodeIds = pathNodeIds;
  if (pathPenaltyApplied !== undefined) out.pathPenaltyApplied = pathPenaltyApplied;
  if (stateView !== undefined) out.stateView = stateView;
  if (auditEntryId !== undefined) out.auditEntryId = auditEntryId;
  if (rejectedBy !== undefined) out.rejectedBy = rejectedBy;
  // Disclosure + token telemetry (issue #677 PR 3/4).  Only attach when
  // present and well-formed; unknown disclosure values are dropped so a
  // bad caller can't poison downstream renderers.  Uses the shared
  // `isRecallDisclosure` guard so adding a fourth disclosure level
  // requires touching only `types.ts`.
  if (isRecallDisclosure(result.disclosure)) {
    out.disclosure = result.disclosure;
  }
  if (
    typeof result.estimatedTokens === "number" &&
    Number.isFinite(result.estimatedTokens) &&
    result.estimatedTokens >= 0
  ) {
    out.estimatedTokens = Math.floor(result.estimatedTokens);
  }
  // Tags from frontmatter (issue #689 PR 3/3).  Normalize identically to
  // the recall-surface path: trim and drop empty strings so consumers can
  // compare tags directly without a secondary normalization step.
  if (Array.isArray(result.tags)) {
    const cleanedTags = result.tags
      .filter((t): t is string => typeof t === "string")
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    if (cleanedTags.length > 0) {
      out.tags = cleanedTags;
    }
  }
  const provenance = normalizeRetrievedMemoryProvenance(result.provenance);
  if (provenance !== undefined) {
    out.provenance = provenance;
  }
  // Claim-level provenance span (#1575 PR 3). Deep-copy the three scalar
  // fields so the snapshot returned by getLastXraySnapshot is independent
  // of the caller's object (matches the structuredClone contract).
  const ss = result.sourceSpan;
  if (
    ss &&
    typeof ss.quote === "string" &&
    typeof ss.observedAt === "string" &&
    (ss.provenance === "verified" ||
      ss.provenance === "unverified" ||
      ss.provenance === "none")
  ) {
    out.sourceSpan = {
      quote: ss.quote,
      observedAt: ss.observedAt,
      provenance: ss.provenance,
    };
  }
  // Issue #1577 — preserve the trust projection through the clone so
  // getLastXraySnapshot surfaces trust score/band/quarantine reason (review
  // Oqg_o: cloneResult was silently dropping the field). Deep-copy the scalar +
  // record fields so the snapshot is independent of the caller's object,
  // matching the structuredClone contract used for every other field above.
  if (result.trust) {
    const t = result.trust;
    const components: Record<string, { value: number; weight: number }> = {};
    for (const [k, v] of Object.entries(t.components)) {
      components[k] = { value: v.value, weight: v.weight };
    }
    out.trust = {
      score: t.score,
      band: t.band,
      components,
      multiplier: t.multiplier,
      quarantined: t.quarantined,
      ...(t.quarantineReason ? { quarantineReason: t.quarantineReason } : {}),
    };
  }
  // Issue #15827 — counterfactual attribution passes through the clone;
  // only attach when both fields are finite so a malformed caller value
  // cannot poison downstream renderers. `share` is a genuine null (no
  // positive drop anywhere) vs absent (diagnostic not run) distinction.
  const cf = result.counterfactualAttribution;
  if (
    cf &&
    Number.isFinite(cf.scoreDrop) &&
    (cf.share === null || Number.isFinite(cf.share))
  ) {
    out.counterfactualAttribution = {
      scoreDrop: cf.scoreDrop,
      share: cf.share,
    };
    if (cf.verdict) out.counterfactualAttribution.verdict = { ...cf.verdict };
  }
  return out;
}

/**
 * Summarize per-disclosure token spend across an X-ray snapshot's
 * results.  Pure helper — used by the markdown renderer to print a
 * "per-disclosure token spend" line and exposed for tests / surfaces.
 */
export function summarizeDisclosureTokens(
  results: ReadonlyArray<Pick<RecallXrayResult, "disclosure" | "estimatedTokens">>,
): RecallXrayDisclosureSummary {
  const summary: RecallXrayDisclosureSummary = {
    chunk: { count: 0, estimatedTokens: 0 },
    section: { count: 0, estimatedTokens: 0 },
    raw: { count: 0, estimatedTokens: 0 },
    unspecified: { count: 0, estimatedTokens: 0 },
  };
  for (const result of results) {
    const tokens =
      typeof result.estimatedTokens === "number" &&
      Number.isFinite(result.estimatedTokens) &&
      result.estimatedTokens >= 0
        ? Math.floor(result.estimatedTokens)
        : 0;
    const bucket = isRecallDisclosure(result.disclosure)
      ? result.disclosure
      : "unspecified";
    summary[bucket].count += 1;
    summary[bucket].estimatedTokens += tokens;
  }
  return summary;
}

function cloneFilter(filter: RecallFilterTrace): RecallFilterTrace {
  if (!filter || typeof filter !== "object") {
    throw new TypeError("RecallFilterTrace must be an object");
  }
  const out: RecallFilterTrace = {
    name: typeof filter.name === "string" ? filter.name : "",
    considered: nonNegativeInt(filter.considered),
    admitted: nonNegativeInt(filter.admitted),
  };
  const reason = nonEmptyString(filter.reason);
  if (reason !== undefined) out.reason = reason;
  return out;
}

function cloneScoreDecomposition(
  value: RecallXrayScoreDecomposition | undefined,
): RecallXrayScoreDecomposition {
  if (!value || typeof value !== "object") {
    return { final: 0 };
  }
  const out: RecallXrayScoreDecomposition = {
    final: finiteNumber(value.final) ?? 0,
  };
  // `false` is the meaningful state: it marks a defaulted final with no
  // captured score; absent means the marker predates this normalizer.
  if (value.scoreCaptured === true || value.scoreCaptured === false) {
    out.scoreCaptured = value.scoreCaptured;
  }
  const vector = finiteNumber(value.vector);
  if (vector !== undefined) out.vector = vector;
  const bm25 = finiteNumber(value.bm25);
  if (bm25 !== undefined) out.bm25 = bm25;
  const importance = finiteNumber(value.importance);
  if (importance !== undefined) out.importance = importance;
  const mmrPenalty = finiteNumber(value.mmrPenalty);
  if (mmrPenalty !== undefined) out.mmrPenalty = mmrPenalty;
  const tierPrior = finiteNumber(value.tierPrior);
  if (tierPrior !== undefined) out.tierPrior = tierPrior;
  const reinforcementBoost = finiteNumber(value.reinforcementBoost);
  if (reinforcementBoost !== undefined && reinforcementBoost > 0) {
    out.reinforcementBoost = reinforcementBoost;
  }
  return out;
}

function cloneTierExplain(tierExplain: RecallTierExplain): RecallTierExplain {
  // Use structuredClone so future RecallTierExplain additions do not
  // silently share references through hand-enumerated fields.  The
  // payload is JSON-shaped.
  return structuredClone(tierExplain);
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  return Math.floor(value);
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed;
}
