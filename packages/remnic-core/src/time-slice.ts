import { throwIfAborted } from "./abort-error.js";
import { yieldToEventLoop } from "./recall-qos.js";

/** Long enough to make progress, short enough that no request notices the wait. */
const DEFAULT_SLICE_MS = 8;

/**
 * Splits long synchronous work into short pieces. Call `due()` between items and
 * `await pause()` when it returns true: other requests, timers and deadlines then
 * run before the work goes on. `pause` throws an abort error when `abortSignal` fired
 * meanwhile, so work nobody waits for ends at the pause.
 */
export class TimeSlice {
  private startedAtMs = performance.now();

  constructor(
    private readonly abortSignal?: AbortSignal,
    private readonly sliceMs = DEFAULT_SLICE_MS,
  ) {}

  due(): boolean {
    return performance.now() - this.startedAtMs >= this.sliceMs;
  }

  async pause(): Promise<void> {
    await yieldToEventLoop();
    throwIfAborted(this.abortSignal, "sliced work aborted");
    this.startedAtMs = performance.now();
  }
}
