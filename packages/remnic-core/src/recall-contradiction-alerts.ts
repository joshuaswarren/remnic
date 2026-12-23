/**
 * Recall Contradiction Alerts (Breakthrough #2 — Living Truth Recall).
 *
 * Surfaces real unresolved contradictions cleanly during recall — capped at
 * top 3 alerts — without ever deleting either conflicting memory.
 *
 * Two complementary sources:
 *   1. Persisted unresolved contradiction pairs (`contradiction/contradiction-review.ts`)
 *      matching recalled memory IDs or query terms.
 *   2. Live in-batch conflict detection across active recalled candidates
 *      (opposing directives such as "always X" vs "never X" on the same subject).
 */

import { listPairs, type ContradictionPair } from "./contradiction/contradiction-review.js";
import { countRecallTokenOverlap, normalizeRecallTokens } from "./recall-tokenization.js";

export interface RecallContradictionAlert {
  id: string;
  source: "review-queue" | "live-conflict";
  memoryIdA: string;
  memoryIdB: string;
  claimA: string;
  claimB: string;
  reason: string;
  confidence: number;
  createdAt?: string;
}

export interface RecallAlertCandidate {
  id?: string;
  docid?: string;
  path?: string;
  snippet: string;
  status?: string;
  supersededBy?: string;
  supersedes?: string;
}

export const DEFAULT_MAX_CONTRADICTION_ALERTS = 3;

const POSITIVE_POLARITY_RE = /\b(?:always|must|prefer|enable|use)\b/i;
const NEGATIVE_POLARITY_RE = /\b(?:never|do not|don'?t|avoid|disable|stop using|prohibit)\b/i;

const POLARITY_STOPWORDS = new Set([
  "always",
  "never",
  "must",
  "prefer",
  "enable",
  "disable",
  "avoid",
  "stop",
  "using",
  "prohibit",
  "dont",
  "not",
  "use",
]);

function trimPreview(text: string, maxChars = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
}

function extractId(c: RecallAlertCandidate): string {
  if (c.id) return c.id;
  if (c.docid) return c.docid;
  if (c.path) {
    const match = c.path.match(/([^/]+)\.md$/);
    if (match?.[1]) return match[1];
    return c.path;
  }
  return "";
}

function classifyDirectivePolarity(text: string): "positive" | "negative" | "neutral" {
  if (NEGATIVE_POLARITY_RE.test(text)) return "negative";
  if (POSITIVE_POLARITY_RE.test(text)) return "positive";
  return "neutral";
}

function subjectTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const tok of normalizeRecallTokens(text)) {
    if (!POLARITY_STOPWORDS.has(tok)) out.add(tok);
  }
  return out;
}

function isSupersessionLinked(a: RecallAlertCandidate, b: RecallAlertCandidate): boolean {
  const idA = extractId(a);
  const idB = extractId(b);
  if (!idA || !idB) return false;
  return (
    a.supersededBy === idB ||
    b.supersededBy === idA ||
    a.supersedes === idB ||
    b.supersedes === idA
  );
}

/**
 * Detect opposing active behavioral directives in the recalled candidate set
 * (e.g., "Always use pnpm" vs "Never use pnpm") when neither supersedes the other.
 */
export function detectInBatchRecallContradictions(
  candidates: readonly RecallAlertCandidate[],
  maxAlerts = DEFAULT_MAX_CONTRADICTION_ALERTS,
): RecallContradictionAlert[] {
  const active = candidates.filter(
    (c) => (!c.status || c.status === "active") && !c.supersededBy,
  );
  if (active.length < 2 || maxAlerts <= 0) return [];

  const alerts: RecallContradictionAlert[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < active.length && alerts.length < maxAlerts; i++) {
    const a = active[i];
    const polA = classifyDirectivePolarity(a.snippet);
    if (polA === "neutral") continue;
    const toksA = subjectTokens(a.snippet);
    if (toksA.size < 2) continue;

    for (let j = i + 1; j < active.length && alerts.length < maxAlerts; j++) {
      const b = active[j];
      if (isSupersessionLinked(a, b)) continue;
      const polB = classifyDirectivePolarity(b.snippet);
      if (polB === "neutral" || polA === polB) continue;

      const toksB = subjectTokens(b.snippet);
      if (toksB.size < 2) continue;
      let shared = 0;
      for (const t of toksA) {
        if (toksB.has(t)) shared += 1;
      }
      const minSize = Math.min(toksA.size, toksB.size);
      const overlapRatio = minSize > 0 ? shared / minSize : 0;
      if (shared < 2 || overlapRatio < 0.5) continue;

      const idA = extractId(a) || `row-${i}`;
      const idB = extractId(b) || `row-${j}`;
      const pairKey = [idA, idB].sort().join("::");
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      alerts.push({
        id: `live:${pairKey}`,
        source: "live-conflict",
        memoryIdA: idA,
        memoryIdB: idB,
        claimA: trimPreview(a.snippet),
        claimB: trimPreview(b.snippet),
        reason: "Opposing active directives on the same subject",
        confidence: Number(Math.min(0.95, 0.7 + overlapRatio * 0.25).toFixed(2)),
      });
    }
  }

  return alerts;
}

function pairMatchesRecallContext(
  pair: ContradictionPair,
  recalledIds: ReadonlySet<string>,
  queryTokens: Set<string>,
): boolean {
  const [idA, idB] = pair.memoryIds;
  if (recalledIds.has(idA) || recalledIds.has(idB)) {
    return true;
  }
  if (queryTokens.size === 0) return false;
  return countRecallTokenOverlap(queryTokens, pair.rationale) >= 2;
}

/**
 * Collect up to `maxAlerts` (default 3) unresolved contradiction alerts relevant
 * to the current recall results and query. Fail-open on IO errors.
 */
export function collectRecallContradictionAlerts(options: {
  memoryDir?: string;
  recalledResults: readonly RecallAlertCandidate[];
  query: string;
  namespace?: string;
  maxAlerts?: number;
  /** Replaces the review-queue read when the caller has already chosen the pairs. */
  savedPairs?: readonly ContradictionPair[];
}): RecallContradictionAlert[] {
  const maxAlerts = Math.max(0, options.maxAlerts ?? DEFAULT_MAX_CONTRADICTION_ALERTS);
  if (maxAlerts === 0) return [];

  const alerts: RecallContradictionAlert[] = [];
  const seenKeys = new Set<string>();

  const recalledIds = new Set<string>();
  const snippetById = new Map<string, string>();
  for (const r of options.recalledResults) {
    const id = extractId(r);
    if (id) {
      recalledIds.add(id);
      if (r.snippet) snippetById.set(id, r.snippet);
    }
  }
  const queryTokens = new Set(normalizeRecallTokens(options.query));

  if (options.memoryDir) {
    try {
      const pairs = options.savedPairs ?? listPairs(options.memoryDir, {
        filter: "unresolved",
        namespace: options.namespace,
      }).pairs;
      for (const pair of pairs) {
        if (pair.verdict !== "contradicts" && pair.verdict !== "needs-user") continue;
        if (!pairMatchesRecallContext(pair, recalledIds, queryTokens)) continue;
        const [memoryIdA, memoryIdB] = pair.memoryIds;
        const pairKey = [memoryIdA, memoryIdB].sort().join("::");
        if (seenKeys.has(pairKey)) continue;
        seenKeys.add(pairKey);
        alerts.push({
          id: pair.pairId,
          source: "review-queue",
          memoryIdA,
          memoryIdB,
          claimA: trimPreview(snippetById.get(memoryIdA) ?? memoryIdA),
          claimB: trimPreview(snippetById.get(memoryIdB) ?? memoryIdB),
          reason: trimPreview(pair.rationale || "Unresolved contradiction in memory store", 120),
          confidence: Number.isFinite(pair.confidence) ? pair.confidence : 0.85,
          createdAt: pair.detectedAt,
        });
        if (alerts.length >= maxAlerts) break;
      }
    } catch {
      // Fail-open: review queue read errors never fail recall.
    }
  }

  if (alerts.length < maxAlerts) {
    const liveConflicts = detectInBatchRecallContradictions(
      options.recalledResults,
      maxAlerts - alerts.length,
    );
    for (const conflict of liveConflicts) {
      const pairKey = [conflict.memoryIdA, conflict.memoryIdB].sort().join("::");
      if (seenKeys.has(pairKey)) continue;
      seenKeys.add(pairKey);
      alerts.push(conflict);
      if (alerts.length >= maxAlerts) break;
    }
  }

  return alerts
    .sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id))
    .slice(0, maxAlerts);
}

/**
 * Render a compact `## Contradiction Alerts` section for recall context.
 */
export function formatContradictionAlertsSection(
  alerts: readonly RecallContradictionAlert[],
): string | null {
  if (alerts.length === 0) return null;
  const lines = [
    "## Contradiction Alerts",
    "Unresolved conflicting claims detected (both preserved in history; verify before acting):",
  ];
  for (const alert of alerts) {
    lines.push(
      `- [${alert.id}] (${alert.reason}) "${alert.claimA}" vs "${alert.claimB}"`,
    );
  }
  return lines.join("\n");
}

export function maybeBuildContradictionAlertsSection(options: {
  asOfMs?: number;
  enabled: boolean;
  memoryDir?: string;
  recalledResults: readonly RecallAlertCandidate[];
  query: string;
  namespace?: string;
  savedPairs?: readonly ContradictionPair[];
}): string | null {
  if (!options.enabled || (options.asOfMs !== undefined && Number.isFinite(options.asOfMs))) {
    return null;
  }
  return formatContradictionAlertsSection(collectRecallContradictionAlerts(options));
}
