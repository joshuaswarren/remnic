/**
 * Contradiction Review Queue — storage for detected contradiction pairs (issue #520).
 *
 * Stores candidate pairs as JSON files under `memoryDir/.review/contradictions/`.
 * Pair IDs are deterministic (sha256 of sorted memory IDs plus namespace when scoped) so reruns are idempotent.
 *
 * Lifecycle:
 *   - `contradicts` → awaiting user review
 *   - `duplicates` → auto-flagged for dedup (still needs user approval)
 *   - `independent` / `both-valid` → dormant with cooldown
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ContradictionVerdict } from "./contradiction-judge.js";

// ── Types ──────────────────────────────────────────────────────────────────────

/**
 * Resolution verbs. The first five are contradiction-pair verbs; the last
 * three resolve a `kind: "preference-drift"` item (issue #2371). Verb validity
 * is per-kind — `executeResolution` rejects a cross-kind verb — but the stored
 * union is shared so one review queue, one `review_resolve` surface, and one
 * resolution record serve both item kinds.
 */
export type ResolutionVerb =
  | "keep-a"
  | "keep-b"
  | "merge"
  | "both-valid"
  | "needs-more-context"
  | "keep"
  | "supersede"
  | "archive";

/** Review-item kind. Absent on every pair written before issue #2371. */
export type ReviewItemKind = "contradiction" | "preference-drift";

/** Verbs valid for a `kind: "preference-drift"` item. */
export const PREFERENCE_DRIFT_VERBS: readonly ResolutionVerb[] = ["keep", "supersede", "archive"];

/** Verbs valid for a contradiction pair. */
export const CONTRADICTION_VERBS: readonly ResolutionVerb[] = [
  "keep-a",
  "keep-b",
  "merge",
  "both-valid",
  "needs-more-context",
];

const VALID_RESOLUTION_VERBS: readonly ResolutionVerb[] = [
  ...CONTRADICTION_VERBS,
  ...PREFERENCE_DRIFT_VERBS,
];

export interface ContradictionPair {
  /** Deterministic pair ID: sha256(sorted(memoryIdA, memoryIdB) plus namespace when scoped). */
  pairId: string;
  /** Memory IDs (sorted). */
  memoryIds: [string, string];
  /**
   * Item kind (issue #2371). Absent on every pair written before drift
   * detection existed, which reads as `"contradiction"`. A
   * `"preference-drift"` item pairs the aging preference (first id) with the
   * recent evidence that pointed away from it (second id).
   */
  kind?: ReviewItemKind;
  /** Judge verdict. */
  verdict: ContradictionVerdict;
  /** Judge rationale. */
  rationale: string;
  /** Judge confidence in [0, 1]. */
  confidence: number;
  /** ISO timestamp when detected. */
  detectedAt: string;
  /** ISO timestamp when last reviewed by user. */
  lastReviewedAt?: string;
  /** Resolution verb applied by user. */
  resolution?: ResolutionVerb;
  /** ISO timestamp until which a non-terminal deferral remains hidden from review. */
  deferredUntil?: string;
  /** Content hashes captured for each referenced memory when this pair was judged. */
  memoryContentHashes?: Record<string, string>;
  /** Namespace scope. */
  namespace?: string;
}

export interface ContradictionListResult {
  pairs: ContradictionPair[];
  total: number;
  durationMs: number;
}

export type ContradictionFilter = ContradictionVerdict | "all" | "unresolved";
export interface WritePairOptions {
  /** Cooldown used by scan callers to preserve still-dormant reviewed pairs. */
  cooldownDays?: number;
}
const NEEDS_MORE_CONTEXT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const UNSCOPED_MIGRATION_MARKER_PREFIX = ".unscoped-migrated-";
const UNSCOPED_MIGRATION_MARKER_SUFFIX = ".done";

// ── Helpers ────────────────────────────────────────────────────────────────────

export function computePairId(memoryIdA: string, memoryIdB: string, namespace?: string): string {
  const sorted = [memoryIdA, memoryIdB].sort();
  const normalizedNamespace = namespace?.trim();
  const scope = normalizedNamespace ? `ns:${normalizedNamespace}::` : "";
  return createHash("sha256").update(`${scope}${sorted.join("::")}`).digest("hex").slice(0, 24);
}

export function isDefaultReviewNamespace(
  defaultNamespace: string,
  requestedNamespace: string | undefined,
  resolvedNamespace: string,
): boolean {
  const requested = requestedNamespace?.trim();
  return !requested || requested === defaultNamespace || resolvedNamespace === defaultNamespace;
}

const TERMINAL_RESOLUTIONS: Partial<Record<ResolutionVerb, true>> = {
  "keep-a": true,
  "keep-b": true,
  merge: true,
  // Every preference-drift verb is terminal: the user has answered the "is
  // this preference still true?" question, so the item must leave the
  // unresolved queue and never be re-proposed by a later scan (issue #2371).
  keep: true,
  supersede: true,
  archive: true,
};

function isTerminalResolution(resolution: ResolutionVerb | undefined): boolean {
  return resolution !== undefined && TERMINAL_RESOLUTIONS[resolution] === true;
}

function preservesDirectResolution(resolution: ResolutionVerb | undefined): boolean {
  return isTerminalResolution(resolution) || resolution === "both-valid";
}

function isDormantReviewedPair(pair: ContradictionPair): boolean {
  return pair.verdict === "independent" || pair.resolution === "both-valid";
}

function reviewStateRank(pair: ContradictionPair, cooldownDays?: number): number {
  if (isTerminalResolution(pair.resolution)) return 5;
  if (pair.resolution === "both-valid") return 4;
  if (isDeferralActive(pair)) return 3;
  if (isDormantReviewedPair(pair)) {
    if (cooldownDays === undefined) return 2;
    return isCoolingDown(pair, cooldownDays) ? 2 : 0;
  }
  return 1;
}

function parseIsoMillis(value: string | undefined): number | null {
  if (!value) return null;
  const millis = new Date(value).getTime();
  return Number.isFinite(millis) ? millis : null;
}

function isDeferred(pair: Pick<ContradictionPair, "resolution" | "deferredUntil">): boolean {
  return pair.resolution === "needs-more-context" || Boolean(pair.deferredUntil);
}

function deferralUntilMillis(pair: ContradictionPair): number | null {
  const deferredUntil = parseIsoMillis(pair.deferredUntil);
  if (deferredUntil !== null) return deferredUntil;

  if (pair.resolution === "needs-more-context") {
    const lastReviewed = parseIsoMillis(pair.lastReviewedAt);
    return lastReviewed === null ? null : lastReviewed + NEEDS_MORE_CONTEXT_COOLDOWN_MS;
  }

  return null;
}

function isDeferralActive(pair: ContradictionPair): boolean {
  const deferredUntil = deferralUntilMillis(pair);
  return deferredUntil !== null && Date.now() < deferredUntil;
}

function isReviewActionable(pair: ContradictionPair): boolean {
  return !isTerminalResolution(pair.resolution)
    && !isDeferralActive(pair)
    && pair.resolution !== "both-valid"
    && pair.verdict !== "independent";
}

function compareReviewPairs(a: ContradictionPair, b: ContradictionPair): number {
  const aActionable = isReviewActionable(a);
  const bActionable = isReviewActionable(b);
  if (aActionable !== bActionable) return aActionable ? -1 : 1;

  const aDetectedAt = parseIsoMillis(a.detectedAt) ?? Number.POSITIVE_INFINITY;
  const bDetectedAt = parseIsoMillis(b.detectedAt) ?? Number.POSITIVE_INFINITY;
  if (aDetectedAt !== bDetectedAt) return aDetectedAt < bDetectedAt ? -1 : 1;

  const aPairId = typeof a.pairId === "string" ? a.pairId : "";
  const bPairId = typeof b.pairId === "string" ? b.pairId : "";
  const pairIdOrder = aPairId.localeCompare(bPairId);
  if (pairIdOrder !== 0) return pairIdOrder;

  return a.memoryIds.join("\0").localeCompare(b.memoryIds.join("\0"));
}

function reviewStateMillis(pair: ContradictionPair): number {
  return Math.max(
    parseIsoMillis(pair.deferredUntil) ?? Number.NEGATIVE_INFINITY,
    parseIsoMillis(pair.lastReviewedAt) ?? Number.NEGATIVE_INFINITY,
    parseIsoMillis(pair.detectedAt) ?? Number.NEGATIVE_INFINITY,
  );
}

function mergeMigratedPair(existing: ContradictionPair, migrated: ContradictionPair, options: WritePairOptions): ContradictionPair {
  const existingRank = reviewStateRank(existing, options.cooldownDays);
  const migratedRank = reviewStateRank(migrated, options.cooldownDays);
  const selected = migratedRank > existingRank
    ? migrated
    : migratedRank < existingRank
      ? existing
      : reviewStateMillis(migrated) > reviewStateMillis(existing)
        ? migrated
        : existing;

  return {
    ...selected,
    pairId: migrated.pairId,
    namespace: migrated.namespace,
  };
}

function reviewDir(memoryDir: string): string {
  return path.join(memoryDir, ".review", "contradictions");
}

function migrationMarkerPath(memoryDir: string, namespace: string): string {
  const namespaceKey = createHash("sha256").update(namespace).digest("hex").slice(0, 16);
  return path.join(reviewDir(memoryDir), `${UNSCOPED_MIGRATION_MARKER_PREFIX}${namespaceKey}${UNSCOPED_MIGRATION_MARKER_SUFFIX}`);
}

function clearUnscopedMigrationMarkers(memoryDir: string): void {
  const dir = reviewDir(memoryDir);
  if (!fs.existsSync(dir)) return;

  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(UNSCOPED_MIGRATION_MARKER_PREFIX) && entry.endsWith(UNSCOPED_MIGRATION_MARKER_SUFFIX)) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
  } catch {
    // Marker cleanup is best-effort. The next migration/list call can recover.
  }
}

function pairPath(memoryDir: string, pairId: string): string {
  if (pairId.includes("/") || pairId.includes("\\") || pairId.includes("..")) {
    throw new Error(`Invalid pairId: ${pairId}`);
  }
  return path.join(reviewDir(memoryDir), `${pairId}.json`);
}

function isSafeReviewJsonFile(memoryDir: string, filePath: string): boolean {
  const root = path.resolve(reviewDir(memoryDir));
  const resolved = path.resolve(filePath);
  const relative = path.relative(root, resolved);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }

  try {
    return fs.lstatSync(resolved).isFile();
  } catch {
    return false;
  }
}

function ensureDir(memoryDir: string): void {
  const dir = reviewDir(memoryDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function uniqueTempPath(filePath: string): string {
  return `${filePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
}

function writePairFile(filePath: string, pair: ContradictionPair): void {
  const tmpPath = uniqueTempPath(filePath);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(pair, null, 2), "utf-8");
    fs.renameSync(tmpPath, filePath);
    bumpContradictionQueueGeneration(path.dirname(filePath));
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup only; preserve the original write failure.
    }
    throw error;
  }
}

export function computeMemoryContentHash(content: string, category?: string): string {
  const normalized = JSON.stringify({
    content: content.trim(),
    category: (category ?? "").trim(),
  });
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function suppliedMemoryHashesChanged(
  existing: ContradictionPair,
  pair: Omit<ContradictionPair, "pairId"> & { memoryIds: [string, string] },
): boolean {
  if (!existing.memoryContentHashes || !pair.memoryContentHashes) return false;
  return pair.memoryIds.some((memoryId) => {
    const current = pair.memoryContentHashes?.[memoryId];
    return typeof current === "string" && existing.memoryContentHashes?.[memoryId] !== current;
  });
}

// ── Write ──────────────────────────────────────────────────────────────────────

/**
 * Write a contradiction pair to the review queue.
 * Idempotent: if the pair already exists with a higher or equal confidence,
 * the existing entry is preserved.
 */
export function writePair(
  memoryDir: string,
  pair: Omit<ContradictionPair, "pairId"> & { memoryIds: [string, string] },
  options: WritePairOptions = {},
): ContradictionPair {
  ensureDir(memoryDir);
  if (pair.namespace === undefined) {
    clearUnscopedMigrationMarkers(memoryDir);
  }
  return writePairIntoPreparedQueue(memoryDir, pair, options);
}

/** The queue directory exists and its migration markers are already cleared. */
function writePairIntoPreparedQueue(
  memoryDir: string,
  pair: Omit<ContradictionPair, "pairId"> & { memoryIds: [string, string] },
  options: WritePairOptions,
): ContradictionPair {
  const pairId = computePairId(pair.memoryIds[0], pair.memoryIds[1], pair.namespace);
  const existing = readPair(memoryDir, pairId);

  // Preserve terminal user resolutions if already reviewed.
  if (isTerminalResolution(existing?.resolution)) {
    return existing!;
  }
  const contentChanged = Boolean(existing && suppliedMemoryHashesChanged(existing, pair));
  if (existing?.resolution === "both-valid" && options.cooldownDays === undefined && !contentChanged) {
    return existing;
  }

  // Preserve active deferrals, but allow expired deferrals to be refreshed.
  const existingDeferralExpired = Boolean(existing && isDeferred(existing) && !isDeferralActive(existing));
  if (existing && isDeferralActive(existing) && !contentChanged) {
    return existing;
  }

  // Preserve same-verdict or still-cooling entries, but let expired dormant
  // verdicts refresh when the judge now finds an actionable conflict.
  const existingDormantCooldownActive = Boolean(
    existing
    && isDormantReviewedPair(existing)
    && options.cooldownDays !== undefined
    && isCoolingDown(existing, options.cooldownDays),
  );
  const dormantContentChanged = Boolean(
    existing
    && existingDormantCooldownActive
    && contentChanged,
  );
  const existingDormantExpired = Boolean(
    existing
    && isDormantReviewedPair(existing)
    && options.cooldownDays !== undefined
    && !existingDormantCooldownActive,
  );
  if (
    existing
    && !existingDeferralExpired
    && (
      (existingDormantCooldownActive && !dormantContentChanged)
      || (!existingDormantExpired && !contentChanged && existing.confidence >= pair.confidence)
    )
  ) {
    return existing;
  }

  const full: ContradictionPair = {
    ...pair,
    pairId,
    lastReviewedAt: (existingDeferralExpired || existingDormantExpired || contentChanged)
      ? pair.lastReviewedAt
      : (existing?.lastReviewedAt ?? pair.lastReviewedAt),
    resolution: undefined,
    deferredUntil: (existingDeferralExpired || existingDormantExpired || contentChanged)
      ? undefined
      : existing?.deferredUntil,
  };

  const filePath = pairPath(memoryDir, pairId);
  writePairFile(filePath, full);

  return full;
}

/**
 * Write multiple pairs, deduplicating inputs first (rule 49).
 */
export function writePairs(
  memoryDir: string,
  pairs: Array<Omit<ContradictionPair, "pairId"> & { memoryIds: [string, string] }>,
  options: WritePairOptions = {},
): ContradictionPair[] {
  const seen = new Set<string>();
  const results: ContradictionPair[] = [];
  if (pairs.length === 0) return results;

  // Clearing the migration markers lists the whole queue directory. One
  // listing covers the batch; a marker a peer writes while the batch runs is
  // cleared by a second listing at the end, as the per-pair clear did.
  const unscopedCount = pairs.filter((pair) => pair.namespace === undefined).length;
  ensureDir(memoryDir);
  if (unscopedCount > 0) clearUnscopedMigrationMarkers(memoryDir);
  try {
    for (const pair of pairs) {
      const key = computePairId(pair.memoryIds[0], pair.memoryIds[1], pair.namespace);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(writePairIntoPreparedQueue(memoryDir, pair, options));
    }
  } finally {
    if (unscopedCount > 1) clearUnscopedMigrationMarkers(memoryDir);
  }

  return results;
}

// ── Read ───────────────────────────────────────────────────────────────────────

/**
 * Read a single pair by ID. Returns null if not found.
 */
export function readPair(memoryDir: string, pairId: string): ContradictionPair | null {
  const filePath = pairPath(memoryDir, pairId);
  try {
    if (!isSafeReviewJsonFile(memoryDir, filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && Array.isArray(parsed.memoryIds)) {
      return parsed as ContradictionPair;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * List pairs in the review queue, optionally filtered by verdict.
 */
interface InFlightContradictionQueueScan {
  generation: number;
  rawPairs: ContradictionPair[];
  listeners: Set<(pair: ContradictionPair) => void>;
  completionListeners: Set<(pairs: ContradictionPair[]) => void>;
  waiters: number;
  abandoned: boolean;
  settled: boolean;
  failed: boolean;
  result: ContradictionPair[];
}

const ASYNC_YIELD_BATCH_SIZE = 64;
const inFlightContradictionQueueScans = new Map<string, InFlightContradictionQueueScan>();
const contradictionQueueGenerations = new Map<string, number>();

function getContradictionQueueGeneration(queueKey: string): number {
  return contradictionQueueGenerations.get(queueKey) ?? 0;
}

function bumpContradictionQueueGeneration(queueDir: string): void {
  const key = path.resolve(queueDir);
  contradictionQueueGenerations.set(key, getContradictionQueueGeneration(key) + 1);
}

function waitForQueueScanSettlement(
  scan: InFlightContradictionQueueScan,
  signal?: AbortSignal,
): Promise<boolean> {
  if (scan.settled) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      scan.completionListeners.delete(onDone);
    };
    const onDone = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    scan.completionListeners.add(onDone);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function matchesContradictionListFilter(
  pair: ContradictionPair,
  filter: ContradictionFilter,
  namespace?: string,
  includeUnscopedForNamespace = false,
): boolean {
  if (
    namespace &&
    pair.namespace !== namespace &&
    !(includeUnscopedForNamespace && pair.namespace === undefined)
  ) {
    return false;
  }
  if (filter === "unresolved") {
    if (isTerminalResolution(pair.resolution)) return false;
    if (isDeferralActive(pair)) return false;
    if (pair.resolution === "both-valid") return false;
    if (pair.verdict === "independent") return false;
  } else if (filter !== "all" && pair.verdict !== filter) {
    return false;
  }
  return true;
}

function insertBoundedTopPair(top: ContradictionPair[], pair: ContradictionPair, limit: number): void {
  if (limit <= 0) return;
  let pos = top.length;
  while (pos > 0 && compareReviewPairs(pair, top[pos - 1]!) < 0) {
    pos -= 1;
  }
  if (pos >= limit) return;
  top.splice(pos, 0, pair);
  if (top.length > limit) {
    top.pop();
  }
}

async function formatContradictionListResultAsync(
  rawPairs: readonly ContradictionPair[],
  filter: ContradictionFilter,
  namespace: string | undefined,
  includeUnscopedForNamespace: boolean,
  limit: number,
  startTime: number,
  signal?: AbortSignal,
): Promise<ContradictionListResult> {
  const top: ContradictionPair[] = [];
  let total = 0;
  for (let i = 0; i < rawPairs.length; i += 1) {
    if (i > 0 && i % ASYNC_YIELD_BATCH_SIZE === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) {
        return { pairs: top, total, durationMs: Date.now() - startTime };
      }
    }
    const pair = rawPairs[i]!;
    if (matchesContradictionListFilter(pair, filter, namespace, includeUnscopedForNamespace)) {
      total += 1;
      insertBoundedTopPair(top, pair, limit);
    }
  }
  return { pairs: top, total, durationMs: Date.now() - startTime };
}

async function awaitContradictionQueueScan(
  scan: InFlightContradictionQueueScan,
  filter: ContradictionFilter,
  namespace: string | undefined,
  includeUnscopedForNamespace: boolean,
  limit: number,
  startTime: number,
  signal?: AbortSignal,
  onMatch?: (pair: ContradictionPair) => void,
  onFailed?: () => void,
): Promise<ContradictionListResult> {
  if (signal?.aborted) {
    return { pairs: [], total: 0, durationMs: Date.now() - startTime };
  }
  if (scan.failed) onFailed?.();
  const seenPairIds = new Set<string>();
  const emitIfMatch = (pair: ContradictionPair): void => {
    if (!onMatch || signal?.aborted) return;
    if (seenPairIds.has(pair.pairId)) return;
    if (matchesContradictionListFilter(pair, filter, namespace, includeUnscopedForNamespace)) {
      seenPairIds.add(pair.pairId);
      onMatch(pair);
    }
  };

  // Track active waiters synchronously so abandoning the last waiter stops the scan
  // and releases rawPairs immediately instead of continuing an orphan full-queue read.
  scan.waiters += 1;
  let released = false;
  const releaseWaiter = (aborted: boolean) => {
    if (released) return;
    released = true;
    scan.waiters = Math.max(0, scan.waiters - 1);
    if (aborted && scan.waiters === 0 && !scan.settled) {
      scan.abandoned = true;
      scan.rawPairs.length = 0;
    }
  };

  // Register live listener before yielding during prefix replay so pairs discovered
  // while replaying are never missed, deduplicated by pairId.
  const matchListener = onMatch ? (pair: ContradictionPair) => emitIfMatch(pair) : null;
  if (matchListener && !scan.settled) {
    scan.listeners.add(matchListener);
  }

  let finalPairs: ContradictionPair[] | null = null;
  try {
    if (onMatch) {
      const prefixLen = scan.rawPairs.length;
      for (let i = 0; i < prefixLen; i += 1) {
        if (i > 0 && i % ASYNC_YIELD_BATCH_SIZE === 0) {
          await yieldToEventLoop();
        }
        if (signal?.aborted || scan.abandoned) {
          releaseWaiter(true);
          return { pairs: [], total: 0, durationMs: Date.now() - startTime };
        }
        const pair = scan.rawPairs[i];
        if (pair) emitIfMatch(pair);
        // onMatch itself may abort the caller's signal on the final replayed pair.
        if (signal?.aborted || scan.abandoned) {
          releaseWaiter(true);
          return { pairs: [], total: 0, durationMs: Date.now() - startTime };
        }
      }
    }

    if (signal?.aborted || scan.abandoned) {
      releaseWaiter(true);
      return { pairs: [], total: 0, durationMs: Date.now() - startTime };
    }

    if (scan.settled) {
      releaseWaiter(false);
      if (scan.failed && !signal?.aborted) onFailed?.();
      return formatContradictionListResultAsync(
        scan.result,
        filter,
        namespace,
        includeUnscopedForNamespace,
        limit,
        startTime,
        signal,
      );
    }

    finalPairs = await new Promise<ContradictionPair[] | null>((resolve) => {
      const cleanup = (aborted: boolean) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        scan.completionListeners.delete(onDone);
        if (matchListener) scan.listeners.delete(matchListener);
        releaseWaiter(aborted);
      };
      const onDone = (pairs: ContradictionPair[]) => {
        cleanup(false);
        resolve(pairs);
      };
      const onAbort = () => {
        cleanup(true);
        resolve(null);
      };
      if (signal?.aborted || scan.abandoned) {
        cleanup(true);
        resolve(null);
        return;
      }
      if (scan.settled) {
        cleanup(false);
        resolve(scan.result);
        return;
      }
      scan.completionListeners.add(onDone);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    if (matchListener) scan.listeners.delete(matchListener);
    releaseWaiter(Boolean(signal?.aborted || scan.abandoned));
  }

  if (!finalPairs || signal?.aborted) {
    if (onMatch) {
      return { pairs: [], total: 0, durationMs: Date.now() - startTime };
    }
    const pairs: ContradictionPair[] = [];
    for (let i = 0; i < scan.rawPairs.length && pairs.length < limit; i += 1) {
      const pair = scan.rawPairs[i]!;
      if (matchesContradictionListFilter(pair, filter, namespace, includeUnscopedForNamespace)) {
        pairs.push(pair);
      }
    }
    return { pairs, total: pairs.length, durationMs: Date.now() - startTime };
  }

  if (scan.failed && !signal?.aborted) onFailed?.();
  return formatContradictionListResultAsync(
    finalPairs,
    filter,
    namespace,
    includeUnscopedForNamespace,
    limit,
    startTime,
    signal,
  );
}

export async function listPairsAsync(
  memoryDir: string,
  options?: {
    filter?: ContradictionFilter;
    namespace?: string;
    includeUnscopedForNamespace?: boolean;
    limit?: number;
    signal?: AbortSignal;
    onMatch?: (pair: ContradictionPair) => void;
    /** Called when the scan degrades to a partial or empty fail-soft result
     *  so callers never treat it as a settled read. */
    onFailed?: () => void;
  },
): Promise<ContradictionListResult> {
  const startTime = Date.now();
  const dir = reviewDir(memoryDir);
  const queueKey = path.resolve(dir);
  const {
    filter = "all",
    namespace,
    includeUnscopedForNamespace = false,
    limit = 50,
    signal,
    onMatch,
    onFailed,
  } = options ?? {};

  if (signal?.aborted) {
    return { pairs: [], total: 0, durationMs: Date.now() - startTime };
  }

  // Strictly bound outstanding filesystem scans to at most one per review queue directory.
  // If a queue mutation occurred after an in-flight scan started, do not share its stale
  // snapshot; wait (abort-aware) for it to settle and then start a fresh scan.
  while (true) {
    const currentGen = getContradictionQueueGeneration(queueKey);
    const existingScan = inFlightContradictionQueueScans.get(queueKey);
    if (!existingScan) break;
    if (!existingScan.abandoned && existingScan.generation === currentGen) {
      return awaitContradictionQueueScan(
        existingScan,
        filter,
        namespace,
        includeUnscopedForNamespace,
        limit,
        startTime,
        signal,
        onMatch,
        onFailed,
      );
    }
    const settled = await waitForQueueScanSettlement(existingScan, signal);
    if (!settled || signal?.aborted) {
      return { pairs: [], total: 0, durationMs: Date.now() - startTime };
    }
  }

  const startGeneration = getContradictionQueueGeneration(queueKey);
  const rawPairs: ContradictionPair[] = [];
  const listeners = new Set<(pair: ContradictionPair) => void>();
  const completionListeners = new Set<(pairs: ContradictionPair[]) => void>();
  const scan: InFlightContradictionQueueScan = {
    generation: startGeneration,
    rawPairs,
    listeners,
    completionListeners,
    waiters: 0,
    abandoned: false,
    settled: false,
    failed: false,
    result: rawPairs,
  };
  inFlightContradictionQueueScans.set(queueKey, scan);

  const settleScan = (loaded: ContradictionPair[]) => {
    scan.settled = true;
    scan.result = loaded;
    if (inFlightContradictionQueueScans.get(queueKey) === scan) {
      inFlightContradictionQueueScans.delete(queueKey);
    }
    for (const listener of [...scan.completionListeners]) {
      listener(loaded);
    }
    scan.completionListeners.clear();
    scan.listeners.clear();
  };

  const scanPromise = (async (): Promise<ContradictionPair[]> => {
    let realReviewDir: string;
    let dirHandle: fs.Dir | null = null;
    try {
      const realMemoryDir = await fs.promises.realpath(memoryDir);
      const expectedReviewDir = path.resolve(reviewDir(realMemoryDir));
      const dirSt = await fs.promises.lstat(expectedReviewDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];
      realReviewDir = await fs.promises.realpath(expectedReviewDir);
      if (realReviewDir !== expectedReviewDir) return [];
      dirHandle = await fs.promises.opendir(realReviewDir);
    } catch (err) {
      // A missing review dir is a settled empty queue; any other root
      // failure is a degraded read, not an empty one.
      // SAFETY: fs errors expose a Node errno `code` field; non-Error throws
      // lack it and therefore flag the scan as failed.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") scan.failed = true;
      return [];
    }
    const reviewPrefix = realReviewDir.endsWith(path.sep) ? realReviewDir : `${realReviewDir}${path.sep}`;
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

    let seenEntries = 0;
    try {
      for await (const dirent of dirHandle) {
        if (scan.abandoned) break;
        seenEntries += 1;
        if (seenEntries % ASYNC_YIELD_BATCH_SIZE === 0) {
          await yieldToEventLoop();
          if (scan.abandoned) break;
        }
        if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
        const entry = dirent.name;
        if (!entry.endsWith(".json")) continue;
        try {
          const filePath = path.join(realReviewDir, entry);
          if (!filePath.startsWith(reviewPrefix)) continue;
          const fh = await fs.promises.open(filePath, openFlags);
          let raw = "";
          try {
            const openedStat = await fh.stat();
            if (!openedStat.isFile()) continue;
            const realOpened = await fs.promises.realpath(filePath);
            if (!realOpened.startsWith(reviewPrefix)) continue;
            const verifiedStat = await fs.promises.lstat(realOpened);
            if (
              verifiedStat.isSymbolicLink() ||
              !verifiedStat.isFile() ||
              verifiedStat.dev !== openedStat.dev ||
              verifiedStat.ino !== openedStat.ino
            ) {
              continue;
            }
            raw = await fh.readFile({ encoding: "utf-8" });
          } finally {
            await fh.close();
          }
          if (scan.abandoned) break;
          if (!raw) continue;
          const pair: ContradictionPair = JSON.parse(raw);
          if (!pair || !Array.isArray(pair.memoryIds)) continue;
          rawPairs.push(pair);
          for (const listener of [...scan.listeners]) {
            listener(pair);
          }
        } catch {
          continue;
        }
      }
    } catch {
      // Best-effort streaming scan; keep pairs collected so far but mark
      // the read degraded so no caller caches it as a settled result.
      scan.failed = true;
    }
    return rawPairs;
  })();

  void scanPromise.then(
    (loaded) => settleScan(loaded),
    () => {
      scan.failed = true;
      settleScan([...scan.rawPairs]);
    },
  );

  return awaitContradictionQueueScan(
    scan,
    filter,
    namespace,
    includeUnscopedForNamespace,
    limit,
    startTime,
    signal,
    onMatch,
    onFailed,
  );
}

export function listPairs(
  memoryDir: string,
  options?: {
    filter?: ContradictionFilter;
    namespace?: string;
    includeUnscopedForNamespace?: boolean;
    limit?: number;
  },
): ContradictionListResult {
  const startTime = Date.now();
  const dir = reviewDir(memoryDir);
  const { filter = "all", namespace, includeUnscopedForNamespace = false, limit = 50 } = options ?? {};
  const matchingPairs: ContradictionPair[] = [];
  let total = 0;

  if (!fs.existsSync(dir)) {
    return { pairs: [], total: 0, durationMs: Date.now() - startTime };
  }

  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;

    try {
      const filePath = path.join(dir, entry);
      if (!isSafeReviewJsonFile(memoryDir, filePath)) continue;
      const raw = fs.readFileSync(filePath, "utf-8");
      const pair = JSON.parse(raw) as ContradictionPair;

      if (typeof pair !== "object" || pair === null) continue;
      if (!Array.isArray(pair.memoryIds)) continue;

      // Namespace filter
      if (namespace && pair.namespace !== namespace && !(includeUnscopedForNamespace && pair.namespace === undefined)) continue;

      // Verdict filter
      if (filter === "unresolved") {
        if (isTerminalResolution(pair.resolution)) continue;
        if (isDeferralActive(pair)) continue;
        if (pair.resolution === "both-valid") continue;
        if (pair.verdict === "independent") continue;
      } else if (filter !== "all" && pair.verdict !== filter) {
        continue;
      }

      total++;
      matchingPairs.push(pair);
    } catch {
      continue;
    }
  }

  matchingPairs.sort(compareReviewPairs);
  const pairs: ContradictionPair[] = [];
  for (const pair of matchingPairs) {
    if (!(pairs.length < limit)) break;
    pairs.push(pair);
  }

  return { pairs, total, durationMs: Date.now() - startTime };
}

export function migrateUnscopedPairsToNamespace(memoryDir: string, namespace: string, options: WritePairOptions = {}): number {
  const resolvedNamespace = namespace.trim();
  if (!resolvedNamespace) return 0;

  const dir = reviewDir(memoryDir);
  if (!fs.existsSync(dir)) return 0;
  const markerPath = migrationMarkerPath(memoryDir, resolvedNamespace);
  if (fs.existsSync(markerPath)) return 0;

  let migrated = 0;
  let hadMigrationFailure = false;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const filePath = path.join(dir, entry);

    try {
      if (!isSafeReviewJsonFile(memoryDir, filePath)) continue;
      const raw = fs.readFileSync(filePath, "utf-8");
      const pair = JSON.parse(raw) as ContradictionPair;
      if (typeof pair !== "object" || pair === null) continue;
      if (!Array.isArray(pair.memoryIds)) continue;
      if (pair.namespace !== undefined) continue;

      const pairId = computePairId(pair.memoryIds[0], pair.memoryIds[1], resolvedNamespace);
      const migratedPair = { ...pair, namespace: resolvedNamespace, pairId };
      const targetPath = pairPath(memoryDir, pairId);
      try {
        if (targetPath === filePath) {
          writePairFile(filePath, migratedPair);
        } else if (!fs.existsSync(targetPath)) {
          writePairFile(targetPath, migratedPair);
          fs.rmSync(filePath, { force: true });
        } else {
          if (!isSafeReviewJsonFile(memoryDir, targetPath)) {
            hadMigrationFailure = true;
            continue;
          }
          const existing = readPair(memoryDir, pairId);
          writePairFile(targetPath, existing ? mergeMigratedPair(existing, migratedPair, options) : migratedPair);
          fs.rmSync(filePath, { force: true });
        }
        migrated += 1;
      } catch {
        hadMigrationFailure = true;
        continue;
      }
    } catch {
      continue;
    }
  }

  if (!hadMigrationFailure) {
    try {
      fs.writeFileSync(markerPath, `${new Date().toISOString()}\n`, { encoding: "utf-8", flag: "wx" });
    } catch {
      // Another caller may have completed the same one-shot migration first.
    }
  }

  if (migrated > 0) bumpContradictionQueueGeneration(reviewDir(memoryDir));
  return migrated;
}

// ── Scan eligibility ───────────────────────────────────────────────────────────

/**
 * Whether a scan leaves the pair to the user instead of judging it again.
 *
 * It does when the user gave a final answer: `writePair` keeps that entry
 * whatever a later verdict says. It also does when a verdict the judge
 * reached waits for the user (not answered, not deferred, not a dormant
 * "independent") and both memories read as they did when it was judged.
 *
 * A verdict with no confidence is the judge's stand-in for a call that
 * failed or left the pair out. That pair does not wait on the user; it is
 * judged again.
 */
export function isLeftToUser(pair: ContradictionPair, contentChanged: boolean): boolean {
  if (isTerminalResolution(pair.resolution)) return true;
  if (contentChanged || pair.resolution !== undefined || isDeferred(pair)) return false;
  if (pair.verdict === "independent") return false;
  return !(pair.verdict === "needs-user" && pair.confidence === 0);
}

// ── Cooldown ───────────────────────────────────────────────────────────────────

/**
 * Check if a pair is within its cooldown window.
 * Returns true if the pair should be SKIPPED (still cooling down).
 */
export function isCoolingDown(pair: ContradictionPair, cooldownDays: number): boolean {
  if (cooldownDays <= 0) return false; // rule 27: guard against 0

  const deferredUntil = deferralUntilMillis(pair);
  if (deferredUntil !== null) {
    return Date.now() < deferredUntil;
  }

  if (!pair.lastReviewedAt) return false;

  const lastReviewed = parseIsoMillis(pair.lastReviewedAt);
  if (lastReviewed === null) return false;

  const cooldownMs = cooldownDays * 24 * 60 * 60 * 1000;
  return Date.now() < lastReviewed + cooldownMs;
}

/**
 * Mark a pair as reviewed (sets lastReviewedAt and, for terminal verbs, resolution).
 */
export function resolvePair(
  memoryDir: string,
  pairId: string,
  verb: ResolutionVerb,
): ContradictionPair | null {
  if (typeof verb !== "string" || !VALID_RESOLUTION_VERBS.includes(verb)) {
    throw new Error(`Invalid contradiction resolution verb: ${String(verb)}`);
  }

  if (verb === "needs-more-context") {
    return deferPair(memoryDir, pairId);
  }

  const existing = readPair(memoryDir, pairId);
  if (!existing) return null;
  if (preservesDirectResolution(existing.resolution)) return existing;

  const updated: ContradictionPair = {
    ...existing,
    lastReviewedAt: new Date().toISOString(),
    resolution: verb,
    deferredUntil: undefined,
  };

  const filePath = pairPath(memoryDir, pairId);
  writePairFile(filePath, updated);

  return updated;
}

/**
 * Defer a pair without terminally resolving it.
 */
export function deferPair(
  memoryDir: string,
  pairId: string,
  deferredUntil = new Date(Date.now() + NEEDS_MORE_CONTEXT_COOLDOWN_MS).toISOString(),
): ContradictionPair | null {
  const existing = readPair(memoryDir, pairId);
  if (!existing) return null;
  if (preservesDirectResolution(existing.resolution)) return existing;

  const updated: ContradictionPair = {
    ...existing,
    lastReviewedAt: new Date().toISOString(),
    resolution: undefined,
    deferredUntil,
  };

  const filePath = pairPath(memoryDir, pairId);
  writePairFile(filePath, updated);

  return updated;
}

/**
 * Check whether a pair's referenced memories have changed since detection,
 * which should override cooldown.
 */
export function memoryHashesChanged(
  _memoryDir: string,
  pair: ContradictionPair,
  getCurrentHash: (memoryId: string) => string | null,
): boolean {
  if (!pair.memoryContentHashes) return false;

  for (const memoryId of pair.memoryIds) {
    const previousHash = pair.memoryContentHashes[memoryId];
    if (typeof previousHash !== "string") continue;

    const currentHash = getCurrentHash(memoryId);
    if (currentHash !== null && currentHash !== previousHash) return true;
  }

  return false;
}
