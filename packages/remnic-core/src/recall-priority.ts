import { throwIfAborted } from "./abort-error.js";
import { TimeSlice } from "./time-slice.js";

/**
 * Lets long background work stand still while a recall is being answered.
 *
 * Splitting the work into slices is not enough. A recall takes many short turns on the event loop, and with
 * slices in between it waits for one slice at every turn. An interactive recall then runs out of time.
 */

/** One wait ends after this long, so a recall that itself waits for the background work gets going again. */
const MAX_WAIT_MS = 1_000;
/** All waits of one piece of work together, so a steady stream of recalls cannot hold it up for good. */
const MAX_TOTAL_WAIT_MS = 10_000;

let running = 0;
const waiting = new Set<() => void>();

/** Run `work` as a recall that background work gives way to. */
export async function asRunningRecall<T>(work: () => Promise<T>): Promise<T> {
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    if (running === 0) for (const resume of [...waiting]) resume();
  }
}

/** One per piece of background work: `await giveWay()` whenever the work can stand still. */
export class RecallPriority {
  private leftMs: number;

  constructor(
    private readonly maxWaitMs = MAX_WAIT_MS,
    maxTotalWaitMs = MAX_TOTAL_WAIT_MS,
  ) {
    this.leftMs = maxTotalWaitMs;
  }

  /** Resolves when no recall is running, or when the wait has reached its limit. */
  async giveWay(): Promise<void> {
    if (running === 0 || this.leftMs <= 0) return;
    const startedAt = performance.now();
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, Math.min(this.maxWaitMs, this.leftMs));
    waiting.add(resolve);
    await promise;
    clearTimeout(timer);
    waiting.delete(resolve);
    this.leftMs -= performance.now() - startedAt;
  }
}

/** Short, because a request takes a few turns before it counts as a running recall. */
const BACKGROUND_SLICE_MS = 4;

/** A {@link TimeSlice} for background work: after each pause it also stands still while recalls run. */
export class BackgroundSlice extends TimeSlice {
  private readonly recalls = new RecallPriority();

  constructor(private readonly signal?: AbortSignal) {
    super(signal, BACKGROUND_SLICE_MS);
  }

  override async pause(): Promise<void> {
    await super.pause();
    await this.recalls.giveWay();
    throwIfAborted(this.signal, "sliced work aborted");
  }
}
