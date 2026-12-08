/**
 * Extraction task queueing — the scope-group and execution-context pieces of
 * the turn-ingestion coordinator, split out to keep that module inside the
 * house source-size cap (issue #1995).
 */

import { isPreemptedExtraction } from "../abort-error.js";
import type { SmartBuffer } from "../buffer.js";
import { groupTurnsByExtractionScope, scopeProfilePlanIdentity } from "../buffer-turn-helpers.js";
import { log } from "../logger.js";
import type { ResolvedScopeProfilePlan } from "../namespaces/scope-profiles.js";
import type { BufferTurn, CodingContext } from "../types.js";
import type { ExtractionDrain } from "./extraction-drain.js";
import { createTurnRepresentationIndex, scopeClassKey, type TurnRepresentationIndex } from "./extraction-queue-snapshot-sharing.js";
import type { ExtractionRunResult } from "./extraction-run.js";
import type { TurnIngestionDeps } from "./turn-ingestion.js";

/**
 * Isolated per-task execution context (claim-backed backlog drain).
 * Bound at enqueue time and read ONLY inside the enqueued closure, so the
 * task runs against its own buffer/extraction/drain no matter which async
 * context the coordinator's processor executes it from. Absent for live
 * work, which keeps the shared orchestrator state.
 */
export interface ExtractionTaskExecutionContext {
  /** The task's own buffer (a claim-backed SmartBuffer). */
  buffer: SmartBuffer;
  /**
   * The task's own chunked drain; its deps carry the isolated runExtraction +
   * buffer (claim tasks build one with `dropFailedChunks: false` — the
   * no-drop backlog policy).
   */
  drain: ExtractionDrain;
}

/**
 * An unstarted queued task that later same-scope enqueues fold into
 * (issue #3701). The task's chain snapshot is admitted at enqueue as usual;
 * folded turns live in `extras` so the queued closure extracts the UNION of
 * every folded window — turns are moved, never dropped. Each folded
 * caller's own abort/deadline still settles its own promise early, and the
 * pending task's settlement fans out to every folded caller.
 */
export interface PendingScopeTask {
  /** Turns folded in after the chain snapshot was admitted. */
  extras: BufferTurn[];
  /** Union window membership index (initial snapshot + extras) — merge dedupe probes this. */
  covered: TurnRepresentationIndex;
  /** Folded callers' settle paths, invoked with the pending task's settlement. */
  settlers: Array<(cause?: unknown, result?: ExtractionRunResult) => void>;
  /** Folded callers' durable-commit callbacks, fired on the task's commit. */
  durableCommits: Array<() => void>;
}

export function createPendingScopeTask(turns: readonly BufferTurn[]): PendingScopeTask {
  return {
    extras: [],
    covered: createTurnRepresentationIndex(turns),
    settlers: [],
    durableCommits: [],
  };
}

/**
 * Coalesce slots (#3701): one unstarted queued task per enqueue-coalesce
 * key. A task removes its slot when it starts (window frozen) or settles
 * (unless folded callers still wait — the queued entry then extracts the
 * union on their behalf, so the slot stays open for more folds). Deletes
 * are ownership-guarded so a settle/late-start can never remove a
 * successor's fresh registration under the same key.
 */
export class PendingScopeRegistry {
  private readonly tasks = new Map<string, PendingScopeTask>();

  /** The record later same-scope enqueues fold into, when one is pending. */
  pending(key: string): PendingScopeTask | undefined {
    return this.tasks.get(key);
  }

  register(key: string, record: PendingScopeTask): void {
    this.tasks.set(key, record);
  }

  /** Delete the slot ONLY while `record` still owns it. */
  releaseOwned(key: string, record: PendingScopeTask): boolean {
    if (this.tasks.get(key) !== record) return false;
    this.tasks.delete(key);
    return true;
  }
}

/**
 * Invoke + drain the record's folded settlers with one shared outcome.
 * splice() empties the list so a second delivery path cannot double-settle.
 */
export function fanOutPendingSettlers(
  record: PendingScopeTask,
  cause: unknown,
  result?: ExtractionRunResult,
): void {
  for (const settler of record.settlers.splice(0)) {
    try {
      settler(cause, result);
    } catch (settlerError) {
      log.error(`coalesced extraction settler failed: ${settlerError}`);
    }
  }
}

/**
 * Invoke + drain the record's folded durable-commit callbacks once the
 * WHOLE union window persists — folded extras land in the tail chunks, so
 * a per-chunk commit would report them durable too early.
 */
export function firePendingDurableCommits(record: PendingScopeTask): void {
  for (const callback of record.durableCommits.splice(0)) {
    try {
      callback();
    } catch (commitError) {
      log.error(`coalesced extraction durable-commit callback failed: ${commitError}`);
    }
  }
}

/** Option surface of `queueBufferedExtraction` that shapes task execution. */
export interface PendingScopeKeyOptions {
  clearBufferAfterExtraction?: boolean;
  clearMatchingTurns?: boolean;
  skipCharThreshold?: boolean;
  skipUserTurnThreshold?: boolean;
  skipDedupeCheck?: boolean;
  writeNamespaceOverride?: string;
  principalOverride?: string;
  scopeProfileWritePlan?: ResolvedScopeProfilePlan | null;
}

/**
 * Enqueue-coalesce key for one pending task (#3701): same buffer scope,
 * same reason, and an identical execution signature. The per-turn scope
 * classes of the WHOLE incoming window go in the key so distinct scope
 * pins can never fold into one task.
 */
export function pendingScopeKey(
  bufferKey: string,
  reason: "trigger_mode" | "heartbeat_observer",
  options: PendingScopeKeyOptions,
  turns: readonly BufferTurn[],
): string {
  const classes = new Set<string>();
  for (const turn of turns) classes.add(scopeClassKey(turn));
  return [
    bufferKey,
    reason,
    String(options.clearBufferAfterExtraction ?? true),
    String(options.clearMatchingTurns === true),
    String(options.skipCharThreshold === true),
    String(options.skipUserTurnThreshold === true),
    String(options.skipDedupeCheck === true),
    options.writeNamespaceOverride ?? "",
    options.principalOverride ?? "",
    scopeProfilePlanIdentity(options.scopeProfileWritePlan),
    [...classes].sort().join("\u0001"),
  ].join("\u0000");
}

/** Queue options the capture-scope grouping forwards to the coordinator. */
export interface CaptureScopeGroupQueueOptions {
  deadlineMs?: number;
  abortSignal?: AbortSignal;
  writeNamespaceOverride?: string;
  principalOverride?: string;
  scopeProfileWritePlan?: ResolvedScopeProfilePlan | null;
  codingContext?: CodingContext;
  onExtractionQueued?: (extraction: Promise<void>) => void;
}

/**
 * Buffer-approved captures skip threshold/dedupe rechecks, not provider
 * retry cooldowns. Scope and staleness are enforced at the shared
 * queueBufferedExtraction boundary.
 */
export function queueBufferedCaptureScopeGroups(
  queueBufferedExtraction: TurnIngestionDeps["queueBufferedExtraction"],
  extractionTurns: BufferTurn[],
  bufferKey: string,
  options: CaptureScopeGroupQueueOptions,
): void {
  for (const group of groupTurnsByExtractionScope(extractionTurns)) {
    const groupIsAccepted = group.turns.some((turn) => turn.acceptedCapture === true);
    if (!groupIsAccepted) {
      // Native groups keep their own routing; skipped accepted prefixes require identity clearing.
      void queueBufferedExtraction(group.turns, "trigger_mode", {
        bufferKey,
        clearMatchingTurns: true,
        preemptable: true,
      }).catch((err) => {
        // Preemption is expected (queue logs it once at debug), not a failure.
        if (err instanceof Error && isPreemptedExtraction(err)) return;
        log.error(`native trigger extraction failed: ${err}`);
      });
      continue;
    }
    // Accepted groups use ONLY their own pins — no fallback to the
    // triggering observe's scope.
    const { promise: extraction, resolve, reject } = Promise.withResolvers<void>();
    void queueBufferedExtraction(group.turns, "trigger_mode", {
      bufferKey,
      clearBufferAfterExtraction: true,
      clearMatchingTurns: true,
      skipDedupeCheck: true,
      skipCharThreshold: true,
      skipUserTurnThreshold: true,
      abortSignal: options.abortSignal,
      extractionDeadlineMs: options.deadlineMs,
      writeNamespaceOverride: group.writeNamespaceOverride,
      principalOverride: group.principalOverride,
      scopeProfileWritePlan: group.scopeProfileWritePlan ?? null,
      preemptable: true,
      onTaskSettled: (err) => (err ? reject(err) : resolve()),
    }).catch(reject);
    if (options.onExtractionQueued) options.onExtractionQueued(extraction);
    else
      extraction.catch((err) => {
        // Preemption is expected (queue logs it once at debug), not a failure.
        if (err instanceof Error && isPreemptedExtraction(err)) return;
        log.error(`buffered capture extraction failed: ${err}`);
      });
  }
}
