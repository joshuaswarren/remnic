import { abortError, isAbortError } from "./abort-error.js";
import { log, type LoggerBackend } from "./logger.js";

/**
 * Hand the event loop one macrotask.
 *
 * A recall section deadline is a timer, and a timer cannot fire while a
 * synchronous scan holds the loop — so a provider that iterates the whole corpus
 * must call this periodically or its budget is unenforceable (issue #2291).
 * `setImmediate` (check phase) is used rather than a `0ms` timer so the yield
 * cannot be starved by the timer queue it exists to let run.
 */
/** Observable for tests + ops: how many cooperative yields have run. */
export const yieldToEventLoopTelemetry = { calls: 0 };

export function yieldToEventLoop(): Promise<void> {
  yieldToEventLoopTelemetry.calls += 1;
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

export type RecallSectionPriority = "core" | "enrichment";
/**
 * `timeout` records a section that started, exceeded its deadline, and was
 * degraded to its neutral value (issue #2291).  It is distinct from `skip`
 * (never ran: disabled or zero-limit) so operators can tell a configuration
 * choice from a budget breach in the section metric log.
 */
export type RecallSectionSource = "fresh" | "stale" | "skip" | "timeout";

export interface RecallSectionMetric {
  section: string;
  priority: RecallSectionPriority;
  durationMs: number;
  deadlineMs: number;
  source: RecallSectionSource;
  success: boolean;
  timing?: string;
}

export interface RecallSectionMetricLog {
  message: string;
  payload: {
    section: string;
    priority: RecallSectionPriority;
    durationMs: number;
    deadlineMs: number;
    source: RecallSectionSource;
    success: boolean;
  };
  level: "info" | "debug";
  timing: string;
}

function defaultTiming(metric: RecallSectionMetric): string {
  if (typeof metric.timing === "string" && metric.timing.length > 0) {
    return metric.timing;
  }
  if (metric.source === "timeout") {
    return `timeout(${Math.max(0, Math.round(metric.durationMs))}ms)`;
  }
  if (metric.source === "skip") {
    return "skip";
  }
  return `${Math.max(0, Math.round(metric.durationMs))}ms`;
}

export function formatRecallSectionMetric(metric: RecallSectionMetric): RecallSectionMetricLog {
  const payload = {
    section: metric.section,
    priority: metric.priority,
    durationMs: metric.durationMs,
    deadlineMs: metric.deadlineMs,
    source: metric.source,
    success: metric.success,
  };
  return {
    message: "recall section metric",
    payload,
    level: metric.priority === "core" && metric.success && metric.source !== "skip" ? "info" : "debug",
    timing: defaultTiming(metric),
  };
}

export function createRecallSectionMetricRecorder(options: {
  timings?: Record<string, string>;
  logger?: Pick<LoggerBackend, "info" | "debug">;
} = {}) {
  const logger = options.logger ?? log;
  return (metric: RecallSectionMetric): RecallSectionMetricLog => {
    const entry = formatRecallSectionMetric(metric);
    if (options.timings) {
      options.timings[metric.section] = entry.timing;
    }
    if (entry.level === "info") {
      if (typeof logger.info === "function") {
        logger.info(entry.message, entry.payload);
      } else {
        log.info(entry.message, entry.payload);
      }
    } else {
      if (typeof logger.debug === "function") {
        logger.debug(entry.message, entry.payload);
      } else {
        log.debug(entry.message, entry.payload);
      }
    }
    return entry;
  };
}

/**
 * Fraction of the request's REMAINING budget that a single core section may
 * consume.  The remainder is what makes degradation possible at all: time to
 * assemble and return the sections that did arrive before the outer timeout
 * kills the request outright.
 */
const CORE_SECTION_MAX_SHARE_OF_REQUEST = 0.8;

/**
 * Epoch-ms floor separating the two `deadlineMs` readings: anything at or
 * above it is an absolute timestamp, anything below is a relative budget —
 * the convention force-flush established (issue #3140).
 */
const CLIENT_DEADLINE_EPOCH_FLOOR_MS = 1e11;

/**
 * The client's own deadline for this request, as an absolute timestamp —
 * or null when the request carries no usable value (issue #3499).
 *
 * Garbage (NaN, infinite, negative) is ignored rather than rejected: a
 * malformed hint must never cost the caller its recall.  Values under the
 * epoch floor are a relative budget from `now`, matching force-flush.
 */
export function resolveClientDeadlineAtMs(
  deadlineMs: number | undefined,
  now: number,
): number | null {
  if (deadlineMs === undefined || !Number.isFinite(deadlineMs) || deadlineMs < 0) {
    return null;
  }
  return deadlineMs > CLIENT_DEADLINE_EPOCH_FLOOR_MS ? deadlineMs : now + deadlineMs;
}

// Node clamps timer delays to 2^31-1 ms (~24.8 days) and a larger delay
// overflows to an immediate fire — every client-deadline timer must clamp
// or a far-future budget aborts a healthy call at once (issue #3499).
const CLIENT_DEADLINE_TIMER_MAX_MS = 2_147_483_647;

export function clientDeadlineTimerMs(clientDeadlineAtMs: number, now: number): number {
  // Floor before clamping: a fractional deadlineMs produces a fractional
  // delay, which AbortSignal.timeout rejects with ERR_OUT_OF_RANGE — flooring
  // also keeps the abort at or before the deadline (#3514 review).
  return Math.max(1, Math.min(Math.floor(clientDeadlineAtMs - now), CLIENT_DEADLINE_TIMER_MAX_MS));
}

export function recallDeadlineSignal(
  baseSignal: AbortSignal | undefined,
  deadlineMs: number | undefined,
  now = Date.now(),
): AbortSignal | undefined {
  const deadlineAtMs = resolveClientDeadlineAtMs(deadlineMs, now);
  if (deadlineAtMs === null) return baseSignal;
  const deadlineSignal =
    deadlineAtMs <= now
      ? AbortSignal.abort()
      : AbortSignal.timeout(clientDeadlineTimerMs(deadlineAtMs, now));
  return baseSignal === undefined ? deadlineSignal : AbortSignal.any([baseSignal, deadlineSignal]);
}

/**
 * Effective outer deadline for a recall: the configured ceiling capped by
 * the client's own deadline when the request carries one (issue #3499).
 *
 * A client deadline that has already passed yields a deadline in the past —
 * sections then see a non-positive remainder and degrade immediately, which
 * is the fast-degraded-recall contract, never a request rejection.  `null`
 * means the request is genuinely unbounded (no configured ceiling AND no
 * client deadline).
 */
export function resolveRecallOuterDeadlineAtMs(options: {
  recallStart: number;
  recallOuterTimeoutMs: number;
  clientDeadlineMs?: number;
}): number | null {
  const configured =
    options.recallOuterTimeoutMs > 0
      ? options.recallStart + options.recallOuterTimeoutMs
      : null;
  const client = resolveClientDeadlineAtMs(options.clientDeadlineMs, options.recallStart);
  if (client === null) return configured;
  return configured === null ? client : Math.min(configured, client);
}

/**
 * Effective per-section deadline for optional core recall providers.
 *
 * Two things make the configured value unusable as-is (issue #2291):
 *
 *  - `recallCoreDeadlineMs` and `recallOuterTimeoutMs` both default to 75s, so a
 *    section budget taken at face value can never fire before the request ceiling
 *    that cancels everything — the caller loses the whole recall rather than one
 *    section.
 *  - Sections start *after* planning, namespace resolution, and mode selection.
 *    Capping against the original ceiling would let a section that starts 20s in
 *    still be running when the request is aborted, which is the same failure.
 *
 * So the cap is taken against `remainingOuterMs` — the request budget left when
 * the section actually starts. An operator who lowers `recallCoreDeadlineMs`
 * below that still gets exactly what they asked for.
 *
 * `remainingOuterMs === null` means the request is unbounded and there is nothing
 * to reserve headroom against. A non-positive remainder means the request is
 * already over budget, so the section degrades immediately rather than starting
 * work that cannot be delivered.
 */
export function resolveRecallCoreSectionDeadlineMs(options: {
  configuredCoreDeadlineMs: number;
  remainingOuterMs: number | null;
}): number {
  const configured = options.configuredCoreDeadlineMs;
  if (!Number.isFinite(configured) || configured <= 0) return configured;
  const remaining = options.remainingOuterMs;
  if (remaining === null || !Number.isFinite(remaining)) return configured;
  if (remaining <= 0) return 1;
  return Math.min(
    configured,
    Math.max(1, Math.floor(remaining * CORE_SECTION_MAX_SHARE_OF_REQUEST)),
  );
}

export interface RecallSectionDeadlineOutcome<T> {
  /** The section's value, or `fallback` when the deadline was exceeded. */
  value: T;
  timedOut: boolean;
  durationMs: number;
}

/**
 * Run one recall section under a deadline, degrading to `fallback` instead of
 * blocking the phase it belongs to (issue #2291).
 *
 * Before this existed, `deadlineMs` was recorded in the section metric but
 * never enforced for core sections: a provider doing a multi-minute scan on a
 * slow filesystem blocked the whole phase-one `Promise.all`, and kept scanning
 * after the caller aborted.  Two guarantees fix that:
 *
 *  1. The returned promise settles within `deadlineMs`, with `timedOut: true`
 *     and the caller's neutral value, so one slow optional provider degrades
 *     independently rather than holding the response.
 *  2. `run` receives a signal that fires on the deadline AND on the caller's
 *     abort, so the section can stop its own work at its next checkpoint.
 *
 * `deadlineMs <= 0` (or non-finite) means unbounded, matching the config
 * contract that a zero budget disables the limit.  The section signal is still
 * created and still tracks the parent, so cancellation propagates either way.
 */
export async function runRecallSectionWithinDeadline<T>(options: {
  deadlineMs: number;
  fallback: T;
  parentSignal?: AbortSignal;
  run: (sectionSignal: AbortSignal) => Promise<T>;
  now?: () => number;
}): Promise<RecallSectionDeadlineOutcome<T>> {
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const controller = new AbortController();
  const parentSignal = options.parentSignal;
  const onParentAbort = () => controller.abort();
  if (parentSignal?.aborted) {
    controller.abort();
  } else if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  const bounded = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0;
  let timer: NodeJS.Timeout | undefined;

  try {
    // Wrap in a tagged result rather than racing raw values against a sentinel:
    // T is caller-chosen and must never be mistaken for the timeout marker.
    const work = options.run(controller.signal).then(
      (value) => ({ kind: "value" as const, value }),
    );
    if (!bounded) {
      const settled = await work;
      return { value: settled.value, timedOut: false, durationMs: now() - startedAtMs };
    }
    const deadline = Promise.withResolvers<{ kind: "timeout" }>();
    // Deliberately NOT unref'd: the caller is awaiting this bound, so the timer
    // must keep the loop alive until it fires or `finally` clears it.
    timer = setTimeout(() => deadline.resolve({ kind: "timeout" }), options.deadlineMs);
    const settled = await Promise.race([work, deadline.promise]);
    if (settled.kind === "timeout") {
      controller.abort(abortError("recall section deadline exceeded"));
      // The abandoned work outlives this call; swallow its settlement so a
      // late rejection is not reported as unhandled.
      void work.catch(() => {});
      return { value: options.fallback, timedOut: true, durationMs: now() - startedAtMs };
    }
    return { value: settled.value, timedOut: false, durationMs: now() - startedAtMs };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Runs one *optional* core recall section, bounded and accounted for.
 *
 * Binds a section's deadline, the caller's abort signal, and the QoS recorder
 * once so each provider is one call (issue #2291).  A breach degrades the
 * section to `fallback`, warns with the section name and budget, and records the
 * section as `timeout` — so a slow provider costs its own section, not the
 * response.
 *
 * The budget is resolved when each section STARTS, against the request budget
 * still left at that moment (`outerDeadlineAtMs`), not against the original
 * configured ceiling: sections begin after planning and namespace resolution, and
 * a section sized to the full request would otherwise still be running when the
 * request itself is aborted.
 *
 * Cancellation degrades too, and must: the section signal fires on the caller's
 * abort, and the phase this section belongs to is awaited through a race that the
 * caller's abort also wins.  A rejection here would therefore land on a promise
 * nobody is awaiting any more — an unhandled rejection rather than a signal.  The
 * caller learns of its own abort from that race, not from a section result.
 *
 * Only sections whose absence leaves recall coherent belong here: the fallback
 * IS the degraded contract.
 */
export function createBoundedCoreSectionRunner(options: {
  configuredDeadlineMs: number;
  /** Absolute time the whole request is aborted, or null when unbounded. */
  outerDeadlineAtMs: number | null;
  parentSignal?: AbortSignal;
  record: (metric: RecallSectionMetric) => unknown;
  logger?: Pick<LoggerBackend, "warn">;
  now?: () => number;
}): <T>(
  section: string,
  fallback: T,
  run: (sectionSignal: AbortSignal) => Promise<T>,
) => Promise<T> {
  const logger = options.logger ?? log;
  const now = options.now ?? Date.now;
  return async <T>(
    section: string,
    fallback: T,
    run: (sectionSignal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const startedAtMs = now();
    const deadlineMs = resolveRecallCoreSectionDeadlineMs({
      configuredCoreDeadlineMs: options.configuredDeadlineMs,
      remainingOuterMs:
        options.outerDeadlineAtMs === null ? null : options.outerDeadlineAtMs - startedAtMs,
    });
    let outcome: RecallSectionDeadlineOutcome<T>;
    try {
      outcome = await runRecallSectionWithinDeadline({
        deadlineMs,
        fallback,
        parentSignal: options.parentSignal,
        run,
        now,
      });
    } catch (err) {
      if (!isAbortError(err)) throw err;
      const durationMs = now() - startedAtMs;
      options.record({
        section,
        priority: "core",
        durationMs,
        deadlineMs,
        source: "skip",
        success: false,
        timing: `cancelled(${durationMs}ms)`,
      });
      return fallback;
    }
    if (outcome.timedOut) {
      logger.warn(
        `recall section [${section}] exceeded its ${deadlineMs}ms core deadline ` +
          `after ${outcome.durationMs}ms; recall continues without it`,
      );
    }
    options.record({
      section,
      priority: "core",
      durationMs: outcome.durationMs,
      deadlineMs,
      source: outcome.timedOut ? "timeout" : "fresh",
      success: !outcome.timedOut,
    });
    return outcome.value;
  };
}