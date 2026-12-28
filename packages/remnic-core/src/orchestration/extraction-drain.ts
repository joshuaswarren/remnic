/** Chunked trigger-drain for the extraction pipeline. */

import { createHash } from "node:crypto";
import { isAbortError, preemptedExtractionError } from "../abort-error.js";
import { bufferTurnIdentityKey, describeError } from "../buffer-turn-helpers.js";
import {
  chunkExtractionWindow,
  classifyDrainResult,
  mergeDrainResults,
  splitOversizedTurns,
} from "../extraction-window-drain.js";
import { log } from "../logger.js";
import type { BufferTurn } from "../types.js";
import { type CollapsedDuplicates, collapseExactDuplicateTurns, markDuplicateTurns } from "./extraction-dedupe.js";
import type { ExtractionPreemptHandle } from "./extraction-queue-coordinator.js";
import type { ExtractionRunCoordinator, ExtractionRunResult } from "./extraction-run.js";

type RunOptions = Parameters<ExtractionRunCoordinator["runExtraction"]>[1];

/** The `runExtraction` options the drain forwards, with the ones it reads made required. */
export type DrainRunOptions = RunOptions & {
  bufferKey: string;
  clearBufferAfterExtraction: boolean;
  skipUserTurnThreshold: boolean;
  failOnExtractionFailure: boolean;
  forceExtractionAttempt: boolean;
};

/** What the drain needs from its host (structurally satisfied by `TurnIngestionDeps`). */
export interface ExtractionDrainDeps {
  config: {
    extractionMinUserTurns: number;
    extractionMinChars: number;
    extractionMaxTurnChars: number;
    extractionChunkDropAfterFailures: number;
  };
  extractionWindowBudgetChars?(): number;
  /** Rendered-size oracle: the exact character count the extraction renderer */
  measureRenderedTurns?(turns: readonly BufferTurn[]): number;
  runExtraction(turns: BufferTurn[], options: RunOptions): Promise<ExtractionRunResult>;
  getStorage(): Promise<{
    saveDroppedExtractionChunk(bufferKey: string, reason: string, turns: readonly BufferTurn[]): Promise<string>;
  }>;
  buffer: {
    dropExtractionChunk(
      bufferKey: string,
      turns: readonly BufferTurn[],
      options?: { allowNonPrefix?: boolean }
    ): Promise<number>;
  };
}

/** Identity of a chunk: its failure count must not follow a buffer key to
 *  different content. Part copies carry the part ordinal: two slices of one
 *  oversized turn can be byte-identical, and their failure counts must not
 *  share a slot (a success on part 1 would erase part 2's count). */
function chunkFingerprint(chunk: readonly BufferTurn[]): string {
  const hash = createHash("sha256");
  for (const turn of chunk) {
    const part = turn.extractionPartOf ? `#${turn.extractionPartOf.part}/${turn.extractionPartOf.of}` : "";
    hash.update(`${turn.role}\u0000${turn.timestamp}\u0000${turn.content}${part}\u0001`);
  }
  return hash.digest("hex");
}

/** The chunking decision for one trigger-drain window. */
interface ChunkPlan {
  singleRun: boolean;
  chunks: BufferTurn[][];
  resumed: boolean;
  /** In-flight part copy → its source turn, for `extractionPartOf` splits. */
  partParents?: Map<BufferTurn, BufferTurn>;
  /** How many oversized turns hit the max-parts clamp. */
  clampedParts: number;
  /** Parents whose unemitted tail needs a recovery copy before clearing. */
  clampedParents?: Set<BufferTurn>;
}

/** The drain-loop action for one chunk result. */
interface ChunkVerdict {
  action: "continue" | "return" | "failed";
  result: ExtractionRunResult;
  aggregate: ExtractionRunResult | null;
}

/**
 * How a claim drain moves past a chunk that cannot be extracted now. The chunk
 * stays in the claim; the drain only tries the chunks behind it.
 */
export interface StuckChunkPolicy {
  /** Failed model attempts in a row that end the pass: then the provider is the likelier cause. */
  maxFailuresInRow: number;
  /** The pass ends at this time, at a chunk boundary, so one long session cannot hold a slot for hours. */
  sliceEndMs: number;
  /**
   * Extracted parts of split turns that are still in the claim. The caller keeps
   * it between passes: without it, each pass would extract the same parts again.
   */
  finishedParts: Set<string>;
  now?: () => number;
}

/** Identity of one part: its parent turn, its ordinal and its exact text. */
function partKey(part: BufferTurn, parent: BufferTurn): string {
  return `${chunkFingerprint([part])}\u0000${bufferTurnIdentityKey(parent)}`;
}

/** The parts still to extract. A parent with every part done keeps its last one, so the pass still clears it. */
function withoutFinishedParts(
  turns: BufferTurn[],
  partParents: ReadonlyMap<BufferTurn, BufferTurn>,
  finishedParts: ReadonlySet<string>
): BufferTurn[] {
  if (finishedParts.size === 0) return turns;
  const open = new Set<BufferTurn>();
  for (const [part, parent] of partParents) if (!finishedParts.has(partKey(part, parent))) open.add(parent);
  return turns.filter((turn) => {
    const parent = partParents.get(turn);
    if (parent === undefined || !finishedParts.has(partKey(turn, parent))) return true;
    return !open.has(parent) && turn.extractionPartOf?.part === turn.extractionPartOf?.of;
  });
}

/** Per-chunk skips that made no model call: this chunk waits for its own retry time or is dead-lettered. */
const NO_ATTEMPT_REASONS: ReadonlySet<string> = new Set(["extraction_backoff", "extraction_dead_letter"]);

/** Reason of a pass that ended on its time slice with chunks left. */
export const SLICE_ENDED_REASON = "drain_slice_ended";

/** Per-chunk run options plus the chunk-local preemption controller. */
interface ChunkExecutionOptions {
  options: DrainRunOptions;
  preempt?: AbortController;
}

export class ExtractionDrain {
  /** Consecutive failed attempts on the head chunk, per buffer key. In memory on */
  private readonly failures = new Map<string, number>();

  /**
   * Buffer key to the first turn of the chunk a qualified window stopped on.
   * The rest of such a window stays eligible on the next attempt even when it
   * is assistant-only or short: the window passed the thresholds as a whole,
   * and re-judging its tail would clear it unextracted. Cleared when the
   * window drains; one entry per key.
   */
  private readonly qualified = new Map<string, string>();

  /** The claim drain runs with `dropFailedChunks: false`: a chunk that keeps */
  private readonly dropFailedChunks: boolean;

  private readonly stuckChunks: StuckChunkPolicy | undefined;

  private readonly deps: ExtractionDrainDeps;

  constructor(deps: ExtractionDrainDeps, options?: { dropFailedChunks?: boolean; stuckChunks?: StuckChunkPolicy }) {
    this.deps = deps;
    this.stuckChunks = options?.stuckChunks;
    this.dropFailedChunks = options?.dropFailedChunks !== false;
    // Forward the drain's drop policy so the run layer dead-letters a
    // permanently-failing window only where dropping failures is permitted.
    this.runExtraction = (turns, runOptions) =>
      deps.runExtraction(turns, { ...runOptions, dropFailedChunks: this.dropFailedChunks && runOptions?.dropFailedChunks !== false });
  }

  private readonly runExtraction: ExtractionDrainDeps["runExtraction"];

  /** Characters the coordinator would count for this window: user/assistant text, trimmed and capped per turn, context-only turns left out. */
  private windowChars(turns: readonly BufferTurn[]): number {
    let total = 0;
    for (const turn of turns) {
      if ((turn.role !== "user" && turn.role !== "assistant") || turn.extractionContextOnly === true) continue;
      total += turn.content.trim().slice(0, this.deps.config.extractionMaxTurnChars).length;
    }
    return total;
  }

  /** Failure counts are keyed by buffer key AND chunk fingerprint: with one
   *  slot per key, a sibling chunk's success (count reset to 0) would delete
   *  a failing part's count and it would never reach the drop threshold. */
  private failureCount(bufferKey: string, chunk: readonly BufferTurn[]): number {
    return this.failures.get(this.failureSlot(bufferKey, chunk)) ?? 0;
  }

  private setFailureCount(bufferKey: string, chunk: readonly BufferTurn[], count: number): void {
    const slot = this.failureSlot(bufferKey, chunk);
    if (count <= 0) this.failures.delete(slot);
    else this.failures.set(slot, count);
  }

  private failureSlot(bufferKey: string, chunk: readonly BufferTurn[]): string {
    return `${bufferKey}\u0000${chunkFingerprint(chunk)}`;
  }

  private clearBufferFailures(bufferKey: string): void {
    for (const slot of this.failures.keys()) {
      if (slot.startsWith(`${bufferKey}\u0000`)) this.failures.delete(slot);
    }
  }

  /**
   * Run `runExtraction` over the trigger-drain window. When the window outgrows
   * the extraction model's input budget (the stall that keeps a session's buffer
   * growing forever: every observe re-fires the trigger on a window that can
   * never extract), split it into budget-fitting chunks and drain them in
   * order; each successful run clears its chunk, so the buffer shrinks across
   * observes. A chunk that fails `extractionChunkDropAfterFailures` times in a
   * row is dropped (side-file copy first). Breaker/backoff retention results
   * stop the drain without counting as chunk failures.
   *
   * Explicit drains (replay/import `clearBufferAfterExtraction: false`, force
   * flush, fail-closed callers, accepted captures) and windows that fit the
   * budget (or hosts without the budget accessor) take the single-run path.
   *
   * `preemptable`: the run was queued as preemptable automatic work. Each chunk's
   * persist step ends the host's preemption registration, so the drain registers
   * it again before every later chunk; a fail-closed flush can then abort the
   * next chunk's model request instead of waiting behind the whole window.
   * `preemptHandle`: the queue task's own preemption slot (per task, so two
   * concurrent automatic extractions cannot clobber each other's registration).
   */
  async run(
    turns: BufferTurn[],
    runOptions: DrainRunOptions,
    preemptable = false,
    preemptHandle?: ExtractionPreemptHandle
  ): Promise<ExtractionRunResult> {
    const budgetChars = this.deps.extractionWindowBudgetChars?.() ?? Number.POSITIVE_INFINITY;
    // Exact duplicates (same role AND content, one scope) collapse to their first
    // occurrence before chunk planning (#3443): chunks pack unique turns and the model
    // sees each text once. Every original stays a distinct identity the chunk must
    // account for, so chunks carry the duplicates as marked copies — clearing and
    // drops remove representative and duplicates together.
    const partBudget = Math.min(budgetChars, this.deps.config.extractionMaxTurnChars);
    const hasOversized =
      Number.isFinite(partBudget) &&
      partBudget > 0 &&
      this.chunkable(runOptions, turns, budgetChars) &&
      turns.some((turn) => turn.content.length > partBudget);
    const collapsed = hasOversized
      ? {
          representatives: turns,
          representativePositions: turns.map((_, index) => index),
          duplicateFlags: turns.map(() => false),
          duplicateCount: 0,
        }
      : collapseExactDuplicateTurns(turns);
    const window = collapsed.duplicateCount > 0 ? markDuplicateTurns(turns, collapsed) : turns;
    const plan = this.chunkPlan(turns, runOptions, budgetChars, collapsed, partBudget);
    if (plan.clampedParts > 0) {
      log.warn(
        `buffer[${runOptions.bufferKey}]: clamped ${plan.clampedParts} oversized turns at the part limit; the unemitted tail content stays buffered for the next drain`
      );
    }
    // The tail of a window that already qualified goes through the chunk loop even when it now fits in one
    // chunk, so its failures still count toward the drop threshold.
    if (plan.singleRun) {
      // Without duplicates this is today's single-run path: the run judges its own
      // thresholds on the raw window.
      if (collapsed.duplicateCount === 0) return await this.runExtraction(turns, runOptions);
      // With duplicates, eligibility belongs to the RAW window — duplicate inflation
      // must not change whether a window qualifies (#3443). Below the threshold,
      // today's skip path runs on the raw window (unmarked, so skip/capture/clear
      // judge every identity exactly as before); above it, the representative subset
      // is never re-judged — the same rule the chunk loop applies to chunks.
      if (this.windowBelowThreshold(turns, runOptions)) return await this.runExtraction(turns, runOptions);
      return await this.runExtraction(window, {
        ...runOptions,
        skipCharThreshold: true,
        skipUserTurnThreshold: true,
      });
    }
    // Eligibility (minimum user turns and characters) belongs to the whole
    // window: a window that never qualified keeps the single-run path, which
    // judges it exactly as before.
    if (!plan.resumed && this.windowBelowThreshold(turns, runOptions)) {
      return await this.runExtraction(turns, runOptions);
    }
    // A deduped window is never re-judged on its representative subset inside the
    // run: eligibility above (or the caller's skip flags) already decided it.
    const options =
      collapsed.duplicateCount > 0
        ? { ...runOptions, skipCharThreshold: true, skipUserTurnThreshold: true }
        : runOptions;
    return await this.runChunked(plan.chunks, options, preemptable, preemptHandle, plan.partParents, plan.clampedParents);
  }

  /** Chunking plan for one trigger-drain window. Accepted-capture groups
   *  keep their pinned head; a window with duplicates is planned on its
   *  representatives and each chunk is then expanded back to its contiguous
   *  original span with the duplicates marked. */
  private chunkPlan(
    turns: readonly BufferTurn[],
    runOptions: DrainRunOptions,
    budgetChars: number,
    collapsed?: CollapsedDuplicates,
    partBudget = Number.POSITIVE_INFINITY
  ): ChunkPlan {
    const deduped = collapsed !== undefined && collapsed.duplicateCount > 0;
    // Long-turn split (payload-cap drain): a turn longer than the render clamp
    // would lose its tail to the per-turn slice, so it becomes ordered verbatim
    // part copies marked `extractionPartOf`. The parts pack like any turn; the
    // parent clears only when its last part drains.
    const split =
      deduped || !this.chunkable(runOptions, turns, budgetChars)
        ? {
            turns: [...turns],
            partParents: new Map<BufferTurn, BufferTurn>(),
            clampedParents: new Set<BufferTurn>(),
            clamped: false,
          }
        : splitOversizedTurns(turns, partBudget);
    const planning = deduped
      ? collapsed.representatives
      : withoutFinishedParts(split.turns, split.partParents, this.stuckChunks?.finishedParts ?? new Set());
    const repChunks = this.chunkable(runOptions, turns, budgetChars)
      ? this.deps.measureRenderedTurns !== undefined
        ? this.chunkByRenderedSize(planning, budgetChars)
        : chunkExtractionWindow(planning, budgetChars)
      : [];
    const resumed =
      repChunks.length > 0 && this.qualified.get(runOptions.bufferKey) === chunkFingerprint(repChunks[0].slice(0, 1));
    const chunks = deduped ? this.expandedChunks(turns, collapsed, repChunks) : repChunks;
    const partParents = split.partParents.size > 0 ? split.partParents : undefined;
    return {
      singleRun: chunks.length <= 1 && !resumed && partParents === undefined,
      chunks,
      resumed,
      partParents,
      clampedParts: split.clampedParents.size,
      clampedParents: split.clampedParents.size > 0 ? split.clampedParents : undefined,
    };
  }

  /** Each representative chunk expands to a PARTITION slice of the original window:
   *  chunk k spans [start_k, start_k+1) where start_0 = 0 and start_k+1 is chunk
   *  k+1's first representative's position; the last chunk runs to the window end.
   *  A gap or trailing duplicate therefore rides with the chunk BEFORE which it
   *  sits — whose representatives precede it (its own representative is in that
   *  chunk or an earlier one) — so every identity is cleared or dropped exactly
   *  once and nothing is left behind after a fully successful drain (#3443). */
  private expandedChunks(
    turns: readonly BufferTurn[],
    collapsed: CollapsedDuplicates,
    repChunks: readonly BufferTurn[][]
  ): BufferTurn[][] {
    const chunks: BufferTurn[][] = [];
    let repIndex = 0;
    for (let index = 0; index < repChunks.length; index += 1) {
      const start = index === 0 ? 0 : collapsed.representativePositions[repIndex]!;
      repIndex += repChunks[index]!.length;
      const end =
        index === repChunks.length - 1 ? turns.length : collapsed.representativePositions[repIndex]!;
      chunks.push(markDuplicateTurns(turns, collapsed, start, end));
    }
    return chunks;
  }

  /** Automatic chunking needs a clearable window, no fail-closed/forced
   *  caller, and a real budget to chunk against. */
  private chunkable(runOptions: DrainRunOptions, turns: readonly BufferTurn[], budgetChars: number): boolean {
    return (
      runOptions.clearBufferAfterExtraction &&
      !runOptions.forceExtractionAttempt &&
      !runOptions.failOnExtractionFailure &&
      this.identityCleared(runOptions, turns) &&
      Number.isFinite(budgetChars) &&
      budgetChars > 0
    );
  }

  /** A native group clears its turns by identity (a pinned capture can sit
   *  in front); a drop must find them the same way. */
  private identityCleared(runOptions: DrainRunOptions, turns: readonly BufferTurn[]): boolean {
    return runOptions.clearMatchingTurns === true || !turns.some((turn) => turn.acceptedCapture === true);
  }

  /** Eligibility (minimum user turns and characters) belongs to the whole
   *  window: a window that never qualified keeps the single-run path, which
   *  judges it exactly as before. */
  private windowBelowThreshold(turns: readonly BufferTurn[], runOptions: DrainRunOptions): boolean {
    const windowUserTurns = turns.filter((turn) => turn.role === "user").length;
    const belowChars = !runOptions.skipCharThreshold && this.windowChars(turns) < this.deps.config.extractionMinChars;
    return (
      (!runOptions.skipUserTurnThreshold && windowUserTurns < this.deps.config.extractionMinUserTurns) || belowChars
    );
  }

  /** The window qualified as a whole; its chunks must not be re-judged one by
   *  one (an assistant-only or short chunk would be cleared unextracted). */
  private async runChunked(
    chunks: readonly BufferTurn[][],
    runOptions: DrainRunOptions,
    preemptable: boolean,
    preemptHandle?: ExtractionPreemptHandle,
    partParents?: Map<BufferTurn, BufferTurn>,
    clampedParents?: Set<BufferTurn>
  ): Promise<ExtractionRunResult> {
    const baseOptions = { ...runOptions, skipCharThreshold: true, skipUserTurnThreshold: true };
    const bufferKey = runOptions.bufferKey;
    // A native group clears its turns by identity (a pinned capture can sit in front); a drop must find them the same way.
    const byIdentity = runOptions.clearMatchingTurns === true;
    const dropAfter = this.deps.config.extractionChunkDropAfterFailures;
    let aggregate: ExtractionRunResult | null = null;
    let failuresInRow = 0;
    // Chunks this pass went past. Their turns were not extracted, so no later chunk may replace them.
    const skipped = new Set<readonly BufferTurn[]>();
    const now = this.stuckChunks?.now ?? Date.now;
    const sliceEndMs = this.stuckChunks?.sliceEndMs ?? Number.POSITIVE_INFINITY;
    for (const [position, chunk] of chunks.entries()) {
      if (position > 0 && now() >= sliceEndMs) {
        return mergeDrainResults(aggregate, {
          status: "skipped",
          reason: SLICE_ENDED_REASON,
          persistedCount: 0,
          durableOutputCount: 0,
        });
      }
      this.qualified.set(bufferKey, chunkFingerprint(chunk.slice(0, 1)));
      const { options: chunkOptions, preempt } = this.chunkOptionsFor(
        chunks.slice(0, position + 1).filter((earlier) => !skipped.has(earlier)),
        position,
        baseOptions,
        runOptions,
        preemptable,
        preemptHandle
      );
      const failures = this.failureCount(bufferKey, chunk);
      let result: ExtractionRunResult;
      try {
        result = await this.runExtraction(chunk, { ...chunkOptions, partParents });
      } catch (err) {
        this.rethrowChunkAbort(err, preempt, runOptions.abortSignal?.aborted === true);
        // A successfully dropped thrown chunk does not end the drain: later
        // chunks still run this pass (live drop policy).
        aggregate = await this.settleThrownChunk(
          bufferKey,
          chunk,
          failures,
          dropAfter,
          err,
          byIdentity,
          aggregate,
          partParents
        );
        continue;
      }
      const settled = this.settleVerdict(bufferKey, chunk, result, aggregate);
      if (settled.action === "continue") {
        // Every part extracted: the slice copies match no buffered turn, so the
        // run cleared only the chunk's real turns; a parent is dropped once
        // all its parts drained.
        await this.clearFinishedPartParents(bufferKey, chunk, partParents, clampedParents);
        aggregate = settled.result;
        failuresInRow = 0;
        continue;
      }
      if (this.stuckChunks !== undefined && this.isChunkFault(result)) {
        // Both skip reasons cost no model call, so only a real attempt counts toward the bound.
        if (!NO_ATTEMPT_REASONS.has(result.reason ?? "")) failuresInRow += 1;
        skipped.add(chunk);
        this.setFailureCount(bufferKey, chunk, failures + 1);
        aggregate = mergeDrainResults(aggregate, result);
        if (failuresInRow >= this.stuckChunks.maxFailuresInRow) return aggregate;
        continue;
      }
      if (settled.action === "return") return settled.result;
      const failed = await this.settleFailedChunk({
        bufferKey,
        chunk,
        failures,
        dropAfter,
        result: settled.result,
        byIdentity,
        aggregate: settled.aggregate,
        partParents,
      });
      if (failed.action === "continue") {
        aggregate = failed.result;
        continue;
      }
      return failed.result;
    }
    this.qualified.delete(bufferKey);
    if (skipped.size === 0) this.clearBufferFailures(bufferKey);
    return aggregate ?? { status: "skipped", persistedCount: 0, durableOutputCount: 0 };
  }

  /** Whether the result is about this chunk only. A provider, credential or breaker fault would hit every later
   *  chunk too, so it still ends the pass. */
  private isChunkFault(result: ExtractionRunResult): boolean {
    if (result.status !== "skipped") return false;
    if (NO_ATTEMPT_REASONS.has(result.reason ?? "")) return true;
    if (classifyDrainResult(result) !== "failed") return false;
    return result.failureClass !== "provider_retryable" && result.failureClass !== "auth_config";
  }

  /** retention replaces theirs (retained turns do not pile up across chunks) */
  private chunkOptionsFor(
    handled: readonly BufferTurn[][],
    position: number,
    baseOptions: DrainRunOptions,
    runOptions: DrainRunOptions,
    preemptable: boolean,
    preemptHandle?: ExtractionPreemptHandle
  ): ChunkExecutionOptions {
    let options: DrainRunOptions = { ...baseOptions, retentionWindow: handled.flat() };
    let preempt: AbortController | undefined;
    if (preemptable && position > 0) {
      preempt = this.armChunkPreempt(preemptHandle);
      options = {
        ...options,
        abortSignal: runOptions.abortSignal
          ? AbortSignal.any([runOptions.abortSignal, preempt.signal])
          : preempt.signal,
      };
    }
    return { options, preempt };
  }

  /** A chunk-local abort controller so a fail-closed flush can abort the
   *  next chunk instead of waiting behind the whole window. */
  private armChunkPreempt(preemptHandle?: ExtractionPreemptHandle): AbortController {
    const local = new AbortController();
    preemptHandle?.arm(() => local.abort(preemptedExtractionError()));
    return local;
  }

  /** An abort error is rethrown (the chunk-local abort leaves the outer
   *  signal untouched, so the host gets the preemption reason it looks for,
   *  as it does for the first chunk). */
  private rethrowChunkAbort(cause: unknown, preempt: AbortController | undefined, outerAborted: boolean): void {
    if (!isAbortError(cause)) return;
    throw preempt && preempt.signal.aborted && !outerAborted ? preempt.signal.reason : cause;
  }

  /** A chunk whose extraction THREW: count the failure; below the drop
   *  threshold (or on a no-drop drain) rethrow so the window is retained;
   *  at the threshold a chunk that keeps throwing is dropped like one that
   *  keeps failing, so later chunks are not stuck behind it. */
  private async settleThrownChunk(
    bufferKey: string,
    chunk: readonly BufferTurn[],
    failures: number,
    dropAfter: number,
    cause: unknown,
    byIdentity: boolean,
    aggregate: ExtractionRunResult | null,
    partParents?: Map<BufferTurn, BufferTurn>
  ): Promise<ExtractionRunResult> {
    failures += 1;
    if (failures < dropAfter || !this.dropFailedChunks) {
      this.setFailureCount(bufferKey, chunk, failures);
      throw cause;
    }
    const thrown: ExtractionRunResult = {
      status: "skipped",
      reason: `thrown: ${describeError(cause)}`,
      persistedCount: 0,
      durableOutputCount: 0,
    };
    if (!(await this.dropFailedChunk(bufferKey, chunk, dropAfter, thrown, byIdentity, partParents))) {
      this.setFailureCount(bufferKey, chunk, failures);
      throw cause;
    }
    this.setFailureCount(bufferKey, chunk, 0);
    return mergeDrainResults(aggregate, thrown);
  }

  /** Map one chunk result to the drain-loop action: drained chunks continue
   *  to the next chunk; breaker/backoff retention and provider faults keep
   *  everything for retry without counting a chunk failure. */
  private settleVerdict(
    bufferKey: string,
    chunk: readonly BufferTurn[],
    result: ExtractionRunResult,
    aggregate: ExtractionRunResult | null
  ): ChunkVerdict {
    const verdict = classifyDrainResult(result);
    if (verdict === "drained") {
      this.setFailureCount(bufferKey, chunk, 0);
      return { action: "continue", result: mergeDrainResults(aggregate, result), aggregate };
    }
    // Provider breaker/backoff retention: keep everything for retry.
    if (verdict === "deferred") return { action: "return", result: mergeDrainResults(aggregate, result), aggregate };
    // An outage or a bad key is not the chunk's fault: keep the chunk and do not count toward dropping it.
    // A reply cut at the output ceiling long-parks in the run layer on the first failure — the chunk
    // stays buffered so a raised ceiling can drain it, and retries never count toward a drop (#3521).
    if (
      result.failureClass === "provider_retryable" ||
      result.failureClass === "auth_config" ||
      result.failureClass === "output_truncated"
    ) {
      return { action: "return", result: mergeDrainResults(aggregate, result), aggregate };
    }
    return { action: "failed", result, aggregate };
  }

  /** (live drains, recovery copy first) or keep it as durable retryable */
  private async settleFailedChunk(args: {
    bufferKey: string;
    chunk: readonly BufferTurn[];
    failures: number;
    dropAfter: number;
    result: ExtractionRunResult;
    byIdentity: boolean;
    aggregate: ExtractionRunResult | null;
    partParents?: Map<BufferTurn, BufferTurn>;
  }): Promise<{ action: "continue" | "return"; result: ExtractionRunResult }> {
    const failures = args.failures + 1;
    if (failures >= args.dropAfter && this.dropFailedChunks) {
      if (
        !(await this.dropFailedChunk(
          args.bufferKey,
          args.chunk,
          args.dropAfter,
          args.result,
          args.byIdentity,
          args.partParents
        ))
      ) {
        // No recovery copy: keep the only buffered copy and retry later.
        this.setFailureCount(args.bufferKey, args.chunk, failures);
        return { action: "return", result: mergeDrainResults(args.aggregate, args.result) };
      }
      this.setFailureCount(args.bufferKey, args.chunk, 0);
      return { action: "continue", result: mergeDrainResults(args.aggregate, args.result) };
    }
    this.setFailureCount(args.bufferKey, args.chunk, failures);
    return { action: "return", result: mergeDrainResults(args.aggregate, args.result) };
  }

  /** Greedy chunking sized by the RENDERED conversation (the oracle the model */
  private chunkByRenderedSize(turns: readonly BufferTurn[], budgetChars: number): BufferTurn[][] {
    const measure = this.deps.measureRenderedTurns!;
    const chunks: BufferTurn[][] = [];
    let current: BufferTurn[] = [];
    for (const turn of turns) {
      if (current.length > 0 && measure([...current, turn]) > budgetChars) {
        chunks.push(current);
        current = [];
      }
      current.push(turn);
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  /** Side-file copy first (content survives a failed drop), then remove the failing chunk from the buffer. Never throws:
   *  the drop must not fail the extraction task that already settled its result. */
  private async dropFailedChunk(
    bufferKey: string,
    chunk: readonly BufferTurn[],
    dropAfter: number,
    result: ExtractionRunResult,
    byIdentity: boolean,
    partParents?: Map<BufferTurn, BufferTurn>
  ): Promise<boolean> {
    const reason =
      `dropped after ${dropAfter} repeated extraction failures ` +
      `(last result: status=${result.status} reason=${result.reason ?? "n/a"})`;
    // Part copies match nothing buffered: their drop set is the parents (full
    // content lands in the recovery copy, not slices).
    const dropTurns = partParents === undefined ? chunk : this.dropSetForParts(chunk, partParents);
    const copyPath = await this.saveRecoveryCopy(bufferKey, reason, dropTurns);
    if (copyPath === null) return false;
    log.warn(`buffer[${bufferKey}]: dropping ${dropTurns.length} turns — ${reason}; copy saved to ${copyPath}`);
    try {
      const dropped = await this.deps.buffer.dropExtractionChunk(bufferKey, dropTurns, {
        allowNonPrefix: byIdentity || partParents !== undefined,
      });
      if (dropped > 0) {
        log.warn(`buffer[${bufferKey}]: removed ${dropped} buffered turns — ${reason}`);
        return true;
      }
      // Nothing removed (the live turns changed): the chunk is still buffered, so this is not a drop.
      log.warn(`buffer[${bufferKey}]: dropped chunk no longer matches the buffer; keeping it and its failure count`);
    } catch (err) {
      log.warn(
        `buffer[${bufferKey}]: failed to remove dropped chunk from buffer (will retry next trigger): ${describeError(err)}`
      );
    }
    return false;
  }

  /** The recovery side-file copy for a dropped chunk. null = the copy could
   *  not be written — the caller must keep the only buffered copy. */
  private async saveRecoveryCopy(
    bufferKey: string,
    reason: string,
    chunk: readonly BufferTurn[]
  ): Promise<string | null> {
    try {
      const storage = await this.deps.getStorage();
      return await storage.saveDroppedExtractionChunk(bufferKey, reason, chunk);
    } catch (err) {
      // Never destroy the only buffered copy without a recovery file.
      log.warn(
        `buffer[${bufferKey}]: could not save the dropped-chunk recovery copy; keeping the chunk in the buffer: ${describeError(err)}`
      );
      return null;
    }
  }

  /** The buffered identities a part-carrying chunk actually removes on drop:
   *  real turns themselves plus each part copy's parent, once per parent. */
  private dropSetForParts(
    chunk: readonly BufferTurn[],
    partParents: Map<BufferTurn, BufferTurn>
  ): BufferTurn[] {
    const seen = new Set<BufferTurn>();
    const dropTurns: BufferTurn[] = [];
    for (const turn of chunk) {
      const target = partParents.get(turn) ?? turn;
      if (seen.has(target)) continue;
      seen.add(target);
      dropTurns.push(target);
    }
    return dropTurns;
  }

  /** The parents this drained chunk completes. A live drain stops at a part it
   *  cannot extract, so there the last part completes the parent. A claim drain
   *  goes on behind such a part, so every part must be on record. */
  private completedParents(chunk: readonly BufferTurn[], partParents: Map<BufferTurn, BufferTurn>): Set<BufferTurn> {
    const finished = this.stuckChunks?.finishedParts;
    const completed = new Set<BufferTurn>();
    for (const turn of chunk) {
      const parent = partParents.get(turn);
      if (parent === undefined) continue;
      if (finished !== undefined) {
        finished.add(partKey(turn, parent));
        completed.add(parent);
      } else if (turn.extractionPartOf?.part === turn.extractionPartOf?.of) completed.add(parent);
    }
    if (finished === undefined || completed.size === 0) return completed;
    for (const [part, parent] of partParents) if (!finished.has(partKey(part, parent))) completed.delete(parent);
    return completed;
  }

  /** A part's slice never equals its parent's buffered content, so no drain
   *  clears a parent implicitly. When all parts of a parent drained, the
   *  whole turn has been extracted and the parent is removed by identity —
   *  non-prefix, since earlier chunks may leave it mid-buffer. */
  private async clearFinishedPartParents(
    bufferKey: string,
    chunk: readonly BufferTurn[],
    partParents?: Map<BufferTurn, BufferTurn>,
    clampedParents?: Set<BufferTurn>
  ): Promise<void> {
    if (partParents === undefined) return;
    for (const parent of this.completedParents(chunk, partParents)) {
      if (clampedParents?.has(parent) === true) {
        // The emitted parts covered only the head: the tail stays out of the
        // model, so the parent leaves the buffer through the recovery-copy
        // path — removed, never lost. A failed copy keeps it for retry.
        const copyPath = await this.saveRecoveryCopy(
          bufferKey,
          "clamped at the per-turn part limit; unemitted tail preserved",
          [parent]
        );
        if (copyPath === null) continue;
        log.warn(`buffer[${bufferKey}]: clamped turn removed after part extraction; copy saved to ${copyPath}`);
      }
      try {
        const dropped = await this.deps.buffer.dropExtractionChunk(bufferKey, [parent], { allowNonPrefix: true });
        if (dropped === 0) {
          log.warn(`buffer[${bufferKey}]: extracted turn's parts drained but its parent no longer matches the buffer`);
        }
        const finished = this.stuckChunks?.finishedParts;
        if (finished === undefined) continue;
        for (const [part, owner] of partParents) if (owner === parent) finished.delete(partKey(part, parent));
      } catch (err) {
        log.warn(
          `buffer[${bufferKey}]: failed to clear an extracted turn's parent (it stays buffered for retry): ${describeError(err)}`
        );
      }
    }
  }
}

