import type { BufferTurn, ExtractionFailureClass, ExtractionResult, MetaState, PluginConfig } from "../types.js";
import type { StorageManager } from "../index.js";
import { resolveMemoryLifecycleCapabilities, resolveRecallEnhancementCapabilities } from "../capabilities.js";
import { log } from "../logger.js";
import type { ExtractionRunResult } from "./extraction-run.js";
import type { ExtractionEngine } from "../extraction.js";
import { memoizeExistingEntities, type ExistingEntitiesSource } from "../extraction-entities-source.js";
import { sourceValidAtMs } from "./orchestrator-helpers.js";

/**
 * Count of durable outputs an extraction result asks persistence to write
 * (#3227). Besides the four core arrays, it includes complete relationships
 * while `entityRelationships` is on and a nonblank identity reflection while
 * `identity` is on. It counts requested output, not items that passed the
 * writer's policy gates. Episode titles and provenance metadata never count.
 */
export function countRequestedDurableOutputs(result: ExtractionResult, config: PluginConfig): number {
  const capabilities = resolveRecallEnhancementCapabilities(config);
  const relationships =
    capabilities.entityRelationships && Array.isArray(result.relationships)
      ? result.relationships.filter((rel) => Boolean(rel?.source && rel.target && rel.label)).length
      : 0;
  const reflection = capabilities.identity && (result.identityReflection ?? "").trim().length > 0 ? 1 : 0;
  return (
    result.facts.length + result.entities.length + result.questions.length + result.profileUpdates.length +
    relationships + reflection
  );
}

export function combineExtractionAbortSignals(
  primary: AbortSignal | undefined,
  deadlineController: AbortController | undefined,
): AbortSignal | undefined {
  if (!deadlineController) return primary;
  return primary ? AbortSignal.any([primary, deadlineController.signal]) : deadlineController.signal;
}


/** Result of a run whose extraction found nothing durable; `retained` marks a recorded failure that left the window in the buffer. */
export function emptyExtractionResult(retained: boolean, failureClass?: ExtractionFailureClass): ExtractionRunResult {
  const result: ExtractionRunResult = { status: "skipped", reason: "empty_extraction_result", persistedCount: 0, durableOutputCount: 0 };
  if (retained) Object.assign(result, { retainedBuffer: true, failureClass: failureClass ?? "provider_retryable" }); // same default as the retry bookkeeping
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function deriveTopicsFromExtraction(result: ExtractionResult): string[] {
  if (!isRecord(result)) return [];
  const topics = new Set<string>();
  const facts = Array.isArray(result.facts) ? result.facts : [];
  for (const rawFact of facts) {
    if (!isRecord(rawFact)) continue;
    const tags = Array.isArray(rawFact.tags) ? rawFact.tags : [];
    for (const tag of tags) {
      if (typeof tag === "string" && tag.length >= 2) topics.add(tag.toLowerCase());
    }
    if (typeof rawFact.entityRef === "string" && rawFact.entityRef.length >= 2) {
      topics.add(rawFact.entityRef.toLowerCase());
    }
    if (typeof rawFact.category === "string" && rawFact.category.length > 0) {
      topics.add(rawFact.category);
    }
  }
  const entities = Array.isArray(result.entities) ? result.entities : [];
  for (const rawEntity of entities) {
    if (!isRecord(rawEntity)) continue;
    if (typeof rawEntity.name === "string" && rawEntity.name.length >= 2) {
      topics.add(rawEntity.name.toLowerCase());
    }
  }
  return [...topics].slice(0, 16);
}

/** Bounded cap on persisted per-fingerprint retry-state entries (per namespace meta). */
export const EXTRACTION_RETRY_STATE_MAX_ENTRIES = 500;

export interface ExtractionRetryStateEntry {
  attempts: number;
  nextEligibleAtMs: number;
  firstFailedAtMs: number;
  lastFailureClass: ExtractionFailureClass;
  /** Only `provider_permanent` failures count here — transient/setup failures
   *  must not consume the terminal-refusal allowance (issue #3757). */
  permanentAttempts?: number;
}

export interface ExtractionResilienceStatus {
  breaker: {
    state: "closed" | "open" | "half_open";
    openUntilMs: number;
    consecutiveFailures: number;
    lastReason: string;
  };
  backoffFingerprintCount: number;
}

/**
 * Pure backoff scheduler. Returns the absolute ms timestamp at which a
 * fingerprint that has failed `attempts` times becomes eligible again:
 * exponential via the configured schedule, clamped to `maxBackoffMs`, with
 * ±`jitterRatio` multiplicative jitter. `rng` is injectable for deterministic
 * tests. Never returns a timestamp before `now`.
 */
export function computeExtractionRetryNextEligibleMs(
  attempts: number,
  scheduleMs: readonly number[],
  maxBackoffMs: number,
  jitterRatio: number,
  now: number,
  rng: () => number = Math.random,
): number {
  if (!Number.isFinite(attempts) || !Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError("attempts must be a finite integer >= 1");
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < 0) {
    throw new RangeError("maxBackoffMs must be a finite number >= 0");
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RangeError("jitterRatio must be a finite number in [0, 1]");
  }
  const safeNow = Number.isFinite(now) ? now : 0;
  const cap = maxBackoffMs;
  if (!Array.isArray(scheduleMs) || scheduleMs.length === 0) {
    return safeNow + cap;
  }
  const idx = Math.min(attempts - 1, scheduleMs.length - 1);
  const step = scheduleMs[idx];
  const base = Math.min(typeof step === "number" && Number.isFinite(step) && step > 0 ? step : cap, cap);
  const randomValue = rng();
  if (!Number.isFinite(randomValue) || randomValue < 0 || randomValue > 1) {
    throw new RangeError("rng() must return a finite number in [0, 1]");
  }
  const jitter = 1 + (randomValue * 2 - 1) * jitterRatio;
  return safeNow + Math.max(0, Math.round(base * jitter));
}

/**
 * Whether a recorded failure long-parks the fingerprint: `output_truncated`
 * can never succeed at the same output ceiling, `parse_empty` past its attempt
 * cap has shown this window unparseable, and `provider_permanent` past its cap
 * normally dead-letters — the park is the fallback when the dead-letter's
 * recovery copy could not be written. The retained window still drains under a
 * raised ceiling (#3521).
 */
export function extractionFailureLongParks(
  cls: ExtractionFailureClass,
  attempts: number,
  parseEmptyMaxAttempts: number,
  providerPermanentMaxAttempts: number = parseEmptyMaxAttempts,
): boolean {
  return (
    cls === "output_truncated" ||
    cls === "local_llm_parse_rejected" ||
    (cls === "parse_empty" && attempts > parseEmptyMaxAttempts) ||
    (cls === "provider_permanent" && attempts >= providerPermanentMaxAttempts)
  );
}

/**
 * Whether a recorded failure dead-letters the fingerprint: the class can never
 * succeed at the same prompt and output ceiling, and it has already used up
 * its attempt budget. A dead-lettered fingerprint is never attempted again —
 * not even by a forced flush — so a provider-side parse rejection cannot spin
 * forever (the buffer drain force-flushes every session on every pass).
 *
 * The attempt budget is inclusive: after `maxAttempts` recorded failures the
 * fingerprint is dead, so it is attempted at most `maxAttempts` times.
 */
export function extractionFailureDeadLetters(
  cls: ExtractionFailureClass,
  attempts: number,
  maxAttempts: number,
): boolean {
  if (cls !== "local_llm_parse_rejected") return false;
  if (!Number.isFinite(maxAttempts) || maxAttempts <= 0) return false;
  return attempts >= maxAttempts;
}

/**
 * Run a passive-correction capture under the run deadline, failing open on any
 * non-deadline error. The suppression branch and the dead-letter branch share
 * this wrapper so neither can crash the run on capture failures.
 */
export async function runPassiveCaptureForWindow(args: {
  capture: () => Promise<void>;
  runDeadlineAware: <T>(operation: () => Promise<T>, phase: string, clearTimerOnError?: boolean) => Promise<T>;
  isDeadlineError: (error: Error) => boolean;
}): Promise<void> {
  try {
    await args.runDeadlineAware(args.capture, "during_passive_capture");
  } catch (err) {
    if (err instanceof Error && args.isDeadlineError(err)) throw err;
    log.warn(`passive correction capture failed (non-fatal)`, err);
  }
}

/**
 * Rebuild `meta.extractionRetryState` from the in-memory namespace mirror,
 * bounded to the newest entries, and prune the mirror to match.
 */
export function persistRetryStateToMeta(
  retryState: Map<string, Map<string, ExtractionRetryStateEntry>>,
  namespace: string,
  meta: MetaState,
  parseEmptyMaxAttempts: number,
  protectedFingerprint?: string,
): void {
  const nsMap = retryState.get(namespace);
  const entries = nsMap
    ? Array.from(nsMap.entries()).map(([fingerprint, st]) => ({
        fingerprint,
        attempts: st.attempts,
        nextEligibleAt: new Date(st.nextEligibleAtMs).toISOString(),
        firstFailedAt: new Date(st.firstFailedAtMs).toISOString(),
        lastFailureClass: st.lastFailureClass,
        permanentAttempts: st.permanentAttempts,
      }))
    : [];
  // The fingerprint recorded in this call is pinned through capping: capping
  // keeps the newest entries by first-failure time, so an entry whose time
  // predates the others would be the first eviction candidate, and losing it
  // restarts the bounded retry for that fingerprint. It never outranks a dead
  // letter, so a namespace already full of dead letters keeps them all.
  const keepWhenFull = (entry: { fingerprint: string; lastFailureClass: ExtractionFailureClass; attempts: number }): boolean =>
    entry.lastFailureClass === "local_llm_parse_rejected" && entry.attempts >= parseEmptyMaxAttempts;
  const protectWhenFull = (entry: { fingerprint: string }): boolean =>
    protectedFingerprint !== undefined && entry.fingerprint === protectedFingerprint;
  const capped = capExtractionRetryStateEntries(
    entries.map((e) => ({ ...e, fingerprint: e.fingerprint })),
    EXTRACTION_RETRY_STATE_MAX_ENTRIES,
    keepWhenFull,
    protectWhenFull,
  );
  // Preserve terminal entries another coordinator wrote while this run was in
  // flight: dropping them would restart their bounded retries from zero in a
  // fresh coordinator. For the same fingerprint the STRONGER state wins - a
  // mirror holding two attempts must not overwrite a fresh three-attempt dead
  // letter. Unrelated fresh entries still yield to this mirror.
  const merged: MetaState["extractionRetryState"] = [...capped];
  const byFingerprint = new Map(merged.map((e) => [e.fingerprint, e]));
  for (const e of meta.extractionRetryState ?? []) {
    if (e.lastFailureClass !== "local_llm_parse_rejected") continue;
    const existing = byFingerprint.get(e.fingerprint);
    if (!existing) {
      byFingerprint.set(e.fingerprint, e);
      merged.push(e);
      continue;
    }
    const persistedDeadLettered = e.attempts >= parseEmptyMaxAttempts;
    const mirrorDeadLettered =
      existing.lastFailureClass === "local_llm_parse_rejected" && existing.attempts >= parseEmptyMaxAttempts;
    // A persisted dead letter outranks a stale mirror entry: keeping the
    // mirror's nonterminal class would let a restart attempt the fingerprint
    // again, so the terminal class survives a tie and a higher mirror count.
    if (persistedDeadLettered && !mirrorDeadLettered) {
      existing.lastFailureClass = e.lastFailureClass;
      existing.attempts = Math.max(existing.attempts, e.attempts);
      const mirrorEntry = retryState.get(namespace)?.get(e.fingerprint);
      if (mirrorEntry) {
        mirrorEntry.lastFailureClass = e.lastFailureClass;
        mirrorEntry.attempts = existing.attempts;
      }
      continue;
    }
    if (e.attempts > existing.attempts) {
      existing.attempts = e.attempts;
      existing.lastFailureClass = e.lastFailureClass;
      // Keep the in-memory mirror on the stronger count too: the dead-letter check
      // reads the mirror first, so a stale lower count would let one more
      // extraction run when the persisted read fails. Eligibility and the
      // first-failure fields stay as they are.
      const mirrorEntry = retryState.get(namespace)?.get(e.fingerprint);
      if (mirrorEntry) {
        mirrorEntry.attempts = e.attempts;
        mirrorEntry.lastFailureClass = e.lastFailureClass;
      }
    }
  }
  meta.extractionRetryState = capExtractionRetryStateEntries(
    merged,
    EXTRACTION_RETRY_STATE_MAX_ENTRIES,
    keepWhenFull,
    protectWhenFull,
  );
  if (nsMap && capped.length < nsMap.size) {
    const kept = new Set(capped.map((e) => e.fingerprint));
    // The fingerprint recorded in this call stays in the mirror even when the
    // cap did not keep it: the mirror holds this coordinator's live count for
    // it, and dropping it here would restart the bounded retry.
    if (protectedFingerprint) kept.add(protectedFingerprint);
    for (const key of Array.from(nsMap.keys())) {
      if (!kept.has(key)) nsMap.delete(key);
    }
  }
}

/**
 * Delete a fingerprint's retry entry from the mirror + meta. Returns whether
 * meta changed (so the caller can decide to persist). Does not touch the
 * breaker — callers pair this with `resetProviderBreakerOnSuccess`.
 */
export function clearExtractionRetryEntry(
  retryState: Map<string, Map<string, ExtractionRetryStateEntry>>,
  namespace: string,
  fingerprint: string,
  meta: MetaState,
  parseEmptyMaxAttempts: number,
): boolean {
  const nsMap = retryState.get(namespace);
  if (!nsMap?.has(fingerprint)) return false;
  nsMap.delete(fingerprint);
  // The fingerprint is deliberately cleared, so it must not come back through
  // the preserved-terminal merge below.
  meta.extractionRetryState = (meta.extractionRetryState ?? []).filter(
    (e) => e.fingerprint !== fingerprint,
  );
  persistRetryStateToMeta(retryState, namespace, meta, parseEmptyMaxAttempts);
  return true;
}

/** The retry knobs the next-state computation reads. */
export interface ExtractionRetryBounds {
  extractionParseEmptyMaxAttempts: number;
  extractionProviderPermanentMaxAttempts: number;
  extractionRetryScheduleMs: number[];
  extractionRetryMaxBackoffMs: number;
  extractionRetryJitterRatio: number;
}

/**
 * The retry state for one fingerprint after a failure.
 *
 * The attempt count starts from the stronger of the mirror's count and the
 * count another coordinator persisted: the mirror is hydrated once per
 * namespace, so a fingerprint another coordinator recorded afterwards is
 * missing from it, and counting from that stale baseline would restart the
 * bounded retry instead of continuing it.
 */
export function nextExtractionRetryState(
  prev: ExtractionRetryStateEntry | undefined,
  cls: ExtractionFailureClass,
  now: number,
  persisted: { attempts: number; firstFailedAt: string; permanentAttempts?: number } | undefined,
  bounds: ExtractionRetryBounds,
): ExtractionRetryStateEntry {
  const persistedAttempts = persisted?.attempts ?? 0;
  const persistedPermanentAttempts = persisted?.permanentAttempts ?? 0;
  const attempts = Math.max(prev?.attempts ?? 0, persistedAttempts) + 1;
  // Terminal refusals count separately — transient/setup failures must not consume the allowance (#3757).
  const permanentAttempts = Math.max(prev?.permanentAttempts ?? 0, persistedPermanentAttempts) + (cls === "provider_permanent" ? 1 : 0);
  // The first-failure time stays the real one: the mirror's, or the one another
  // coordinator recorded for this fingerprint. Keeping it truthful is what lets
  // the cap order entries by when they first failed; the fingerprint recorded
  // in this call is kept alive by the pin in persistRetryStateToMeta, not by
  // moving this timestamp forward.
  const persistedFirstFailedAtMs = persisted ? Date.parse(persisted.firstFailedAt) : Number.NaN;
  const firstFailedAtMs = prev?.firstFailedAtMs ?? (Number.isFinite(persistedFirstFailedAtMs) ? persistedFirstFailedAtMs : now);
  // Past its cap → long-park; the window survives a raised ceiling (#3521).
  const nextEligibleAtMs = extractionFailureLongParks(cls,
      cls === "provider_permanent" ? permanentAttempts : attempts,
      bounds.extractionParseEmptyMaxAttempts, bounds.extractionProviderPermanentMaxAttempts)
    ? now + Math.max(0, bounds.extractionRetryMaxBackoffMs)
    : computeExtractionRetryNextEligibleMs(
        attempts,
        bounds.extractionRetryScheduleMs,
        bounds.extractionRetryMaxBackoffMs,
        bounds.extractionRetryJitterRatio,
        now,
      );
  return { attempts, nextEligibleAtMs, firstFailedAtMs, lastFailureClass: cls, permanentAttempts };
}

/**
 * Cap the persisted retry-state array to the newest `maxEntries` by
 * firstFailedAt. Guards invalid caps so they cannot turn `slice(-maxEntries)`
 * into an unbounded copy (AGENTS.md rule 17).
 *
 * `keepWhenFull` pins the entries that must never be evicted - a dead-lettered
 * fingerprint, whose entry is what stops its bounded retry. `protectWhenFull`
 * pins the entry recorded by the caller in this call: it must survive the cap,
 * but it never outranks a dead letter, so a namespace already full of dead
 * letters keeps them all.
 */
export function capExtractionRetryStateEntries<T extends { firstFailedAt: string }>(
  entries: readonly T[],
  maxEntries: number,
  keepWhenFull?: (entry: T) => boolean,
  protectWhenFull?: (entry: T) => boolean,
): T[] {
  if (!Number.isFinite(maxEntries) || !Number.isInteger(maxEntries) || maxEntries <= 0) return [];
  const sorted = [...entries].sort((a, b) => a.firstFailedAt.localeCompare(b.firstFailedAt));
  // A dead-lettered fingerprint must never be evicted: losing its entry
  // restarts the bounded retry the dead letter exists to stop. When the cap is
  // full, pinned entries are kept whole and the oldest unpinned entries go.
  if (!keepWhenFull || sorted.length <= maxEntries) return sorted.slice(-maxEntries);
  const pinned = sorted.filter(keepWhenFull).slice(-maxEntries);
  const protectedEntries = protectWhenFull ? sorted.filter((entry) => !keepWhenFull(entry) && protectWhenFull(entry)) : [];
  const rest = sorted.filter((entry) => !keepWhenFull(entry) && !protectedEntries.includes(entry));
  let room = Math.max(0, maxEntries - pinned.length);
  const keptProtected = room > 0 ? protectedEntries.slice(-room) : [];
  room -= keptProtected.length;
  // rest.slice(-0) is the whole array, not the empty slice - guard the zero.
  const keptRest = room > 0 ? rest.slice(-room) : [];
  return [...keptRest, ...keptProtected, ...pinned].sort((a, b) => a.firstFailedAt.localeCompare(b.firstFailedAt));
}

/**
 * Derive a single `sourceConnector` from a batch of turns.
 * Returns the connector ONLY when ALL turns carry the same connector.
 * Mixed tagged/untagged batches return undefined — extraction facts are
 * persisted at batch level, so attributing them to the single tagged
 * connector would falsely label facts from untagged turns.
 * Conflicting connectors (different values) also return undefined.
 */
export function deriveSourceConnector(turns: readonly BufferTurn[]): string | undefined {
  if (turns.length === 0) return undefined;
  const connectors = new Set<string>();
  let untaggedCount = 0;
  for (const turn of turns) {
    if (typeof turn.sourceConnector === "string" && turn.sourceConnector.length > 0) {
      connectors.add(turn.sourceConnector);
    } else {
      untaggedCount += 1;
    }
  }
  // All turns must agree on the same connector — no untagged turns mixed in.
  if (untaggedCount > 0) return undefined;
  return connectors.size === 1 ? [...connectors][0] : undefined;
}

export async function runExtractionPostPersistBestEffort(
  runDeadlineAware: (
    operation: () => Promise<unknown>,
    phase: string,
    clearTimerOnError?: boolean,
    options?: { ignoreAbort?: boolean; ignoreDeadline?: boolean },
  ) => Promise<unknown>,
  stage: string,
  operation: () => Promise<unknown>,
  options?: { ignoreAbort?: boolean; ignoreDeadline?: boolean; propagateErrors?: boolean },
): Promise<void> {
  try {
    await runDeadlineAware(operation, stage, false, {
      ignoreAbort: options?.ignoreAbort,
      ignoreDeadline: options?.ignoreDeadline,
    });
  } catch (error) {
    if (options?.propagateErrors) throw error;
    log.warn(`runExtraction: ${stage} failed after persistence (non-fatal)`, error);
  }
}

/**
 * Applies deferred-judge retention only to live, non-shadow extraction runs.
 * Replay/import paths must not synthesize live-buffer entries after persistence.
 */
export interface ExtractionDeferRetentionOptions {
  clearBufferAfterExtraction: boolean;
  extractionJudgeShadow: boolean;
  deferredCount: number;
  normalizedTurns: BufferTurn[];
  bufferKey: string;
  retainDeferredTurns: (bufferKey: string, turns: BufferTurn[], max: number) => Promise<void>;
}

export async function runExtractionDeferRetention(
  runPostPersistBestEffort: (
    stage: string,
    operation: () => Promise<unknown>,
    options?: { ignoreAbort?: boolean },
  ) => Promise<void>,
  options: ExtractionDeferRetentionOptions,
): Promise<void> {
  await runPostPersistBestEffort("during_defer_retention", async () => {
    if (options.clearBufferAfterExtraction && !options.extractionJudgeShadow) {
      const deferredCount = options.deferredCount;
      if (deferredCount > 0 && options.normalizedTurns.length > 0) {
        await options.retainDeferredTurns(options.bufferKey, options.normalizedTurns, 10);
      } else {
        await options.retainDeferredTurns(options.bufferKey, [], 0);
      }
    }
  });
}

export interface ExtractionPostPersistOptions {
  result: ExtractionResult;
  storage: StorageManager;
  extractionFingerprint?: string;
  shouldPersistProcessedFingerprint: boolean;
  recordProcessedExtractionFingerprint: (
    storage: StorageManager,
    fingerprint: string,
    meta: MetaState,
  ) => Promise<void>;
  runDeadlineAware: (
    operation: () => Promise<unknown>,
    phase: string,
    clearTimerOnError?: boolean,
    options?: { ignoreAbort?: boolean; ignoreDeadline?: boolean },
  ) => Promise<unknown>;
  isDeadlineError: (error: unknown) => boolean;
  createDeadlineError: (stage: string) => Error;
  deadlineMs?: number;
  clearBufferAfterExtraction: boolean;
  runPostPersistBestEffort: (
    stage: string,
    operation: () => Promise<unknown>,
    options?: { ignoreAbort?: boolean; ignoreDeadline?: boolean; propagateErrors?: boolean },
  ) => Promise<void>;
  extractionJudgeShadow: boolean;
  /** Facts this run's persist deferred to the judge — drives retention (#1523). */
  deferredCount: number;
  normalizedTurns: BufferTurn[];
  bufferKey: string;
  retainDeferredTurns: (bufferKey: string, turns: BufferTurn[], max: number) => Promise<void>;
  clearBuffer: (options?: { ignoreAbort?: boolean }) => Promise<void>;
  failOnExtractionFailure: boolean;
}

export interface ExtractionPostPersistResult {
  metadataFailed: boolean;
}

export async function runExtractionPostPersist(
  options: ExtractionPostPersistOptions,
): Promise<ExtractionPostPersistResult> {
  let metadataFailed = false;
  let deadlineError: Error | undefined;
  const recordFailure = (stage: string, error: unknown): void => {
    metadataFailed = true;
    if (options.isDeadlineError(error) && deadlineError === undefined) {
      deadlineError = error as Error;
    }
    log.warn(`runExtraction: ${stage} failed after durable persistence; continuing with buffer clear`, error);
  };
  // Applied under the storage's per-dir meta lock (storage.updateMeta): the
  // fingerprint record and the counters land on a FRESHLY loaded meta, so a
  // concurrent extraction's updates are not reverted by this save.
  const applyPostPersistMetadata = async (fresh: MetaState): Promise<void> => {
    if (options.extractionFingerprint && options.shouldPersistProcessedFingerprint) {
      try {
        await options.recordProcessedExtractionFingerprint(options.storage, options.extractionFingerprint, fresh);
      } catch (error) {
        metadataFailed = true;
        log.warn("runExtraction: processed fingerprint failed after durable persistence; continuing with buffer clear", error);
      }
    }
    fresh.extractionCount += 1;
    fresh.lastExtractionAt = new Date().toISOString();
    fresh.totalMemories += Array.isArray(options.result.facts) ? options.result.facts.length : 0;
    fresh.totalEntities += Array.isArray(options.result.entities) ? options.result.entities.length : 0;
  };
  try {
    await options.runDeadlineAware(
      () => options.storage.updateMeta(applyPostPersistMetadata),
      "during_post_persist_meta_save",
      false,
    );
  } catch (error) {
    recordFailure("metadata save", error);
  }
  const runBestEffort = options.runPostPersistBestEffort;
  await runExtractionDeferRetention(runBestEffort, {
    clearBufferAfterExtraction: options.clearBufferAfterExtraction,
    extractionJudgeShadow: options.extractionJudgeShadow,
    deferredCount: options.deferredCount,
    normalizedTurns: options.normalizedTurns,
    bufferKey: options.bufferKey,
    retainDeferredTurns: options.retainDeferredTurns,
  });
  await runBestEffort(
    "during_buffer_clear",
    () => options.clearBuffer({ ignoreAbort: true }),
    {
      ignoreAbort: true,
      ignoreDeadline: options.failOnExtractionFailure,
      propagateErrors: options.failOnExtractionFailure,
    },
  );
  if (options.failOnExtractionFailure && typeof options.deadlineMs === "number" && Date.now() >= options.deadlineMs) {
    throw options.createDeadlineError("during_buffer_clear");
  }
  if (deadlineError) throw deadlineError;
  return { metadataFailed };
}

/**
 * Record a processed fingerprint when applicable and advance the extraction
 * liveness watermark only for a provider-backed empty success. Fingerprinted
 * imports treat the metadata save as load-bearing dedupe state; normal live
 * runs treat the stamp as diagnostic and fail open. Deadline errors always
 * propagate.
 */
export async function commitEmptySuccessExtraction(args: {
  storage: StorageManager;
  extractionFingerprint: string | null;
  shouldPersistProcessedFingerprint: boolean;
  hasExtractionFailure: boolean;
  extractionSkippedReason: ExtractionResult["extractionSkippedReason"];
  recordProcessedExtractionFingerprint: (storage: StorageManager, fingerprint: string, meta: MetaState) => Promise<unknown>;
  runDeadlineAware: <T>(operation: () => Promise<T>, phase: string, clearTimerOnError?: boolean) => Promise<T>;
  isDeadlineError: (error: unknown) => boolean;
}): Promise<void> {
  const {
    storage,
    extractionFingerprint,
    shouldPersistProcessedFingerprint,
    hasExtractionFailure,
    extractionSkippedReason,
    recordProcessedExtractionFingerprint,
    runDeadlineAware,
    isDeadlineError,
  } = args;
  const shouldRecordFingerprint =
    extractionFingerprint !== null &&
    shouldPersistProcessedFingerprint &&
    !hasExtractionFailure;
  const shouldStampLiveness =
    !hasExtractionFailure && extractionSkippedReason === undefined;
  if (!shouldRecordFingerprint && !shouldStampLiveness) return;

  const metadataFailureIsFatal = shouldRecordFingerprint;
  try {
    await runDeadlineAware(
      () =>
        storage.updateMeta(async (meta) => {
          if (shouldRecordFingerprint) {
            await recordProcessedExtractionFingerprint(storage, extractionFingerprint!, meta);
          }
          if (shouldStampLiveness) {
            meta.extractionCount += 1;
            meta.lastExtractionAt = new Date().toISOString();
          }
        }),
      "during_empty_success_liveness_save",
      false,
    );
  } catch (err) {
    if (isDeadlineError(err)) throw err;
    if (metadataFailureIsFatal) throw err;
    log.warn("runExtraction: failed to stamp empty-success liveness watermark (non-fatal)", err);
  }
}

/**
 * Split a claim's turn list across sequential extract() calls capped at
 * extractionPromptMaxChars of turn content per call. Every turn goes to
 * exactly one call — chunking never drops or samples turns; it keeps each
 * call's prompt small enough to finish inside the caller's LLM time budget
 * (giant prompts abort at the caller's timeout and burn the whole attempt).
 * Budget 0 disables chunking.
 */
export async function extractChunkedExtraction(
  engine: Pick<ExtractionEngine, "extract">,
  config: PluginConfig,
  turns: BufferTurn[],
  existingEntities: ExistingEntitiesSource,
  signal?: AbortSignal,
): Promise<ExtractionResult> {
  const budget = config.extractionPromptMaxChars;
  if (!(budget > 0)) {
    return engine.extract(turns, existingEntities, signal);
  }
  const chunks: BufferTurn[][] = [[]];
  let chars = 0;
  for (const turn of turns) {
    const size = turn.content.length;
    if (chars > 0 && chars + size > budget) {
      chunks.push([]);
      chars = 0;
    }
    chunks[chunks.length - 1]!.push(turn);
    chars += size;
  }
  if (chunks.length === 1) {
    return engine.extract(turns, existingEntities, signal);
  }
  const merged: ExtractionResult = {
    facts: [],
    profileUpdates: [],
    entities: [],
    questions: [],
  };
  // Carry-forward names found in earlier chunks flow into every later
  // fallback call: the base listing resolves once (memoized), while
  // `foundNames` re-spreads on each call so names found after a first
  // fallback still reach subsequent fallback chunks.
  const foundNames: string[] = [];
  const baseEntities = memoizeExistingEntities(existingEntities);
  const carryForward = async () => [...(await baseEntities()), ...foundNames];
  let skippedReason: ExtractionResult["extractionSkippedReason"];
  let providerCalls = 0;
  for (const chunk of chunks) {
    const part = await engine.extract(chunk, carryForward, signal);
    // A provider failure keeps the single-call surface so the run stays
    // retryable under the no-drop contract; a per-chunk prefilter skip is
    // not a failure — later chunks can still carry real facts.
    if (part.extractionFailure) return part;
    if (part.extractionSkippedReason) {
      skippedReason ??= part.extractionSkippedReason;
      continue;
    }
    providerCalls += 1;
    merged.facts.push(...part.facts);
    merged.profileUpdates.push(...part.profileUpdates);
    merged.entities.push(...part.entities);
    merged.questions.push(...part.questions);
    if (part.relationships) {
      merged.relationships = [...(merged.relationships ?? []), ...part.relationships];
    }
    merged.identityReflection ??= part.identityReflection;
    merged.episodeTitle ??= part.episodeTitle;
    // Entity names found in earlier chunks flow into later calls so the
    // LLM reuses them instead of inventing variants.
    foundNames.push(...part.entities.map((entity) => entity.name));
  }
  // The connector must derive from the whole claim, not the first chunk —
  // a mixed claim resolves to no connector, same as one call over the set.
  if (resolveMemoryLifecycleCapabilities(config).extractionScopeClassification) {
    merged.sourceConnector = deriveSourceConnector(turns);
  }
  // Every chunk prefiltered: no provider call happened — keep the skip
  // reason so the caller does not record provider success on a silent batch.
  if (providerCalls === 0 && skippedReason) {
    merged.extractionSkippedReason = skippedReason;
  }
  log.debug(
    `extraction chunked: ${turns.length} turns across ${chunks.length} calls (budget ${budget} chars)`,
  );
  return merged;
}

/**
 * Dead-letter bound for `provider_permanent` failures (the unbounded
 * remnic-buffer-drain loop): once a fingerprint fails `permanentMaxAttempts`
 * times with a terminal input refusal that a resend can never fix, the retry
 * loop must END — the fingerprint is marked processed so later attempts
 * short-circuit. Same rule as the drain's drop path: a dropped-chunk recovery
 * copy under `state/dropped/` is written first, and if the copy cannot be
 * written the window stays buffered and parked instead of being silently lost.
 * Never throws on a storage failure — the run already holds its failure result.
 */
export async function maybeDeadLetterPermanentExtractionFailure(args: {
  readonly recorded: boolean;
  readonly dropAllowed: boolean;
  readonly failureClass: ExtractionFailureClass;
  /** Permanent-refusal count only — transient/setup failures never consume the allowance. */
  readonly permanentAttempts: number;
  readonly permanentMaxAttempts: number;
  readonly storage: StorageManager;
  readonly bufferKey: string;
  readonly turns: readonly BufferTurn[];
  /** In-flight part copy → its buffered source turn (`extractionPartOf` splits). */
  readonly partParents?: ReadonlyMap<BufferTurn, BufferTurn>;
  readonly fingerprint: string;
  readonly clearBufferedTurns: (dropTurns: readonly BufferTurn[]) => Promise<void>;
  readonly recordProcessed: (
    storage: StorageManager,
    fingerprint: string,
    meta: MetaState,
  ) => Promise<void>;
  /** Drop the fingerprint from persisted retry state only (inside the meta mutator). */
  readonly clearPersistedRetryEntry: (meta: MetaState) => boolean;
  /** Drop the fingerprint from the in-memory mirror — called only after the save lands. */
  readonly clearRetryMirror: () => void;
  readonly isDeadlineError: (err: Error) => boolean;
  readonly runDeadlineAware: <T>(
    operation: () => Promise<T>,
    phase: string,
    clearTimerOnError?: boolean,
  ) => Promise<T>;
}): Promise<boolean> {
  // No-drop callers (fail-closed flushes, claim drains) retain the window: the
  // permanent failure stays parked for replay rather than silently processed.
  if (!args.recorded || !args.dropAllowed || args.failureClass !== "provider_permanent") return false;
  if (args.permanentAttempts < Math.max(1, args.permanentMaxAttempts)) return false;
  // Split turns: slice copies match nothing buffered, so the drop set is the
  // parents — same rule as the drain's drop path. Dropping only the copies
  // would strand the parent and re-enter the retry cycle forever.
  const dropTurns =
    args.partParents === undefined
      ? args.turns
      : [...new Set(args.turns.map((t) => args.partParents?.get(t) ?? t))];
  const reason =
    `dead-lettered after ${args.permanentAttempts} provider_permanent extraction failures ` +
    "(a resend of the identical request cannot succeed)";
  let copyPath: string | null = null;
  try {
    copyPath = await args.runDeadlineAware(
      () => args.storage.saveDroppedExtractionChunk(args.bufferKey, reason, dropTurns),
      "during_dead_letter_copy",
      false,
    );
  } catch (err) {
    if (err instanceof Error && args.isDeadlineError(err)) throw err;
    log.warn(
      "runExtraction: could not save the dead-letter recovery copy; keeping the window buffered and parked",
      err,
    );
    return false;
  }
  try {
    await args.runDeadlineAware(
      () =>
        args.storage.updateMeta(async (freshMeta) => {
          await args.recordProcessed(args.storage, args.fingerprint, freshMeta);
          args.clearPersistedRetryEntry(freshMeta);
        }),
      "during_dead_letter_mark",
      false,
    );
    // The mirror entry clears only after the save lands: a failed save would
    // otherwise restart the permanent-attempt count at zero in this process
    // while the persisted entry stayed at the cap.
    args.clearRetryMirror();
  } catch (err) {
    if (err instanceof Error && args.isDeadlineError(err)) throw err;
    // Without a durable processed mark the window must stay buffered: clearing
    // it here would let recaptured content reach the provider again after a
    // restart instead of being skipped as processed_fingerprint.
    log.warn("runExtraction: failed to mark dead-lettered fingerprint processed; keeping the window parked", err);
    return false;
  }
  log.warn(`runExtraction: ${reason}; recovery copy saved to ${copyPath}`);
  await args.runDeadlineAware(() => args.clearBufferedTurns(dropTurns), "during_dead_letter_clear");
  return true;
}

/**
 * Latest non-context sourceValidAt in the window. Context-only turns and
 * unparseable stamps are ignored. Undefined when nothing in the window parses.
 */
export function latestSourceValidAtFromTurns(turns: readonly BufferTurn[]): string | undefined {
  let latestMs: number | null = null;
  for (const turn of turns) {
    if (turn.extractionContextOnly === true) continue;
    const parsed = sourceValidAtMs(turn);
    if (parsed === null) continue;
    if (latestMs === null || parsed > latestMs) {
      latestMs = parsed;
    }
  }
  return latestMs === null ? undefined : new Date(latestMs).toISOString();
}
