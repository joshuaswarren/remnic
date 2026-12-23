import { yieldToEventLoop } from "./recall-qos.js";

/** Long enough to make progress, short enough that no request notices the wait. */
const DEFAULT_SLICE_MS = 8;

/**
 * Splits long synchronous work into short pieces. Call `due()` between items and
 * `await pause()` when it returns true: other requests, timers and deadlines then
 * run before the work goes on.
 */
export class TimeSlice {
  private startedAtMs = performance.now();

  constructor(private readonly sliceMs = DEFAULT_SLICE_MS) {}

  due(): boolean {
    return performance.now() - this.startedAtMs >= this.sliceMs;
  }

  async pause(): Promise<void> {
    await yieldToEventLoop();
    this.startedAtMs = performance.now();
  }
}
