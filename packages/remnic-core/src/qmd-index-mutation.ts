/**
 * QMD global state + index-mutation tracking.
 *
 * Extracted from qmd.ts (issue #1995 file-size ratchet). Owns the
 * process-wide QMD state object and the lifecycle of index-mutating
 * subprocesses so search paths in qmd.ts can degrade while a mutation
 * holds QMD's store lock.
 */

const QMD_CONTENDED_SEARCH_TIMEOUT_MS_VALUE = 3_000;
export const QMD_CONTENDED_SEARCH_TIMEOUT_MS = QMD_CONTENDED_SEARCH_TIMEOUT_MS_VALUE;

const QMD_GLOBAL_STATE_KEY = "__openclawEngramQmdGlobalState";

export type QmdGlobalState = {
  warnedGlobalUpdateBehavior: boolean;
  lastGlobalUpdateRunAtMs: number | null;
  lastGlobalUpdateFailAtMs: number | null;
  lastGlobalEmbedRunAtMs: number | null;
  lastGlobalEmbedFailAtMs: number | null;
  lastCliWarnAtMs: number | null;
  lastUpdateByCollectionMs: Record<string, number>;
  lastUpdateFailByCollectionMs: Record<string, number>;
  lastEmbedByCollectionMs: Record<string, number>;
  lastEmbedFailByCollectionMs: Record<string, number>;
  lastAutoUpgradeCheckAtMs: number | null;
  lastAutoUpgradeStatus: string | null;
  lastAutoUpgradeCheckByTargetMs: Record<string, number>;
  lastAutoUpgradeStatusByTarget: Record<string, string>;
  indexMutationInFlight: number;
  indexMutationStartListeners: Set<() => void>;
};

export function getGlobalQmdState(): QmdGlobalState {
  // SAFETY: globalThis is the deliberate cross-module registry for process-wide
  // QMD state; the key is unique to this package and the value is shaped below.
  const g = globalThis as any;
  if (!g[QMD_GLOBAL_STATE_KEY]) {
    g[QMD_GLOBAL_STATE_KEY] = {
      warnedGlobalUpdateBehavior: false,
      lastGlobalUpdateRunAtMs: null,
      lastGlobalUpdateFailAtMs: null,
      lastGlobalEmbedRunAtMs: null,
      lastGlobalEmbedFailAtMs: null,
      lastCliWarnAtMs: null,
      lastUpdateByCollectionMs: {},
      lastUpdateFailByCollectionMs: {},
      lastEmbedByCollectionMs: {},
      lastEmbedFailByCollectionMs: {},
      lastAutoUpgradeCheckAtMs: null,
      lastAutoUpgradeStatus: null,
      lastAutoUpgradeCheckByTargetMs: {},
      lastAutoUpgradeStatusByTarget: {},
      indexMutationInFlight: 0,
      indexMutationStartListeners: new Set(),
    } satisfies QmdGlobalState;
  }
  // SAFETY: the value at this key is only ever the object initialized above.
  const state = g[QMD_GLOBAL_STATE_KEY] as QmdGlobalState;
  state.lastAutoUpgradeCheckByTargetMs ??= {};
  state.lastAutoUpgradeStatusByTarget ??= {};
  state.indexMutationInFlight ??= 0;
  state.indexMutationStartListeners ??= new Set();
  return state;
}

/**
 * Index-mutating QMD subprocesses (`update`, `embed`, `cleanup`, `collection`)
 * hold locks inside QMD's own index store; while one runs, daemon searches on
 * ANY collection stall for seconds (measured ~7s/query during a single global
 * update). `qmd update` and `qmd embed` both refresh globally across
 * collections in current CLI versions, so the in-flight counter is global,
 * not per-collection. The counter is bracketed inside QMD_MUTEX (see
 * `runQmd`) so it reflects real store contention — never queue time — and
 * search paths read it to degrade to the lex-only plan and fail fast instead
 * of parking on the full daemon timeout while a caller's recall budget
 * expires.
 */
export function qmdIndexMutationStarted(): void {
  const state = getGlobalQmdState();
  state.indexMutationInFlight += 1;
  if (state.indexMutationInFlight !== 1) return;
  for (const fn of [...state.indexMutationStartListeners]) {
    try {
      fn();
    } catch {
      // A listener must never break or delay the mutation itself.
    }
  }
}

export function qmdIndexMutationEnded(): void {
  const state = getGlobalQmdState();
  state.indexMutationInFlight = Math.max(0, state.indexMutationInFlight - 1);
}

export function qmdIndexMutationInFlight(): boolean {
  return getGlobalQmdState().indexMutationInFlight > 0;
}

// Test-only seam: unit tests bracket a mutation window without spawning a real
// `qmd update` subprocess (which would need a live index).
export const qmdIndexMutationForTest = {
  started: qmdIndexMutationStarted,
  ended: qmdIndexMutationEnded,
  inFlight: qmdIndexMutationInFlight,
};

/**
 * Fires when the first index-mutating subprocess starts (counter 0 -> 1).
 * In-flight model-backed searches register an abort here so a call dispatched
 * just before the mutation does not stall behind the store lock for the rest
 * of its caller's recall budget. Returns the unsubscribe; call it when the
 * search settles.
 */
export function onQmdIndexMutationStart(fn: () => void): () => void {
  const listeners = getGlobalQmdState().indexMutationStartListeners;
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const QMD_READ_ONLY_COLLECTION_SUBCOMMANDS = new Set(["list", "show", "info", "status", "ls"]);

export function isLikelyWriteCommand(args: string[]): boolean {
  const cmd = getQmdCommandName(args);
  if (cmd === "update" || cmd === "embed" || cmd === "cleanup") return true;
  if (cmd !== "collection") return false;
  // `collection` is a subcommand family: `list`/`show` only read the index,
  // while `add`/`remove`/`exclude`/etc. mutate it.
  const sub = getQmdCollectionSubcommand(args);
  return sub === null || !QMD_READ_ONLY_COLLECTION_SUBCOMMANDS.has(sub);
}

function getQmdCollectionSubcommand(args: string[]): string | null {
  const name = getQmdCommandName(args);
  if (name !== "collection") return null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--index") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--index=")) continue;
    if (arg === name) {
      for (let j = i + 1; j < args.length; j += 1) {
        const next = args[j] ?? "";
        if (!next.startsWith("-")) return next;
      }
      return null;
    }
  }
  return null;
}

export function getQmdCommandName(args: string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--index") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--index=")) {
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return arg;
  }
  return "";
}

/**
 * Bracket a daemon search call with a mutation-start abort: the returned
 * `signal` aborts on the 0 -> 1 mutation transition or when any passed caller
 * signal fires; `aborted()` is true only when the mutation — not a caller
 * signal — caused the abort (callers check it before isCallerCancellation,
 * which matches ANY AbortError); `dispose()` unregisters the listener.
 */
export type QmdIndexMutationAbort = {
  signal: AbortSignal;
  aborted: () => boolean;
  dispose: () => void;
};

export function qmdIndexMutationAbort(...callers: (AbortSignal | undefined)[]): QmdIndexMutationAbort {
  const controller = new AbortController();
  const dispose = onQmdIndexMutationStart(() => controller.abort());
  const callerSignals = callers.filter((s): s is AbortSignal => s !== undefined);
  return {
    signal: AbortSignal.any([...callerSignals, controller.signal]),
    aborted: () => controller.signal.aborted && !callerSignals.some((s) => s.aborted),
    dispose,
  };
}
