/**
 * Extraction queue coordinator — extracted from the orchestrator (issue #1526).
 *
 * Owns the background bounded-parallel queue that drains extraction tasks
 * while avoiding races between concurrent flush/heartbeat/bulk-import
 * triggers:
 *   - queue state (`queue` + `processing` + per-task preempt slots)
 *   - the scheduling trigger (start the drain when the first task lands and
 *     capacity is free)
 *   - the drain loop itself (`processQueue`): up to `concurrency` tasks run
 *     at once; tasks sharing an entry `key` (a buffer/session) never run
 *     concurrently, so the same buffer is never extracted twice in parallel
 *   - failure classification (`logExtractionQueueFailure`) — issue #549:
 *     AbortError from session transitions logs at debug, real failures at
 *     error
 *   - the idle wait (`waitForIdle`) used by bootstrap and tests
 *
 * Does NOT own the WHAT — `runExtraction`, the dedupe fingerprint check,
 * the deadline timer, and the buffer-clear policy remain on the
 * orchestrator (they need the full extraction dependency surface). The
 * orchestrator builds each task closure and hands it to `enqueue`; the
 * coordinator owns only the queue mechanics.
 *
 * Preemption is per task: each running task receives an
 * `ExtractionPreemptHandle` at run time and registers its own abort, so two
 * concurrent automatic extractions cannot clobber each other's registration
 * (the previous single-slot `runningPreempt` could only hold one).
 * `preemptRunning` aborts at most ONE armed task — the requested key's own
 * running work when it is armed, else the most recently armed task — which
 * is exactly the single-slot semantics generalized from one worker to N.
 */

import { isAbortError, preemptedExtractionError } from "../abort-error.js";
import { log } from "../logger.js";

/** Preemption registration for ONE running task. Armed work can be aborted
 *  by a fail-closed flush; disarmed work (past persist) cannot. */
export interface ExtractionPreemptHandle {
  /** Register the task's abort (replacing any previous registration). */
  arm(abort: () => void): void;
  /** Remove the task's registration (idempotent). */
  disarm(): void;
}

/** A queued task; the coordinator passes the task's own preempt handle. */
export type ExtractionQueueTask = (preempt?: ExtractionPreemptHandle) => Promise<void>;

export interface ExtractionQueueEnqueueOptions {
  /** Jump the queue and preempt the running automatic work (force flush). */
  front?: boolean;
  /** Buffer/session key. Tasks sharing a key never run concurrently. */
  key?: string;
  /**
   * Backlog/drain task: preferred up to `concurrency - FOREGROUND_FLOOR`
   * concurrent slots whenever foreground work is also queued, so large
   * claimed backlogs fill each call's prompt budget while live sessions
   * keep a guaranteed floor share. A parallel serving daemon reserves
   * the last slot for a fail-closed flush. Standalone workers do not.
   */
  backlog?: boolean;
}

interface QueueEntry {
  run: ExtractionQueueTask;
  key?: string;
  backlog?: boolean;
  /** Set by enqueue({ front: true }): jumps the queue ahead of lane bias. */
  front?: boolean;
}

interface PreemptSlot {
  key?: string;
  backlog?: boolean;
  armed?: { abort: () => void; seq: number };
}

/**
 * Coordinates the background bounded-parallel extraction queue. Owns the
 * queue array, the per-key in-flight guard, and the per-task preempt slots.
 */
export class ExtractionQueueCoordinator {
  /** Maximum tasks that run at the same time (config `extractionQueueConcurrency`). */
  private readonly concurrency: number;
  /**
   * Background queue for extractions (agent_end optimization). Queue stores
   * tasks that resolve when extraction should run.
   */
  private readonly queue: QueueEntry[] = [];
  /** Whether the drain loop is currently running. */
  private processing = false;
  private accepting = true;
  /** Buffer keys with a task currently running (per-key exclusion). */
  private readonly activeKeys = new Set<string>();
  /**
   * Buffer keys with a claim DECISION in flight (daemon backlog scheduler).
   * A reservation is taken synchronously BEFORE the async claim/decision so
   * no queued task for the key can start past the gate while the decision is
   * unsettled; selection skips reserved keys until release.
   */
  private readonly reservedKeys = new Set<string>();
  /** Preempt slots of the currently running tasks, keyed by slot identity. */
  private readonly preemptSlots = new Map<object, PreemptSlot>();
  private preemptSeq = 0;
  /**
   * COS-825: keys whose running task was already preempted for a force-flush
   * once. A flush preempts a session's extraction at most once per episode:
   * the retried generation (the turns the preempted task left buffered) is
   * waited for, never killed again, until some task for the key succeeds.
   * This stops the livelock where every flush call killed the extraction that
   * was about to finish and then died on its own deadline, so nothing ever
   * completed.
   */
  private readonly preemptedKeys = new Set<string>();
  /** Running tasks per lane — the backlog share and the foreground floor. */
  private activeBacklog = 0;
  private activeForeground = 0;
  private lastStartedBacklog = false;
  private dedicatedDrainWorker = false;
  /**
   * Slots kept available for foreground (non-backlog) tasks while backlog
   * work also waits. A floor of one keeps live sessions extracting even at
   * full backlog pressure; backlog tasks fill the rest.
   */
  private static readonly FOREGROUND_FLOOR = 1;
  /** Resolves the processor's park while a new task arrives mid-drain. */
  private wake?: () => void;
  /**
   * Normal FIFO depth before new tasks are refused
   * (config `extractionQueueMaxDepth`, #10689). Concurrency bounds workers,
   * not depth: when arrivals outpace the drain rate (a slow LLM) every
   * waiting entry's closure keeps its turn payload alive, so an unbounded
   * FIFO is an unbounded heap. Refusing the enqueue settles the caller
   * through the same path as a stopped queue — the observe's transcript/LCM
   * writes are already durable and only the extraction is shed.
   */
  private readonly maxQueueDepth: number;
  /** Diagnostics: drops since construction + last warn time (rate-limited). */
  private fullDrops = 0;
  private lastFullWarnMs = 0;

  constructor(concurrency = 2, maxQueueDepth = 256) {
    this.concurrency = Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : 1;
    this.maxQueueDepth = Number.isInteger(maxQueueDepth) && maxQueueDepth >= 1 ? maxQueueDepth : 256;
  }

  /** Only for remnic-worker, which has no listener or fail-closed flushes.
   * The serving daemon must keep its foreground reservation. */
  useDedicatedDrainWorkerSlots(): void {
    this.dedicatedDrainWorker = true;
  }

  /** Current queue depth (idle-wait + test seam). */
  get length(): number {
    return this.queue.length;
  }

  /** Whether the drain loop is currently running (idle-wait + test seam). */
  get isProcessing(): boolean {
    return this.processing;
  }

  /** How many tasks may run at once (test seam + diagnostics). */
  get maxConcurrency(): number {
    return this.concurrency;
  }

  /**
   * Enqueue a task and start the processor when capacity is free. Each task
   * keeps its own captured work and settlement; keyed tasks serialize behind
   * other tasks for that key. A front task may jump the queue but does not
   * discard queued work.
   */
  enqueue(task: ExtractionQueueTask, options?: ExtractionQueueEnqueueOptions): boolean {
    if (!this.accepting) return false;
    // At capacity, let the first claim-backed task in without evicting accepted
    // work. Otherwise continuous live traffic can monopolize admission before
    // the worker's lane bias can help. The additional slot is never available
    // to ordinary work; front flushes retain their existing bypass.
    const full = this.queue.length >= this.maxQueueDepth;
    const needsRecoverySlot =
      full && options?.backlog === true && !this.queue.some((entry) => entry.backlog === true);
    if (!options?.front && full && !needsRecoverySlot) {
      this.fullDrops += 1;
      const now = Date.now();
      if (now - this.lastFullWarnMs >= 60_000) {
        this.lastFullWarnMs = now;
        log.warn(
          `extraction queue full (${this.queue.length}/${this.maxQueueDepth}) — ` +
            `refusing new task; ${this.fullDrops} total drops`,
        );
      }
      return false;
    }
    const key = options?.key;
    const entry: QueueEntry = { run: task, key, backlog: options?.backlog, front: options?.front };
    if (options?.front) {
      const sameKeyArmed =
        key !== undefined &&
        Array.from(this.preemptSlots.values()).some((slot) => slot.key === key && slot.armed !== undefined);
      if (sameKeyArmed || this.preemptSlots.size >= this.concurrency) {
        this.preemptRunning(options.key);
      }
      entry.front = true;
      this.queue.unshift(entry);
    } else {
      this.queue.push(entry);
    }
    if (!this.processing) {
      this.processing = true;
      this.processQueue().catch((err) => {
        this.logExtractionQueueFailure(err, "processor");
        this.processing = false;
      });
    } else {
      // The processor may be parked waiting for an in-flight task while a
      // slot is free; wake it so the new task starts instead of waiting
      // behind work it could overlap with.
      this.wake?.();
    }
    return true;
  }

  /**
   * Synchronously reserve `key` so no task for it starts until the key's
   * owner (the backlog scheduler's claim decision) settles and releases.
   * Returns false when the key is active, queued, or already reserved —
   * single-threaded JS makes this check+add atomic.
   */
  tryReserveKey(key: string): boolean {
    if (this.activeKeys.has(key) || this.reservedKeys.has(key)) return false;
    if (this.queue.some((entry) => entry.key === key)) return false;
    this.reservedKeys.add(key);
    // The processor may be parked with ONLY reserved entries left: restart
    // it so selection is re-evaluated (it will skip the reserved key).
    if (!this.processing && this.queue.length > 0) {
      this.processing = true;
      this.processQueue().catch((err) => {
        this.logExtractionQueueFailure(err, "processor");
        this.processing = false;
      });
    }
    return true;
  }

  /** Settle a reservation: the key's decision is made and enqueued work (if
   * any) now carries the key authority itself. Idempotent; wakes a parked
   * processor waiting only on this release. */
  releaseKeyReservation(key: string): void {
    if (!this.reservedKeys.delete(key)) return;
    if (this.queue.length > 0 && !this.processing) {
      this.processing = true;
      this.processQueue().catch((err) => {
        this.logExtractionQueueFailure(err, "processor");
        this.processing = false;
      });
    } else {
      this.wake?.();
    }
  }

  preemptRunning(preferredKey?: string): void {
    const armed = Array.from(this.preemptSlots.values()).filter((slot) => slot.armed !== undefined);
    if (armed.length === 0) return;
    // COS-825: a key already preempted once is skipped as a victim — its
    // retried work finishes instead of being killed again. An unrelated
    // victim (slot steal) is still allowed so a flush always wins a slot.
    const latched = preferredKey !== undefined && this.preemptedKeys.has(preferredKey);
    const preferred = latched
      ? undefined
      : preferredKey !== undefined
        ? armed.find((slot) => slot.key === preferredKey)
        : undefined;
    // Lane-aware victim choice: with no same-key slot to abort, a flush takes
    // a foreground slot before a backlog one, so drain chunk calls survive
    // routine force-flush preemption while the flush still always wins a slot.
    let victims = armed.some((slot) => slot.backlog !== true) ? armed.filter((slot) => slot.backlog !== true) : armed;
    if (latched) victims = victims.filter((slot) => slot.key !== preferredKey);
    if (victims.length === 0 && !preferred) return;
    const chosen =
      preferred ??
      victims.reduce((a, b) => ((b.armed?.seq ?? -1) > (a.armed?.seq ?? -1) ? b : a));
    const abort = chosen.armed?.abort;
    chosen.armed = undefined;
    if (chosen.key !== undefined) this.preemptedKeys.add(chosen.key);
    abort?.();
  }

  runPreemptable<T>(
    preempt: ExtractionPreemptHandle | undefined,
    preemptable: boolean,
    parent: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const preemptController = new AbortController();
    if (preemptable && preempt) {
      preempt.arm(() => preemptController.abort(preemptedExtractionError()));
    }
    const signal = parent ? AbortSignal.any([parent, preemptController.signal]) : preemptController.signal;
    return Promise.resolve(run(signal)).finally(() => {
      if (preemptable && preempt) preempt.disarm();
    });
  }

  /** Stop new producers from entering the queue. */
  stopAccepting(): void {
    this.accepting = false;
  }

  /** Resume producer acceptance after an orchestrator re-initializes. */
  resumeAccepting(): void {
    this.accepting = true;
  }

  /**
   * Stop new producers and wait for all accepted work to finish. `timeoutMs`
   * is the nominal budget; `tailBudgetMs` bounds the grace wait past it so a
   * task that never settles cannot stall shutdown indefinitely. The flag is
   * honest: false when the tail expired with work outstanding, so the
   * caller's "did not drain" path is live. Callers persist buffered turns
   * before this drain runs, so an abandoned tail loses nothing durable.
   */
  async pauseAndDrain(timeoutMs: number = 60_000, tailBudgetMs: number = 15_000): Promise<boolean> {
    this.stopAccepting();
    const startedMs = Date.now();
    if (await this.waitForIdle(timeoutMs)) return true;
    log.warn(
      `extraction queue drain exceeded ${timeoutMs}ms; waiting up to ` +
        `${tailBudgetMs}ms more for accepted work to settle (${this.describeOutstanding()})`,
    );
    if (await this.waitForIdle(tailBudgetMs)) return true;
    log.warn(
      `extraction queue drain abandoned after ${Date.now() - startedMs}ms; ` +
        `${this.describeOutstanding()} still outstanding`,
    );
    return false;
  }

  /** Name what the drain is still waiting on, for timeout diagnostics. */
  private describeOutstanding(): string {
    const names = [
      ...[...this.preemptSlots.values()].map((s) => `in-flight '${s.key ?? "(unkeyed)"}'`),
      ...this.queue.map((e) => `queued '${e.key ?? "(unkeyed)"}'`),
    ];
    return names.length > 0 ? `outstanding: ${names.join(", ")}` : "outstanding: (none)";
  }

  /**
   * Background queue processor. Runs up to `concurrency` tasks at a time,
   * never two tasks with the same entry key. Called automatically when items
   * are queued via `enqueue`; also exposed for the characterization tests
   * that push raw tasks and assert drain semantics directly.
   */
  async processQueue(): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    try {
      while (this.queue.length > 0 || inFlight.size > 0) {
        while (inFlight.size < this.concurrency) {
          const entry = this.takeRunnable();
          if (!entry) break;
          const running = this.runEntry(entry).finally(() => {
            inFlight.delete(running);
          });
          inFlight.add(running);
        }
        // Park until a task settles OR a new task is enqueued. A queued task
        // whose key is still held always implies an in-flight task holding
        // it, so inFlight is non-empty here whenever the loop must wait. A
        // queued task behind a RESERVATION (no in-flight holder) leaves the
        // loop instead; releaseKeyReservation and enqueue restart the
        // processor when it is not running.
        if (inFlight.size === 0) break;
        const { promise: wakePromise, resolve: wake } = Promise.withResolvers<void>();
        this.wake = wake;
        try {
          await Promise.race([wakePromise, ...inFlight]);
        } finally {
          this.wake = undefined;
        }
      }
    } finally {
      this.processing = false;
    }
  }

  /** Take the next queue entry whose key is not already running or reserved (FIFO within a key). */
  private takeRunnable(): QueueEntry | undefined {
    // Front tasks jump the queue ahead of lane bias: a fail-closed force
    // flush must start before any queued backlog work, even when the
    // foreground floor is open. Same-key and reserved-key checks stay in
    // takeFirstMatching, so a front flush still waits for its own running
    // call rather than preempting it from the selection pass.
    if (this.queue[0]?.front === true) {
      const front = this.takeFirstMatching((entry) => entry.front === true);
      if (front) return front;
    }
    // With only one worker, a fixed foreground floor starves claims as long
    // as live work waits. Alternate runnable lanes without ever idling a slot.
    if (this.concurrency === 1 && !this.lastStartedBacklog) {
      const backlog = this.takeFirstMatching((entry) => entry.backlog === true);
      if (backlog) return backlog;
    }
    // Lane bias: foreground keeps a floor of FOREGROUND_FLOOR slots while
    // backlog work also waits, so a claimed backlog can never crowd live
    // sessions out entirely; backlog tasks then fill every remaining slot.
    // On a parallel serving daemon backlog never holds the last slot, so a fail-closed flush always
    // finds either a free slot or a foreground victim and never preempts an
    // armed drain call. (A pick-time-only cap leaks: backlog armed to the
    // full count stays armed when the foreground task finishes.) The
    // standalone worker has no such flush and can use the last slot.
    if (this.activeForeground < ExtractionQueueCoordinator.FOREGROUND_FLOOR) {
      const foreground = this.takeFirstMatching((entry) => entry.backlog !== true);
      if (foreground) return foreground;
    }
    if (this.dedicatedDrainWorker || this.activeBacklog < Math.max(this.concurrency - 1, 1)) {
      const backlog = this.takeFirstMatching((entry) => entry.backlog === true);
      if (backlog) return backlog;
    }
    return this.takeFirstMatching((entry) => entry.backlog !== true);
  }

  /** First queue entry satisfying `match` whose key is free to run. */
  private takeFirstMatching(match: (entry: QueueEntry) => boolean): QueueEntry | undefined {
    for (let index = 0; index < this.queue.length; index += 1) {
      const entry = this.queue[index];
      if (!match(entry)) continue;
      if (entry.key !== undefined && (this.activeKeys.has(entry.key) || this.reservedKeys.has(entry.key))) continue;
      this.queue.splice(index, 1);
      if (entry.key !== undefined) this.activeKeys.add(entry.key);
      this.lastStartedBacklog = entry.backlog === true;
      if (entry.backlog === true) this.activeBacklog += 1;
      else this.activeForeground += 1;
      return entry;
    }
    return undefined;
  }

  /** Run one entry with its own preempt slot; failures are classified + logged. */
  private async runEntry(entry: QueueEntry): Promise<void> {
    const slot: PreemptSlot = {};
    this.preemptSlots.set(slot, { key: entry.key, backlog: entry.backlog });
    try {
      await entry.run(this.createPreemptHandle(slot));
      // A completed task for the key closes the preemption episode: the next
      // flush regains first-strike priority (COS-825).
      if (entry.key !== undefined) this.preemptedKeys.delete(entry.key);
    } catch (err) {
      this.logExtractionQueueFailure(err, "task");
    } finally {
      this.preemptSlots.delete(slot);
      if (entry.backlog === true) this.activeBacklog -= 1;
      else this.activeForeground -= 1;
      if (entry.key !== undefined) this.activeKeys.delete(entry.key);
    }
  }

  /** Test + force-flush observability: register a keyed preempt slot the way
   *  `runEntry` does for a queued task, so callers can exercise the keyed
   *  preemption path without a full queue. */
  registerPreemptSlot(key: string): ExtractionPreemptHandle {
    const slot: PreemptSlot = {};
    this.preemptSlots.set(slot, { key });
    return this.createPreemptHandle(slot);
  }

  /** Force-flush-scoped preemption: abort EVERY armed slot whose key matches
   *  `key` and abort nothing when none does. Unlike `preemptRunning` there is
   *  deliberately no newest-slot fallback - a keyed caller (force-flush on
   *  session K) must never take out an unrelated background task just
   *  because K's own extraction is not (yet) armed.
   *  COS-825: at most one preemption per key episode — once K's task has
   *  been preempted, later flushes wait for the retried work; the latch
   *  clears when a task for K succeeds. */
  preemptKeyed(key: string): void {
    if (this.preemptedKeys.has(key)) return;
    let preempted = false;
    for (const state of this.preemptSlots.values()) {
      if (state.key !== key || state.armed === undefined) continue;
      const abort = state.armed.abort;
      state.armed = undefined;
      preempted = true;
      abort();
    }
    if (preempted) this.preemptedKeys.add(key);
  }

  private createPreemptHandle(slot: PreemptSlot): ExtractionPreemptHandle {
    return {
      arm: (abort: () => void) => {
        const state = this.preemptSlots.get(slot);
        if (state) state.armed = { abort, seq: this.preemptSeq++ };
      },
      disarm: () => {
        const state = this.preemptSlots.get(slot);
        if (state) state.armed = undefined;
      },
    };
  }

  /**
   * Classify + log a failure from either the per-task catch inside
   * `runEntry` or the outer `processQueue().catch(...)` in
   * `enqueue()`.  Issue #549: `throwIfRecallAborted`
   * (used throughout `runExtraction`) raises an Error whose `name` is
   * `"AbortError"`.  That path fires when `before_reset` aborts a
   * queued task to avoid duplicate extraction — it is intentional
   * cancellation, not a failure.  Downgrading the log to debug
   * prevents spurious `error`-level lines that routinely appear
   * right next to a successful `persisted: N facts, M entities` log
   * and that confuse operators into thinking extraction is broken.
   * Genuine extraction failures (network, parse, I/O) still log at
   * `error`.
   *
   * Source differentiates the two call sites so the log message
   * names the right layer (`task` vs `processor`).
   */
  logExtractionQueueFailure(
    err: unknown,
    source: "task" | "processor",
  ): void {
    const aborted =
      source === "task"
        ? "background extraction task aborted (session transition)"
        : "background extraction queue processor aborted (session transition)";
    const failed =
      source === "task"
        ? "background extraction task failed"
        : "background extraction queue processor failed";
    if (isAbortError(err)) {
      log.debug(aborted);
    } else {
      log.error(failed, err);
    }
  }

  /**
   * Wait until the extraction queue is fully drained (no tasks queued, no
   * drain in flight) or `timeoutMs` elapses. Used by bootstrap (after a
   * dry-run import) and by tests that need to assert extraction settled.
   * Returns false on timeout, true once idle.
   */
  async waitForIdle(timeoutMs: number = 60_000): Promise<boolean> {
    const started = Date.now();
    while (this.processing || this.queue.length > 0) {
      if (Date.now() - started > timeoutMs) {
        log.warn(`waitForExtractionIdle timed out after ${timeoutMs}ms`);
        return false;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    }
    return true;
  }

  // ── Test seams ─────────────────────────────────────────────────────────
  // Mirror the pre-extraction `orchestrator.extractionQueue` /
  // `orchestrator.queueProcessing` direct-field access the characterization
  // and flush deadline tests relied on. Each is a thin, well-named handle
  // onto the coordinator's private state — no behavior change.

  /**
   * Push a raw task WITHOUT auto-starting the processor, matching the
   * pre-extraction `this.extractionQueue.push(...)` used by the
   * characterization tests that drive the drain manually via `processQueue`.
   */
  pushRaw(task: ExtractionQueueTask, options?: { key?: string }): void {
    this.queue.push({ run: task, key: options?.key });
    this.wake?.();
  }

  /** Remove + return the front task (test seam for the flush deadline tests). */
  shift(): ExtractionQueueTask | undefined {
    return this.queue.shift()?.run;
  }

  /**
   * Force the processor-busy flag so `enqueue` does not auto-start the
   * drain — used by the flush deadline test to simulate a busy queue and
   * assert a queued task's deadline expires while it waits.
   */
  setProcessingForTest(value: boolean): void {
    this.processing = value;
  }
}
