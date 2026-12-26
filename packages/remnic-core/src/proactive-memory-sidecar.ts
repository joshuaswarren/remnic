/**
 * Mid-turn proactive memory sidecar and 4-way agent feedback verdict
 * (WB #393: Meta AI arXiv:2607.08716 + Hindsight Thoughts transfer).
 *
 * Addresses behavioral state decay in long-horizon coding/tool-use sessions:
 *   1. Phase 1 bank management maintains B_t = { privateStatus, knowledge, procedural }.
 *      `privateStatus` is the sidecar's internal progress/risk model and is NEVER
 *      emitted into `<context_for_action>` prompt text.
 *   2. Phase 2 selective intervention evaluates namespace-scoped `knowledge` and
 *      `procedural` entries against the recent k=8 trajectory window and emits
 *      either a verbatim-provenance `<context_for_action>` reminder or explicit
 *      `<no_intervention/>` (calibrated for >50% suppression).
 *   3. Closed-loop 4-way agent feedback (`used` | `already_knew` | `all_clear` |
 *      `outdated`) updates live recall/feedback stats, suppresses repeats and
 *      outdated items for the rest of the session, maps to `memory_feedback`
 *      payloads, and emits consolidation rewrite signals on `outdated` verdicts.
 */

export const PROACTIVE_SIDECAR_SCHEMA_VERSION = "1" as const;
export const NO_INTERVENTION_TAG = "<no_intervention/>" as const;
export const DEFAULT_TRAJECTORY_WINDOW = 8;
export const DEFAULT_ACTION_CHECK_CADENCE = 5;
export const DEFAULT_MIN_ACTIONABILITY_SCORE = 0.6;
export const DEFAULT_MAX_INTERVENTION_ITEMS = 3;
export const DEFAULT_SUPPRESSION_TARGET = 0.5;
export const DEFAULT_USED_RATE_TARGET = 0.25;

export const PROACTIVE_THOUGHT_VERDICTS = ["used", "already_knew", "all_clear", "outdated"] as const;
export type ProactiveThoughtVerdict = (typeof PROACTIVE_THOUGHT_VERDICTS)[number];

export type SidecarEntryKind = "knowledge" | "procedural";

export type TrajectoryEventKind =
  | "user_request"
  | "agent_reply"
  | "tool_call"
  | "tool_failure"
  | "file_switch";

export type SuppressionReason =
  | "no_candidates"
  | "below_threshold"
  | "duplicate_repeat"
  | "outdated_suppressed"
  | "dismissed_suppressed"
  | "namespace_mismatch";

export type TriggerReason = "user_request" | "tool_failure" | "file_switch" | "action_cadence" | "none";

export interface PrivateStatusEntry {
  summary: string;
  activeRisks: readonly string[];
  updatedAt: string;
}

export interface SidecarBankEntry {
  id: string;
  kind: SidecarEntryKind;
  namespace: string;
  projectTag?: string;
  docId: string;
  quote: string;
  summary: string;
  confidence: number;
  updatedAt: string;
  tags?: readonly string[];
}

export interface SidecarBankSnapshot {
  namespace: string;
  projectTag?: string;
  privateStatus: PrivateStatusEntry | null;
  knowledge: readonly SidecarBankEntry[];
  procedural: readonly SidecarBankEntry[];
}

export interface TrajectoryEvent {
  kind: TrajectoryEventKind;
  summary: string;
  targetFile?: string;
  toolName?: string;
  errorText?: string;
  timestamp?: string;
}

export interface SidecarTriggerDecision {
  shouldCheck: boolean;
  triggerReason: TriggerReason;
  actionsSinceLastCheck: number;
}

export interface SidecarCheckQuery {
  contextText: string;
  trigger?: TriggerReason;
  activeFiles?: readonly string[];
  errorText?: string;
  /** Optional calibrated relevance overrides keyed by entry id (finite [0, 1]). */
  scoreOverrides?: ReadonlyMap<string, number>;
}

export interface ProactiveInterventionItem {
  thoughtId: string;
  entryId: string;
  kind: SidecarEntryKind;
  docId: string;
  quote: string;
  summary: string;
  score: number;
}

export interface SuppressionCounts {
  no_candidates: number;
  below_threshold: number;
  duplicate_repeat: number;
  outdated_suppressed: number;
  dismissed_suppressed: number;
  namespace_mismatch: number;
}

export interface VerdictCounts {
  used: number;
  already_knew: number;
  all_clear: number;
  outdated: number;
}

export interface ProactiveInterventionResult {
  schemaVersion: typeof PROACTIVE_SIDECAR_SCHEMA_VERSION;
  checkId: string;
  namespace: string;
  intervened: boolean;
  promptBlock: string;
  items: readonly ProactiveInterventionItem[];
  suppressionReason?: SuppressionReason;
  suppressedCount: number;
  suppressionBreakdown: SuppressionCounts;
  /** Eligible, deduplicated entries not sent because the item limit was reached. */
  limitExcludedCount: number;
}

export interface VerdictFeedbackMapping {
  feedbackVote: "up" | "down";
  utilityOutcome: "helpful" | "neutral" | "harmful";
  suppressInSession: boolean;
  needsConsolidationRewrite: boolean;
}

export interface ProactiveVerdictRecord {
  thoughtId: string;
  entryId: string;
  docId: string;
  namespace: string;
  verdict: ProactiveThoughtVerdict;
  feedbackVote: "up" | "down";
  utilityOutcome: "helpful" | "neutral" | "harmful";
  suppressInSession: boolean;
  needsConsolidationRewrite: boolean;
  correctionNote?: string;
  recordedAt: string;
}

export interface MemoryFeedbackPayload {
  memoryId: string;
  vote: "up" | "down";
  note: string;
  namespace: string;
  sessionKey: string;
}

export interface ConsolidationRewriteSignal {
  entryId: string;
  docId: string;
  namespace: string;
  reason: string;
  recordedAt: string;
}

export interface SidecarSuppressionStats {
  checksTotal: number;
  interventionsSent: number;
  suppressedTotal: number;
  suppressionRate: number;
  meetsSuppressionTarget: boolean;
  byReason: SuppressionCounts;
}

export interface ProactiveVerdictStats {
  total: number;
  counts: VerdictCounts;
  usedRate: number;
  noiseRate: number;
  outdatedRate: number;
  meetsUsedRateTarget: boolean;
}

export interface ProactiveMemorySidecarOptions {
  namespace: string;
  sessionKey?: string;
  projectTag?: string;
  trajectoryWindow?: number;
  actionCheckCadence?: number;
  minActionabilityScore?: number;
  maxInterventionItems?: number;
  suppressionTarget?: number;
  usedRateTarget?: number;
  now?: () => Date;
}

export interface RecordVerdictInput {
  thoughtId: string;
  verdict: ProactiveThoughtVerdict;
  correctionNote?: string;
  sessionKey?: string;
}

export interface RecordVerdictOutput {
  record: ProactiveVerdictRecord;
  feedbackPayload: MemoryFeedbackPayload;
  rewriteSignal?: ConsolidationRewriteSignal;
}

const VERDICT_SET: ReadonlySet<string> = new Set(PROACTIVE_THOUGHT_VERDICTS);

const PROCEDURAL_TOOL_FAILURE_BOOST = 0.15;

const SUPPRESSION_REASONS: readonly SuppressionReason[] = [
  "outdated_suppressed",
  "dismissed_suppressed",
  "duplicate_repeat",
  "below_threshold",
  "namespace_mismatch",
  "no_candidates",
];

function emptySuppressionCounts(): SuppressionCounts {
  return {
    no_candidates: 0,
    below_threshold: 0,
    duplicate_repeat: 0,
    outdated_suppressed: 0,
    dismissed_suppressed: 0,
    namespace_mismatch: 0,
  };
}

function emptyVerdictCounts(): VerdictCounts {
  return {
    used: 0,
    already_knew: 0,
    all_clear: 0,
    outdated: 0,
  };
}

function cloneBankEntry(entry: SidecarBankEntry): SidecarBankEntry {
  const copy: SidecarBankEntry = {
    id: entry.id,
    kind: entry.kind,
    namespace: entry.namespace,
    docId: entry.docId,
    quote: entry.quote,
    summary: entry.summary,
    confidence: entry.confidence,
    updatedAt: entry.updatedAt,
  };
  if (entry.projectTag !== undefined) copy.projectTag = entry.projectTag;
  if (entry.tags !== undefined) copy.tags = [...entry.tags];
  return copy;
}

function entryDocKey(entryId: string, docId: string): string {
  return `${entryId}\0${docId}`;
}

function isUnitInterval(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function assertUnitInterval(value: number, label: string): number {
  if (!isUnitInterval(value)) {
    throw new Error(`${label} must be a finite number in [0, 1]`);
  }
  return value;
}

function assertNonEmptyText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return trimmed;
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function tokenize(text: string): string[] {
  const normalized = text.toLowerCase().replace(/[^a-z0-9_/-]+/g, " ").trim();
  if (normalized.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of normalized.split(/\s+/)) {
    if (raw.length < 3 || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function contentSignature(entry: SidecarBankEntry): string {
  // Relevance tokens intentionally discard detail (e.g. short IDs and
  // numeric values). Repeat identity must preserve every distinct fact.
  return JSON.stringify([entry.kind, entry.docId, entry.summary, entry.quote]);
}

/** Runtime guard for the 4-way agent verdict taxonomy. */
export function isProactiveThoughtVerdict(value: string): value is ProactiveThoughtVerdict {
  return VERDICT_SET.has(value);
}

/** Map a 4-way agent verdict onto Remnic feedback vote, utility outcome, and session suppression rules. */
export function mapVerdictToFeedback(verdict: ProactiveThoughtVerdict): VerdictFeedbackMapping {
  switch (verdict) {
    case "used":
      return {
        feedbackVote: "up",
        utilityOutcome: "helpful",
        suppressInSession: false,
        needsConsolidationRewrite: false,
      };
    case "already_knew":
      return {
        feedbackVote: "down",
        utilityOutcome: "neutral",
        suppressInSession: true,
        needsConsolidationRewrite: false,
      };
    case "all_clear":
      return {
        feedbackVote: "down",
        utilityOutcome: "neutral",
        suppressInSession: true,
        needsConsolidationRewrite: false,
      };
    case "outdated":
      return {
        feedbackVote: "down",
        utilityOutcome: "harmful",
        suppressInSession: true,
        needsConsolidationRewrite: true,
      };
  }
}

/** Convert a recorded proactive verdict into a `memory_feedback` payload for Remnic's feedback store. */
export function toMemoryFeedbackPayload(
  record: ProactiveVerdictRecord,
  sessionKey: string
): MemoryFeedbackPayload {
  const detail = record.correctionNote
    ? `proactive_sidecar:${record.verdict} (${record.thoughtId}): ${record.correctionNote}`
    : `proactive_sidecar:${record.verdict} (${record.thoughtId})`;
  return {
    memoryId: record.docId,
    vote: record.feedbackVote,
    note: detail,
    namespace: record.namespace,
    sessionKey,
  };
}

/**
 * Format grounded mid-turn intervention items into `<context_for_action>`, or
 * emit explicit `<no_intervention/>` when nothing clears the silence gate.
 * Private status is structurally excluded from the parameter list and output.
 */
export function formatContextForAction(
  namespace: string,
  checkId: string,
  items: readonly ProactiveInterventionItem[]
): string {
  if (items.length === 0) return NO_INTERVENTION_TAG;
  const lines = [
    `<context_for_action namespace="${escapeXmlAttr(namespace)}" check_id="${escapeXmlAttr(checkId)}">`,
  ];
  for (const item of items) {
    lines.push(
      `- [${item.kind}] (thought: ${escapeXmlText(item.thoughtId)}, doc: ${escapeXmlText(item.docId)}) ` +
        `${escapeXmlText(item.summary)} | evidence: "${escapeXmlText(item.quote)}"`
    );
  }
  lines.push("</context_for_action>");
  return lines.join("\n");
}

function scoreEntryRelevance(
  entry: SidecarBankEntry,
  queryTokens: ReadonlySet<string>,
  trigger: TriggerReason,
  scoreOverride: number | undefined
): number {
  if (scoreOverride !== undefined) {
    return isUnitInterval(scoreOverride) ? scoreOverride : 0;
  }
  if (queryTokens.size === 0) return 0;
  const entryText = [entry.summary, entry.quote, ...(entry.tags ?? [])].join(" ");
  const entryTokens = tokenize(entryText);
  if (entryTokens.length === 0) return 0;
  let overlap = 0;
  for (const token of entryTokens) {
    if (queryTokens.has(token)) overlap += 1;
  }
  if (overlap === 0) return 0;
  const recall = overlap / Math.min(queryTokens.size, entryTokens.length);
  const failureBoost =
    trigger === "tool_failure" && entry.kind === "procedural" ? PROCEDURAL_TOOL_FAILURE_BOOST : 0;
  const raw = 0.65 * recall + 0.35 * entry.confidence + failureBoost;
  return Number(Math.min(1, Math.max(0, raw)).toFixed(4));
}

function dominantSuppressionReason(counts: SuppressionCounts): SuppressionReason {
  let best: SuppressionReason = "no_candidates";
  let bestCount = 0;
  for (const reason of SUPPRESSION_REASONS) {
    if (counts[reason] > bestCount) {
      best = reason;
      bestCount = counts[reason];
    }
  }
  return best;
}

interface EmittedThoughtRef {
  entryId: string;
  docId: string;
  kind: SidecarEntryKind;
  namespace: string;
  projectTag: string | undefined;
  signature: string;
}

/**
 * Stateful per-session proactive memory sidecar implementing the two-phase
 * working bank `B_t = { privateStatus, knowledge, procedural }`, silence-first
 * selective intervention, namespace isolation, and closed-loop 4-way verdicts.
 */
export class ProactiveMemorySidecar {
  readonly namespace: string;
  readonly sessionKey: string;
  readonly projectTag: string | undefined;
  readonly trajectoryWindow: number;
  readonly actionCheckCadence: number;
  readonly minActionabilityScore: number;
  readonly maxInterventionItems: number;
  readonly suppressionTarget: number;
  readonly usedRateTarget: number;

  private readonly now: () => Date;
  private privateStatus: PrivateStatusEntry | null = null;
  private readonly knowledge = new Map<string, SidecarBankEntry>();
  private readonly procedural = new Map<string, SidecarBankEntry>();
  private readonly trajectory: TrajectoryEvent[] = [];
  private actionsSinceLastCheck = 0;
  private lastActiveFile: string | undefined;

  private checkSeq = 0;
  private thoughtSeq = 0;
  private checksTotal = 0;
  private interventionsSent = 0;
  private suppressedChecks = 0;
  private readonly suppressionByReason = emptySuppressionCounts();

  private readonly emittedSignatures = new Set<string>();
  private readonly dismissedEntryDocs = new Set<string>();
  /**
   * Suppression is attached to the evidence *revision* that was judged, not
   * the bare docId: a verified correction re-ingested under the same docId is
   * a different signature and must stay eligible (order-independent, matching
   * the delayed-verdict path).
   */
  private readonly outdatedDocIds = new Map<string, Set<string>>();
  private readonly emittedThoughts = new Map<string, EmittedThoughtRef>();
  private readonly verdictedThoughts = new Set<string>();

  private readonly verdictCounts = emptyVerdictCounts();
  private verdictTotal = 0;
  private readonly pendingRewrites: ConsolidationRewriteSignal[] = [];

  constructor(options: ProactiveMemorySidecarOptions) {
    this.namespace = assertNonEmptyText(options.namespace, "namespace");
    this.sessionKey = options.sessionKey ? assertNonEmptyText(options.sessionKey, "sessionKey") : "default";
    this.projectTag = options.projectTag ? assertNonEmptyText(options.projectTag, "projectTag") : undefined;
    this.trajectoryWindow = assertPositiveInt(
      options.trajectoryWindow ?? DEFAULT_TRAJECTORY_WINDOW,
      "trajectoryWindow"
    );
    this.actionCheckCadence = assertPositiveInt(
      options.actionCheckCadence ?? DEFAULT_ACTION_CHECK_CADENCE,
      "actionCheckCadence"
    );
    this.minActionabilityScore = assertUnitInterval(
      options.minActionabilityScore ?? DEFAULT_MIN_ACTIONABILITY_SCORE,
      "minActionabilityScore"
    );
    this.maxInterventionItems = assertPositiveInt(
      options.maxInterventionItems ?? DEFAULT_MAX_INTERVENTION_ITEMS,
      "maxInterventionItems"
    );
    this.suppressionTarget = assertUnitInterval(
      options.suppressionTarget ?? DEFAULT_SUPPRESSION_TARGET,
      "suppressionTarget"
    );
    this.usedRateTarget = assertUnitInterval(
      options.usedRateTarget ?? DEFAULT_USED_RATE_TARGET,
      "usedRateTarget"
    );
    this.now = options.now ?? (() => new Date());
  }

  /** Phase 1: update private working status (NEVER emitted to `<context_for_action>`). */
  setPrivateStatus(input: { summary: string; activeRisks?: readonly string[]; updatedAt?: string }): void {
    const summary = assertNonEmptyText(input.summary, "privateStatus.summary");
    const activeRisks = (input.activeRisks ?? []).map((risk) => risk.trim()).filter((risk) => risk.length > 0);
    this.privateStatus = {
      summary,
      activeRisks,
      updatedAt: input.updatedAt ?? this.now().toISOString(),
    };
  }

  /** Phase 1: upsert an ID-addressed `knowledge` or `procedural` bank entry with verbatim provenance. */
  upsertEntry(entry: SidecarBankEntry): void {
    const id = assertNonEmptyText(entry.id, "entry.id");
    const namespace = assertNonEmptyText(entry.namespace, "entry.namespace");
    const docId = assertNonEmptyText(entry.docId, "entry.docId");
    assertNonEmptyText(entry.quote, "entry.quote");
    const summary = assertNonEmptyText(entry.summary, "entry.summary");
    const confidence = assertUnitInterval(entry.confidence, "entry.confidence");
    const stored: SidecarBankEntry = {
      id,
      kind: entry.kind,
      namespace,
      docId,
      quote: entry.quote,
      summary,
      confidence,
      updatedAt: entry.updatedAt || this.now().toISOString(),
    };
    if (entry.projectTag !== undefined && entry.projectTag.trim().length > 0) {
      stored.projectTag = entry.projectTag.trim();
    }
    if (entry.tags !== undefined && entry.tags.length > 0) {
      stored.tags = entry.tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0);
    }
    const target = entry.kind === "knowledge" ? this.knowledge : this.procedural;
    target.set(id, stored);
  }

  /** Phase 1: delete an ID-addressed entry from `knowledge` or `procedural`. */
  deleteEntry(kind: SidecarEntryKind, id: string): boolean {
    const target = kind === "knowledge" ? this.knowledge : this.procedural;
    return target.delete(id);
  }

  /** Snapshot of `B_t = { privateStatus, knowledge, procedural }` for inspection/audit. */
  getBankSnapshot(): SidecarBankSnapshot {
    const snapshot: SidecarBankSnapshot = {
      namespace: this.namespace,
      privateStatus: this.privateStatus
        ? {
            summary: this.privateStatus.summary,
            activeRisks: [...this.privateStatus.activeRisks],
            updatedAt: this.privateStatus.updatedAt,
          }
        : null,
      knowledge: [...this.knowledge.values()].map(cloneBankEntry),
      procedural: [...this.procedural.values()].map(cloneBankEntry),
    };
    if (this.projectTag !== undefined) snapshot.projectTag = this.projectTag;
    return snapshot;
  }

  /** Record a trajectory event into the rolling `k`-event window and decide whether to trigger a check. */
  observeEvent(event: TrajectoryEvent): SidecarTriggerDecision {
    const stored: TrajectoryEvent = {
      kind: event.kind,
      summary: event.summary,
      timestamp: event.timestamp ?? this.now().toISOString(),
    };
    if (event.targetFile !== undefined) stored.targetFile = event.targetFile;
    if (event.toolName !== undefined) stored.toolName = event.toolName;
    if (event.errorText !== undefined) stored.errorText = event.errorText;

    this.trajectory.push(stored);
    while (this.trajectory.length > this.trajectoryWindow) {
      this.trajectory.shift();
    }

    let triggerReason: TriggerReason = "none";
    if (event.kind === "user_request") {
      triggerReason = "user_request";
    } else if (event.kind === "tool_failure") {
      triggerReason = "tool_failure";
    } else if (
      event.kind === "file_switch" ||
      (event.targetFile !== undefined &&
        event.targetFile.length > 0 &&
        this.lastActiveFile !== undefined &&
        event.targetFile !== this.lastActiveFile)
    ) {
      triggerReason = "file_switch";
    }

    if (event.targetFile !== undefined && event.targetFile.length > 0) {
      this.lastActiveFile = event.targetFile;
    }

    if (triggerReason !== "none") {
      this.actionsSinceLastCheck = 0;
      return {
        shouldCheck: true,
        triggerReason,
        actionsSinceLastCheck: 0,
      };
    }

    this.actionsSinceLastCheck += 1;
    if (this.actionsSinceLastCheck >= this.actionCheckCadence) {
      this.actionsSinceLastCheck = 0;
      return {
        shouldCheck: true,
        triggerReason: "action_cadence",
        actionsSinceLastCheck: 0,
      };
    }

    return {
      shouldCheck: false,
      triggerReason: "none",
      actionsSinceLastCheck: this.actionsSinceLastCheck,
    };
  }

  getRecentTrajectory(): readonly TrajectoryEvent[] {
    return this.trajectory.map((event) => ({ ...event }));
  }

  /**
   * Phase 2: evaluate `knowledge` and `procedural` bank entries against the
   * current mid-turn query, applying namespace isolation, repeat/outdated/
   * dismissed suppression, and the actionability threshold. `privateStatus`
   * is never read or emitted here.
   */
  evaluateIntervention(query: SidecarCheckQuery): ProactiveInterventionResult {
    this.checkSeq += 1;
    this.checksTotal += 1;
    const checkId = `chk-${this.checkSeq}`;
    const trigger: TriggerReason = query.trigger ?? "none";

    const queryParts = [query.contextText];
    if (query.errorText) queryParts.push(query.errorText);
    if (query.activeFiles && query.activeFiles.length > 0) {
      queryParts.push(query.activeFiles.join(" "));
    }
    for (const event of this.trajectory) {
      queryParts.push(event.summary);
      if (event.targetFile) queryParts.push(event.targetFile);
      if (event.errorText) queryParts.push(event.errorText);
    }
    const queryTokens = new Set(tokenize(queryParts.join(" ")));

    const breakdown = emptySuppressionCounts();
    const candidates: Array<{ entry: SidecarBankEntry; score: number; signature: string }> = [];
    const allEntries = [...this.knowledge.values(), ...this.procedural.values()];

    if (allEntries.length === 0) {
      breakdown.no_candidates += 1;
    } else {
      for (const entry of allEntries) {
        if (entry.namespace !== this.namespace) {
          breakdown.namespace_mismatch += 1;
          continue;
        }
        if (
          this.projectTag !== undefined &&
          entry.projectTag !== undefined &&
          entry.projectTag !== this.projectTag
        ) {
          breakdown.namespace_mismatch += 1;
          continue;
        }
        const signature = contentSignature(entry);
        if (this.outdatedDocIds.get(entry.docId)?.has(signature)) {
          breakdown.outdated_suppressed += 1;
          continue;
        }
        if (this.dismissedEntryDocs.has(entryDocKey(entry.id, entry.docId))) {
          breakdown.dismissed_suppressed += 1;
          continue;
        }
        if (this.emittedSignatures.has(signature)) {
          breakdown.duplicate_repeat += 1;
          continue;
        }
        const override = query.scoreOverrides?.get(entry.id);
        const score = scoreEntryRelevance(entry, queryTokens, trigger, override);
        if (score < this.minActionabilityScore) {
          breakdown.below_threshold += 1;
          continue;
        }
        candidates.push({ entry, score, signature });
      }
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (trigger === "tool_failure" && a.entry.kind !== b.entry.kind) {
        return a.entry.kind === "procedural" ? -1 : 1;
      }
      return a.entry.id.localeCompare(b.entry.id);
    });

    const deduped: Array<{ entry: SidecarBankEntry; score: number; signature: string }> = [];
    const seenBatchSignatures = new Set<string>();
    for (const candidate of candidates) {
      if (seenBatchSignatures.has(candidate.signature)) {
        breakdown.duplicate_repeat += 1;
        continue;
      }
      seenBatchSignatures.add(candidate.signature);
      deduped.push(candidate);
    }

    const selected = deduped.slice(0, this.maxInterventionItems);
    const limitExcludedCount = deduped.length - selected.length;
    const suppressedCount =
      breakdown.no_candidates +
      breakdown.below_threshold +
      breakdown.duplicate_repeat +
      breakdown.outdated_suppressed +
      breakdown.dismissed_suppressed +
      breakdown.namespace_mismatch;

    if (selected.length === 0) {
      this.suppressedChecks += 1;
      const reason = dominantSuppressionReason(breakdown);
      this.suppressionByReason[reason] += 1;
      return {
        schemaVersion: PROACTIVE_SIDECAR_SCHEMA_VERSION,
        checkId,
        namespace: this.namespace,
        intervened: false,
        promptBlock: NO_INTERVENTION_TAG,
        items: [],
        suppressionReason: reason,
        suppressedCount,
        suppressionBreakdown: breakdown,
        limitExcludedCount,
      };
    }

    const items: ProactiveInterventionItem[] = [];
    for (const chosen of selected) {
      this.thoughtSeq += 1;
      const thoughtId = `thought-${this.thoughtSeq}`;
      this.emittedSignatures.add(chosen.signature);
      this.emittedThoughts.set(thoughtId, {
        entryId: chosen.entry.id,
        docId: chosen.entry.docId,
        kind: chosen.entry.kind,
        namespace: chosen.entry.namespace,
        projectTag: chosen.entry.projectTag,
        signature: chosen.signature,
      });
      items.push({
        thoughtId,
        entryId: chosen.entry.id,
        kind: chosen.entry.kind,
        docId: chosen.entry.docId,
        quote: chosen.entry.quote,
        summary: chosen.entry.summary,
        score: chosen.score,
      });
    }

    this.interventionsSent += 1;
    const promptBlock = formatContextForAction(this.namespace, checkId, items);
    return {
      schemaVersion: PROACTIVE_SIDECAR_SCHEMA_VERSION,
      checkId,
      namespace: this.namespace,
      intervened: true,
      promptBlock,
      items,
      suppressedCount,
      suppressionBreakdown: breakdown,
      limitExcludedCount,
    };
  }

  /**
   * Step 5 closed-loop feedback: classify an emitted thought into one of the
   * 4 verdicts (`used`, `already_knew`, `all_clear`, `outdated`), update
   * session suppression + verdict stats, produce a `memory_feedback` payload,
   * and emit a consolidation rewrite signal when marked `outdated`.
   */
  recordVerdict(input: RecordVerdictInput): RecordVerdictOutput {
    if (!isProactiveThoughtVerdict(input.verdict)) {
      throw new Error(
        `verdict must be one of ${PROACTIVE_THOUGHT_VERDICTS.join(", ")}; got ${JSON.stringify(input.verdict)}`
      );
    }
    const ref = this.emittedThoughts.get(input.thoughtId);
    if (!ref) {
      throw new Error(`unknown proactive thoughtId: ${input.thoughtId}`);
    }
    if (this.verdictedThoughts.has(input.thoughtId)) {
      throw new Error(`proactive thoughtId already has a verdict: ${input.thoughtId}`);
    }

    const mapping = mapVerdictToFeedback(input.verdict);
    const recordedAt = this.now().toISOString();
    const record: ProactiveVerdictRecord = {
      thoughtId: input.thoughtId,
      entryId: ref.entryId,
      docId: ref.docId,
      namespace: ref.namespace,
      verdict: input.verdict,
      feedbackVote: mapping.feedbackVote,
      utilityOutcome: mapping.utilityOutcome,
      suppressInSession: mapping.suppressInSession,
      needsConsolidationRewrite: mapping.needsConsolidationRewrite,
      recordedAt,
    };
    const trimmedNote = input.correctionNote?.trim();
    if (trimmedNote && trimmedNote.length > 0) {
      record.correctionNote = trimmedNote;
    }
    this.verdictedThoughts.add(input.thoughtId);

    if (input.verdict === "already_knew" || input.verdict === "all_clear") {
      this.dismissedEntryDocs.add(entryDocKey(ref.entryId, ref.docId));
    }

    let rewriteSignal: ConsolidationRewriteSignal | undefined;
    if (input.verdict === "outdated") {
      const bucket = ref.kind === "knowledge" ? this.knowledge : this.procedural;
      const current = bucket.get(ref.entryId);
      // The verdict judges the exact evidence revision that was emitted. An
      // in-place update keeping entryId/docId is a different revision: a
      // delayed verdict must neither delete it nor suppress its docId.
      if (
        current &&
        current.docId === ref.docId &&
        current.namespace === ref.namespace &&
        current.projectTag === ref.projectTag &&
        contentSignature(current) === ref.signature
      ) {
        bucket.delete(ref.entryId);
        const suppressed = this.outdatedDocIds.get(ref.docId);
        if (suppressed) {
          suppressed.add(ref.signature);
        } else {
          this.outdatedDocIds.set(ref.docId, new Set([ref.signature]));
        }
      }
      rewriteSignal = {
        entryId: ref.entryId,
        docId: ref.docId,
        namespace: ref.namespace,
        reason: trimmedNote && trimmedNote.length > 0 ? trimmedNote : "marked outdated by agent verdict",
        recordedAt,
      };
      this.pendingRewrites.push(rewriteSignal);
    }

    this.verdictTotal += 1;
    this.verdictCounts[input.verdict] += 1;

    const feedbackPayload = toMemoryFeedbackPayload(record, input.sessionKey ?? this.sessionKey);
    const output: RecordVerdictOutput = { record, feedbackPayload };
    if (rewriteSignal !== undefined) output.rewriteSignal = { ...rewriteSignal };
    return output;
  }

  /** Live silence/suppression funnel stats (target: suppressionRate > 0.5). */
  getSuppressionStats(): SidecarSuppressionStats {
    const suppressionRate = this.checksTotal > 0 ? this.suppressedChecks / this.checksTotal : 0;
    return {
      checksTotal: this.checksTotal,
      interventionsSent: this.interventionsSent,
      suppressedTotal: this.suppressedChecks,
      suppressionRate,
      meetsSuppressionTarget: this.checksTotal > 0 && suppressionRate > this.suppressionTarget,
      byReason: { ...this.suppressionByReason },
    };
  }

  /** Live 4-way agent feedback verdict telemetry (target: usedRate >= 0.25). */
  getVerdictStats(): ProactiveVerdictStats {
    const usedRate = this.verdictTotal > 0 ? this.verdictCounts.used / this.verdictTotal : 0;
    const noiseRate =
      this.verdictTotal > 0
        ? (this.verdictCounts.already_knew + this.verdictCounts.all_clear) / this.verdictTotal
        : 0;
    const outdatedRate = this.verdictTotal > 0 ? this.verdictCounts.outdated / this.verdictTotal : 0;
    return {
      total: this.verdictTotal,
      counts: { ...this.verdictCounts },
      usedRate,
      noiseRate,
      outdatedRate,
      meetsUsedRateTarget: this.verdictTotal > 0 && usedRate >= this.usedRateTarget,
    };
  }

  /** Consolidation rewrite signals queued by `outdated` verdicts in this session. */
  getPendingRewriteSignals(): readonly ConsolidationRewriteSignal[] {
    return this.pendingRewrites.map((signal) => ({ ...signal }));
  }
}
