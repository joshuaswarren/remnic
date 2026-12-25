/**
 * recall-stress-probes.ts — measurement probes for the recall concurrency
 * stress fixture (`recall-stress-fixture.ts`).
 *
 * A latency number from a shared host says little on its own: a recall that
 * took 300 ms may have spent 250 ms waiting for a core. These probes split
 * every recall window into what the main thread did with it:
 *
 * - {@link ThreadSchedReader} reads the kernel's per-thread accounting: time on
 *   a core, and time runnable but waiting for one. The second number is host
 *   contention, not Remnic. Linux only; elsewhere it reports unavailable and
 *   the fixture falls back to raw wall-clock numbers.
 * - {@link LoopStallMonitor} records every event-loop turn that took longer
 *   than a threshold, with the same split, so a stall can be told apart from a
 *   descheduled thread.
 * - {@link startCpuProfile} and {@link topFramesInWindows} name the code that
 *   ran on the main thread during the slow recalls only, instead of blending
 *   the whole run into one profile.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

/** Nearest-rank percentile. Returns 0 for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))] ?? 0;
}

/** Cumulative main-thread accounting, in milliseconds. */
export interface ThreadSched {
  /** Time the thread spent running on a core. */
  cpuMs: number;
  /** Time the thread was runnable but waiting for a core. */
  runQueueMs: number;
}

const DIGIT_ZERO = 48;
const DIGIT_NINE = 57;

/**
 * Reads `/proc/thread-self/schedstat` for the thread that constructs it. The
 * file descriptor stays open and is re-read from offset 0, so one read is one
 * system call and the 1 ms stall monitor can afford it on every tick.
 */
export class ThreadSchedReader {
  private fd: number | null = null;
  private readonly buffer = Buffer.alloc(96);

  constructor() {
    try {
      this.fd = openSync("/proc/thread-self/schedstat", "r");
    } catch {
      this.fd = null;
    }
    if (this.fd !== null && this.read() === null) this.close();
  }

  get available(): boolean {
    return this.fd !== null;
  }

  read(): ThreadSched | null {
    if (this.fd === null) return null;
    let length: number;
    try {
      length = readSync(this.fd, this.buffer, 0, this.buffer.length, 0);
    } catch {
      return null;
    }
    // "<on-cpu ns> <run-queue ns> <timeslices>\n": parse the first two fields
    // from the bytes, with no string allocation on the hot path.
    const fields = [0, 0];
    let field = 0;
    let value = 0;
    let digits = 0;
    for (let index = 0; index < length && field < 2; index += 1) {
      const byte = this.buffer[index] ?? 0;
      if (byte >= DIGIT_ZERO && byte <= DIGIT_NINE) {
        value = value * 10 + (byte - DIGIT_ZERO);
        digits += 1;
      } else {
        if (digits === 0) return null;
        fields[field] = value;
        field += 1;
        value = 0;
        digits = 0;
      }
    }
    if (field < 2) return null;
    return { cpuMs: (fields[0] ?? 0) / 1e6, runQueueMs: (fields[1] ?? 0) / 1e6 };
  }

  close(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      // The descriptor is going away with the process either way.
    }
    this.fd = null;
  }
}

/** One event-loop turn that took longer than the monitor's threshold. */
export interface LoopStall {
  startMs: number;
  endMs: number;
  /** Main-thread CPU inside the stall; null where thread accounting is unavailable. */
  cpuMs: number | null;
  /** Time inside the stall the thread waited for a core; null where unavailable. */
  runQueueMs: number | null;
}

/**
 * A 1 ms timer that records every gap between two of its own ticks at or above
 * `thresholdMs`. A gap is one event-loop turn: a long synchronous call, or
 * many short callbacks that never yielded back to the timer phase. Either way
 * a recall waiting on a timer or an I/O callback waited that long too.
 */
export class LoopStallMonitor {
  readonly stalls: LoopStall[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly sched: ThreadSchedReader,
    private readonly thresholdMs: number,
  ) {}

  start(): void {
    let lastMs = performance.now();
    let lastSched = this.sched.read();
    this.timer = setInterval(() => {
      const nowMs = performance.now();
      const sched = this.sched.read();
      if (nowMs - lastMs >= this.thresholdMs) {
        this.stalls.push({
          startMs: lastMs,
          endMs: nowMs,
          cpuMs: sched && lastSched ? sched.cpuMs - lastSched.cpuMs : null,
          runQueueMs: sched && lastSched ? sched.runQueueMs - lastSched.runQueueMs : null,
        });
      }
      lastMs = nowMs;
      lastSched = sched;
    }, 1);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The longest recorded stall that overlaps `[startMs, endMs]`, if any. */
  longestOverlapping(startMs: number, endMs: number): LoopStall | undefined {
    let longest: LoopStall | undefined;
    for (const stall of this.stalls) {
      if (stall.endMs < startMs || stall.startMs > endMs) continue;
      if (!longest || stall.endMs - stall.startMs > longest.endMs - longest.startMs) longest = stall;
    }
    return longest;
  }
}

interface ProfileCallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
}

interface ProfileNode {
  id: number;
  callFrame: ProfileCallFrame;
  children?: number[];
}

/** A V8 CPU profile plus the offset that maps its clock onto `performance.now()`. */
export interface CapturedCpuProfile {
  nodes: ProfileNode[];
  samples: number[];
  timeDeltas: number[];
  /** Profile start in microseconds, on the profiler's own clock. */
  startTime: number;
  /** Add to a profile time in milliseconds to get `performance.now()`. */
  clockOffsetMs: number;
}

/**
 * Start sampling the calling thread. The returned function stops the profiler
 * and returns the profile. `intervalMicros` trades overhead for resolution;
 * 500 µs resolves a 25 ms stall into ~50 samples.
 */
export async function startCpuProfile(intervalMicros = 500): Promise<() => Promise<CapturedCpuProfile>> {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: intervalMicros });
  await session.post("Profiler.start");
  const startedAtMs = performance.now();
  return async () => {
    const { profile } = await session.post("Profiler.stop");
    session.disconnect();
    return {
      nodes: profile.nodes,
      samples: profile.samples ?? [],
      timeDeltas: profile.timeDeltas ?? [],
      startTime: profile.startTime,
      // The profiler's clock base is not `performance.timeOrigin`; the two are
      // tied together by the moment `Profiler.start` returned.
      clockOffsetMs: startedAtMs - profile.startTime / 1000,
    };
  };
}

export interface FrameCost {
  frame: string;
  ms: number;
}

export interface WindowProfile {
  /** Sampled main-thread time inside the windows, idle excluded. */
  sampledMs: number;
  /** Time by the nearest frame `isOwnFrame` accepts: which product function was responsible. */
  byOwnFrame: FrameCost[];
  /** Time by the frame actually on top of the stack: what it was doing. */
  bySelfFrame: FrameCost[];
}

function frameLabel(frame: ProfileCallFrame): string {
  const name = frame.functionName || "(anonymous)";
  if (!frame.url) return name;
  return `${name} ${path.basename(frame.url)}:${frame.lineNumber + 1}`;
}

function topCosts(costs: Map<string, number>, limit: number): FrameCost[] {
  return [...costs]
    .map(([frame, micros]) => ({ frame, ms: Math.round(micros / 100) / 10 }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

/**
 * Attribute the profile samples that fall inside `windows` (in
 * `performance.now()` milliseconds). Samples outside every window are ignored,
 * so the result describes the slow recalls and nothing else.
 */
export function topFramesInWindows(
  profile: CapturedCpuProfile,
  windows: ReadonlyArray<{ startMs: number; endMs: number }>,
  isOwnFrame: (url: string) => boolean,
  limit = 8,
): WindowProfile {
  const byId = new Map<number, ProfileNode>();
  const parentOf = new Map<number, number>();
  for (const node of profile.nodes) {
    byId.set(node.id, node);
    for (const child of node.children ?? []) parentOf.set(child, node.id);
  }
  const ownLabelOf = new Map<number, string>();
  const ownLabel = (id: number): string => {
    const cached = ownLabelOf.get(id);
    if (cached !== undefined) return cached;
    let label = "(no product frame)";
    for (let cursor: number | undefined = id; cursor !== undefined; cursor = parentOf.get(cursor)) {
      const frame = byId.get(cursor)?.callFrame;
      if (frame && isOwnFrame(frame.url)) {
        label = frameLabel(frame);
        break;
      }
    }
    ownLabelOf.set(id, label);
    return label;
  };

  // Recall windows overlap whenever recalls run concurrently; merge them so a
  // sample is counted once and one forward cursor is enough.
  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const window of [...windows].sort((a, b) => a.startMs - b.startMs)) {
    const last = merged.at(-1);
    if (last && window.startMs <= last.endMs) last.endMs = Math.max(last.endMs, window.endMs);
    else merged.push({ startMs: window.startMs, endMs: window.endMs });
  }
  const own = new Map<string, number>();
  const self = new Map<string, number>();
  let sampledMicros = 0;
  let clockMicros = profile.startTime;
  let cursor = 0;
  for (let index = 0; index < profile.samples.length; index += 1) {
    const delta = profile.timeDeltas[index] ?? 0;
    clockMicros += delta;
    const atMs = clockMicros / 1000 + profile.clockOffsetMs;
    while (cursor < merged.length && (merged[cursor]?.endMs ?? 0) < atMs) cursor += 1;
    const current = merged[cursor];
    if (!current || current.startMs > atMs) continue;
    const node = byId.get(profile.samples[index] ?? -1);
    if (!node || node.callFrame.functionName === "(idle)") continue;
    sampledMicros += delta;
    own.set(ownLabel(node.id), (own.get(ownLabel(node.id)) ?? 0) + delta);
    const selfLabel = frameLabel(node.callFrame);
    self.set(selfLabel, (self.get(selfLabel) ?? 0) + delta);
  }
  return {
    sampledMs: Math.round(sampledMicros / 100) / 10,
    byOwnFrame: topCosts(own, limit),
    bySelfFrame: topCosts(self, limit),
  };
}
