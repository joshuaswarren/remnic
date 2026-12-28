export interface LcmObserveMessage {
  role: string;
  content: string;
  parts?: import("../message-parts/index.js").LcmMessagePartInput[];
  rawContent?: unknown;
  sourceFormat?: import("../message-parts/index.js").MessagePartSourceFormat;
}

export interface LcmWorkQueueHooks {
  onJobStart?: (input: {
    sessionId: string;
    depth: number;
    inFlight: number;
    waitMs: number;
  }) => void;
  onJobFinish?: (input: {
    sessionId: string;
    depth: number;
    inFlight: number;
    waitMs: number;
    runMs: number;
    totalMs: number;
    error?: unknown;
  }) => void;
}

export interface LcmWorkQueueOptions {
  concurrency?: number;
  worker: (sessionId: string) => Promise<void>;
  hooks?: LcmWorkQueueHooks;
}

interface PendingJob {
  sessionId: string;
  enqueuedAt: number;
}

/**
 * Small keyed work queue for LCM observe processing.
 *
 * Jobs are coalesced per session while they are pending. A session can have
 * at most one in-flight job at a time, and the queue processes jobs FIFO up to
 * the configured concurrency limit.
 *
 * The queue carries session references only — never message payloads. Observe
 * content is archived in SQLite before it is queued, so a pending job is a
 * "this session has durable unsummarized turns" marker.
 */
export class LcmWorkQueue {
  private readonly concurrency: number;
  private readonly worker: (sessionId: string) => Promise<void>;
  private readonly hooks: LcmWorkQueueHooks;
  private readonly pending = new Map<string, PendingJob>();
  /** Same PendingJob objects as `pending`, kept in enqueue order for O(1) dispatch. */
  private readonly pendingOrder: PendingJob[] = [];
  private readonly inFlightSessions = new Set<string>();
  private inFlight = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly sessionIdleWaiters = new Map<string, Array<() => void>>();
  private drainScheduled = false;

  constructor(options: LcmWorkQueueOptions) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    this.worker = options.worker;
    this.hooks = options.hooks ?? {};
  }

  enqueue(sessionId: string): void {
    if (sessionId.length === 0) return;

    const now = Date.now();
    const existing = this.pending.get(sessionId);
    if (!existing) {
      const job: PendingJob = { sessionId, enqueuedAt: now };
      this.pending.set(sessionId, job);
      this.pendingOrder.push(job);
    }

    this.scheduleDrain();
  }

  get depth(): number {
    return this.pending.size;
  }

  get inFlightCount(): number {
    return this.inFlight;
  }

  async whenIdle(abortSignal?: AbortSignal): Promise<void> {
    abortSignal?.throwIfAborted();
    if (this.depth === 0 && this.inFlight === 0) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        abortSignal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const remaining = this.idleWaiters.filter((waiter) => waiter !== finish);
        this.idleWaiters.splice(0, this.idleWaiters.length, ...remaining);
        reject(abortSignal?.reason instanceof Error ? abortSignal.reason : new DOMException("Aborted", "AbortError"));
      };
      this.idleWaiters.push(finish);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async whenSessionIdle(sessionId: string, abortSignal?: AbortSignal): Promise<void> {
    abortSignal?.throwIfAborted();
    if (!this.pending.has(sessionId) && !this.inFlightSessions.has(sessionId)) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (): void => {
        abortSignal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const remaining = (this.sessionIdleWaiters.get(sessionId) ?? []).filter((waiter) => waiter !== finish);
        if (remaining.length === 0) this.sessionIdleWaiters.delete(sessionId);
        else this.sessionIdleWaiters.set(sessionId, remaining);
        reject(abortSignal?.reason instanceof Error ? abortSignal.reason : new DOMException("Aborted", "AbortError"));
      };
      const waiters = this.sessionIdleWaiters.get(sessionId) ?? [];
      waiters.push(finish);
      this.sessionIdleWaiters.set(sessionId, waiters);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private startAvailableJobs(): void {
    const blocked: PendingJob[] = [];
    while (this.inFlight < this.concurrency && this.pendingOrder.length > 0) {
      const job = this.pendingOrder.shift();
      if (job === undefined) break;
      const sessionId = job.sessionId;
      if (this.inFlightSessions.has(sessionId)) {
        blocked.push(job);
        continue;
      }

      this.pending.delete(sessionId);
      this.inFlight++;
      this.inFlightSessions.add(sessionId);

      const startedAt = Date.now();
      const waitMs = startedAt - job.enqueuedAt;
      this.hooks.onJobStart?.({
        sessionId,
        depth: this.depth,
        inFlight: this.inFlight,
        waitMs,
      });

      void this.runJob(job, startedAt, waitMs);
    }

    if (blocked.length > 0) this.pendingOrder.unshift(...blocked);
    this.resolveIdleWaitersIfNeeded();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;

    queueMicrotask(() => {
      this.drainScheduled = false;
      this.startAvailableJobs();
    });
  }

  private async runJob(
    job: PendingJob,
    startedAt: number,
    waitMs: number,
  ): Promise<void> {
    let error: unknown;

    try {
      await this.worker(job.sessionId);
    } catch (err) {
      error = err;
    } finally {
      const finishedAt = Date.now();
      const runMs = finishedAt - startedAt;
      const totalMs = finishedAt - job.enqueuedAt;

      this.inFlight--;
      this.inFlightSessions.delete(job.sessionId);
      this.hooks.onJobFinish?.({
        sessionId: job.sessionId,
        depth: this.depth,
        inFlight: this.inFlight,
        waitMs,
        runMs,
        totalMs,
        error,
      });

      if (this.pending.size > 0) {
        this.scheduleDrain();
      } else {
        this.resolveIdleWaitersIfNeeded();
      }
      this.resolveSessionIdleWaitersIfNeeded(job.sessionId);
    }
  }

  private resolveIdleWaitersIfNeeded(): void {
    if (this.depth !== 0 || this.inFlight !== 0) return;

    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  private resolveSessionIdleWaitersIfNeeded(sessionId: string): void {
    if (this.pending.has(sessionId) || this.inFlightSessions.has(sessionId))
      return;

    const waiters = this.sessionIdleWaiters.get(sessionId);
    if (!waiters || waiters.length === 0) return;

    this.sessionIdleWaiters.delete(sessionId);
    for (const resolve of waiters) resolve();
  }
}
