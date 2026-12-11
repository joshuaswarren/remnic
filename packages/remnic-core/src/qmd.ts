import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { abortError, isAbortError, throwIfAborted } from "./abort-error.js";
import { log } from "./logger.js";
import { clearQmdResultCaches, getCachedQmdSearch, setCachedQmdSearch } from "./memory-cache.js";
import { QmdDaemonSession } from "./qmd-daemon-session.js";
import { createInflightJoiner } from "./qmd-mcp-cancel.js";
import {
  QMD_PROBE_RETRY_BACKOFF_MS,
  QMD_PROBE_TIMEOUT_MS,
  QMD_SUPPORTED_VERSION,
  type QmdProbeFailureKind,
  classifyProbeFailure,
  compareQmdVersions,
  getQmdPostInstallProbeTargets,
  parseQmdVersion,
  parseQmdVersionOutput,
  qmdVersionToString,
  resolveQmdCapabilities,
  shouldAutoUpgradeQmd,
  autoUpgradeInstallsStockPackage,
  versionAtLeast,
} from "./qmd-preflight.js";
import { EMPTY_QMD_STATUS, type QmdStatusReport, embedQmdFiles, fetchQmdStatus } from "./qmd-status.js";
import { parseOperationalHealth, qmdHealthResponseSchema, UNKNOWN_OPERATIONAL_HEALTH } from "./qmd-health-metadata.js";
import { type CommandChildProcess, launchProcess } from "./runtime/child-process.js";
import { mergeEnv } from "./runtime/env.js";
import {
  type SearchBackend,
  type SearchDegradation,
  type SearchExecutionOptions,
  type SearchQueryOptions,
  type OperationalSearchHealth,
  resolveEnsureCollectionArgs,
} from "./search/port.js";
import type { QmdSearchExplain, QmdSearchResult } from "./types.js";
// Re-export version-check / probe-preflight helpers (moved to qmd-preflight.ts,
// issue #1841) so existing imports from "./qmd.js" keep resolving.
export {
  compareQmdVersions,
  getQmdPostInstallProbeTargets,
  parseQmdVersion,
  parseQmdVersionOutput,
  QMD_SUPPORTED_VERSION,
  resolveQmdCapabilities,
  shouldAutoUpgradeQmd,
  autoUpgradeInstallsStockPackage,
  versionAtLeast,
};

export interface QmdClientOptions {
  slowLog?: { enabled: boolean; thresholdMs: number };
  updateTimeoutMs?: number;
  updateMinIntervalMs?: number;
  qmdPath?: string;
  daemonUrl?: string;
  qmdStrictPath?: boolean;
  daemonRecheckIntervalMs?: number;
  qmdSupportedVersion?: string;
  qmdAutoUpgradeEnabled?: boolean;
  qmdAutoUpgradeCheckIntervalMs?: number;
  qmdChunkStrategy?: QmdChunkStrategy;
  qmdCandidateLimit?: number;
  qmdQueryRerankEnabled?: boolean;
  qmdIndexName?: string;
  qmdForceCpu?: boolean;
  qmdGpuBackend?: "auto" | "metal" | "cuda" | "vulkan" | "false";
  qmdEmbedParallelism?: number;
  qmdEmbedModel?: string;
  qmdRerankModel?: string;
  qmdGenerateModel?: string;
  /** Daemon search plan; default "hybrid" preserves lex+vec+hyde. Issue #1335. */
  qmdSearchStrategy?: QmdSearchStrategy;
  /** Subprocess fallback command; default "query" keeps LLM expansion. Issue #1335. */
  qmdSubprocessStrategy?: QmdSubprocessStrategy;
  /** Override automatic qmd fallback probes; defaults to known install paths. */
  qmdFallbackPaths?: string[];
  /** Per-call daemon search timeout in ms; default 60000. Issue #1335/#3098. */
  qmdDaemonTimeoutMs?: number;
  /** Opt-in (#3752): cancel a model-backed daemon query at the slow mark and answer lex-only. */
  qmdDaemonSlowHybridHedgeEnabled?: boolean;
}

export type QmdVersionTuple = [number, number, number];
export type QmdChunkStrategy = "auto" | "regex";
export type QmdStructuredSearchType = "lex" | "vec" | "hyde";
/**
 * Daemon search plan. Issue #1335.
 * - "hybrid" → lex + vec + hyde (DEFAULT — full recall; runs an embedding pass
 *   plus a HyDE generate pass, which dominates latency on CPU-only models).
 * - "lex-vec" → lex + vec (drops the expensive HyDE generate leg).
 * - "lex" → lex only (BM25; fastest, no model inference).
 */
export type QmdSearchStrategy = "hybrid" | "lex-vec" | "lex";
/**
 * Subprocess fallback command (used only when the daemon is unavailable). Issue #1335.
 * - "query" → `qmd query` (DEFAULT — LLM query expansion + rerank; see CLAUDE.md
 *   gotcha #7, this is intentional and must remain the default).
 * - "search" → `qmd search` (BM25-only; fast, but no expansion/rerank).
 */
export type QmdSubprocessStrategy = "query" | "search";
export interface QmdStructuredSearch {
  type: QmdStructuredSearchType;
  query: string;
}

export interface QmdCapabilities {
  version: string | null;
  parsedVersion: QmdVersionTuple | null;
  stableSdk: boolean;
  unifiedSearch: boolean;
  getDocumentBody: boolean;
  maintenanceApi: boolean;
  legacySkillInstall: boolean;
  intentHints: boolean;
  explainTraces: boolean;
  candidateLimit: boolean;
  v2McpQueryTool: boolean;
  structuredSearches: boolean;
  queryRerankToggle: boolean;
  chunkStrategy: boolean;
  qmdBench: boolean;
  perCollectionModels: boolean;
  jsonLineNumbers: boolean;
  editorLinks: boolean;
  doctor: boolean;
  versionedSkills: boolean;
  absoluteSnippetLines: boolean;
  fullQueryOutput: boolean;
  forceCpu: boolean;
  gpuBackendOverride: boolean;
  embedParallelism: boolean;
  modelEnvConsistency: boolean;
  scopedEmbed: boolean;
  safeStatusDeviceProbe: boolean;
  mcpIndexSelection: boolean;
  outputFormatFlag: boolean;
}

export interface QmdVersionStatus {
  installedVersion: string | null;
  supportedVersion: string;
  supported: boolean;
  newerThanSupported: boolean;
  upgradeAvailable: boolean;
  capabilities: QmdCapabilities;
}

export interface QmdDoctorReport {
  available: boolean;
  skipped?: string;
  report?: unknown;
  raw?: string;
  error?: string;
}

export { parseQmdStatusOutput } from "./qmd-status.js";
export type { QmdStatusReport } from "./qmd-status.js";

const QMD_TIMEOUT_MS = 30_000;
// Daemon timeout for search calls. Keep under RECALL_TIMEOUT_MS (75s) so a slow
// daemon fails fast. Default only — override via `qmdDaemonTimeoutMs` (#1335/#3098).
// 60s covers multi-GB cold indexes that 8s missed; operators can still set 8s.
const QMD_DAEMON_TIMEOUT_MS = 60_000;
// Congestion degradation (#3476): when the daemon's embedding backend is
// saturated by outside work, every hybrid query waits on the same serialized
// resource. A query slower than this threshold marks the daemon congested…
const QMD_DAEMON_SLOW_QUERY_MS = 10_000;
// …and subsequent queries run lex-only (no embed legs) for this long.
const QMD_DAEMON_CONGESTION_WINDOW_MS = 60_000;
const QMD_UPDATE_BACKOFF_MS = 15 * 60 * 1000; // 15m
const QMD_EMBED_BACKOFF_MS = 60 * 60 * 1000; // 60m
// While a `qmd update`/`embed` subprocess mutates the index, even lex-only
// daemon searches can stall on the store lock. A caller's recall HTTP timeout
// (typically ~20s) cannot afford the full daemon timeout in that window, so
// contended searches get this smaller budget and degrade through the existing
// timeout path instead of timing out the whole request.
const QMD_CONTENDED_SEARCH_TIMEOUT_MS = 3_000;
const QMD_CLI_WARN_THROTTLE_MS = 15 * 60 * 1000; // 15m
const QMD_PACKAGE_NAME = "@tobilu/qmd";
const QMD_AUTO_UPGRADE_TIMEOUT_MS = 120_000;
const QMD_AUTO_UPGRADE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const QMD_STRUCTURED_HYDE_MAX_CHARS = 320;
const QMD_FALLBACK_PATHS = [
  path.join(os.homedir(), ".bun", "bin", "qmd"),
  "/usr/local/bin/qmd",
  "/opt/homebrew/bin/qmd",
];
const QMD_GLOBAL_STATE_KEY = "__openclawEngramQmdGlobalState";

type QmdGlobalState = {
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

type QmdRuntimeEnv = Record<string, string | undefined>;

function getGlobalQmdState(): QmdGlobalState {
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
function qmdIndexMutationStarted(): void {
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

function qmdIndexMutationEnded(): void {
  const state = getGlobalQmdState();
  state.indexMutationInFlight = Math.max(0, state.indexMutationInFlight - 1);
}

function qmdIndexMutationInFlight(): boolean {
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
function onQmdIndexMutationStart(fn: () => void): () => void {
  const listeners = getGlobalQmdState().indexMutationStartListeners;
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (
    err &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function isCallerCancellation(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isAbortError(err)) return true;
  if (err && typeof err === "object") {
    const code = "code" in err ? (err as { code?: unknown }).code : undefined;
    if (code === "ABORT_ERR" || code === "ERR_CANCELED") return true;
  }
  return false;
}

function isDaemonTimeoutError(err: unknown): boolean {
  return /timed out/i.test(errorMessage(err));
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError("operation aborted while waiting"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isSqliteBusyError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("database is locked") ||
    lower.includes("sqlite_busy") ||
    lower.includes("sqlite_busy_recovery") ||
    lower.includes("sqliterror: database is locked")
  );
}

function stripControlChars(s: string): string {
  // Remove ANSI escapes and other control characters that explode logs.
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f]/g, "");
}

function truncateForLog(s: string, max = 2000): string {
  const cleaned = stripControlChars(s);
  return cleaned.length > max ? cleaned.slice(0, max) + "…(truncated)" : cleaned;
}

function isVectorDimensionMismatchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /dimension mismatch/i.test(msg) ||
    (/vectors?_vec/i.test(msg) && /float\[\d+\]/i.test(msg)) ||
    (/embedding/i.test(msg) && /dimensions?/i.test(msg))
  );
}

function normalizeSearchOptions(options?: SearchQueryOptions): SearchQueryOptions | undefined {
  if (!options) return undefined;
  const intent = typeof options.intent === "string" ? options.intent.trim() : "";
  const normalized: SearchQueryOptions = {};
  if (intent.length > 0) {
    normalized.intent = intent;
  }
  if (options.explain === true) {
    normalized.explain = true;
  }
  if (options.rerank === false) {
    normalized.rerank = false;
  }
  if (options.chunkStrategy === "auto" || options.chunkStrategy === "regex") {
    normalized.chunkStrategy = options.chunkStrategy;
  }
  if (
    typeof options.candidateLimit === "number" &&
    Number.isFinite(options.candidateLimit) &&
    options.candidateLimit > 0
  ) {
    normalized.candidateLimit = Math.floor(options.candidateLimit);
  }
  const structuredSearches = normalizeStructuredSearches(options.structuredSearches);
  if (structuredSearches.length > 0) {
    normalized.structuredSearches = structuredSearches;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeStructuredSearches(value: unknown): QmdStructuredSearch[] {
  if (!Array.isArray(value)) return [];
  const normalized: QmdStructuredSearch[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as { type?: unknown; query?: unknown };
    const type = candidate.type;
    const query = typeof candidate.query === "string" ? candidate.query.trim() : "";
    if ((type === "lex" || type === "vec" || type === "hyde") && query.length > 0) {
      normalized.push({ type, query });
    }
    if (normalized.length >= 10) break;
  }
  return normalized;
}

function buildSyntheticHydeQuery(query: string, intent?: string): string {
  const base =
    intent && intent.trim().length > 0
      ? `A relevant Remnic memory for ${intent.trim()} would answer: ${query.trim()}`
      : `A relevant Remnic memory would answer: ${query.trim()}`;
  return base.length > QMD_STRUCTURED_HYDE_MAX_CHARS ? base.slice(0, QMD_STRUCTURED_HYDE_MAX_CHARS) : base;
}

/**
 * Build the structured sub-queries the daemon `query` tool runs in one request.
 *
 * The default `"hybrid"` plan (lex + vec + hyde) intentionally exercises QMD's
 * full RRF + rerank path for best recall. On CPU-only models the `hyde` leg
 * (1.7B generate + embed) dominates wall-clock — operators on constrained
 * hardware can trade recall for latency via `qmdSearchStrategy` (issue #1335)
 * without losing the default behavior. A per-call `structuredSearches` override
 * always wins so callers with stronger query-document structure stay in control.
 */
export function buildDefaultStructuredSearches(
  query: string,
  options?: SearchQueryOptions,
  strategy: QmdSearchStrategy = "hybrid"
): QmdStructuredSearch[] {
  const explicit = normalizeStructuredSearches(options?.structuredSearches);
  if (explicit.length > 0) return explicit;
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lex: QmdStructuredSearch = { type: "lex", query: trimmed };
  if (strategy === "lex") return [lex];
  const vec: QmdStructuredSearch = { type: "vec", query: trimmed };
  if (strategy === "lex-vec") return [lex, vec];
  return [lex, vec, { type: "hyde", query: buildSyntheticHydeQuery(trimmed, options?.intent) }];
}

function parseExplainScores(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scores = value.filter((entry): entry is number => typeof entry === "number");
  return scores.length > 0 ? scores : undefined;
}

export function parseQmdExplain(value: unknown): QmdSearchExplain | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const rrf =
    typeof candidate.rrf === "number"
      ? candidate.rrf
      : candidate.rrf &&
          typeof candidate.rrf === "object" &&
          typeof (candidate.rrf as Record<string, unknown>).totalScore === "number"
        ? ((candidate.rrf as Record<string, unknown>).totalScore as number)
        : undefined;
  const rrfObj =
    candidate.rrf && typeof candidate.rrf === "object" ? (candidate.rrf as Record<string, unknown>) : undefined;
  const parsed: QmdSearchExplain = {
    ftsScores: parseExplainScores(candidate.ftsScores),
    vectorScores: parseExplainScores(candidate.vectorScores),
    rrf,
    rrfRank: typeof rrfObj?.rank === "number" ? rrfObj.rank : undefined,
    rrfPositionScore: typeof rrfObj?.positionScore === "number" ? rrfObj.positionScore : undefined,
    rrfBaseScore: typeof rrfObj?.baseScore === "number" ? rrfObj.baseScore : undefined,
    rrfTopRankBonus: typeof rrfObj?.topRankBonus === "number" ? rrfObj.topRankBonus : undefined,
    rerankScore: typeof candidate.rerankScore === "number" ? candidate.rerankScore : undefined,
    blendedScore: typeof candidate.blendedScore === "number" ? candidate.blendedScore : undefined,
  };
  return Object.values(parsed).some((entry) => entry !== undefined) ? parsed : undefined;
}

class AsyncMutex {
  private locked = false;
  private queue: Array<{
    resolve: (release: () => void) => void;
    reject: (reason: Error) => void;
    signal?: AbortSignal;
    onAbort: () => void;
  }> = [];

  async runExclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(() => this.release());
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (release: () => void) => {
          signal?.removeEventListener("abort", waiter.onAbort);
          resolve(release);
        },
        reject: (reason: Error) => {
          signal?.removeEventListener("abort", waiter.onAbort);
          reject(reason);
        },
        signal,
        onAbort: () => {
          this.queue = this.queue.filter((entry) => entry !== waiter);
          reject(abortError("operation aborted while waiting for qmd mutex"));
        },
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private release(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      if (next.signal?.aborted) {
        next.reject(abortError("operation aborted while waiting for qmd mutex"));
        continue;
      }
      this.locked = true;
      next.resolve(() => this.release());
      return;
    }
    this.locked = false;
  }
}

const QMD_MUTEX = new AsyncMutex();

function runQmd(
  args: string[],
  timeoutMs: number = QMD_TIMEOUT_MS,
  qmdPath = "qmd",
  signal?: AbortSignal,
  runtimeEnv?: QmdRuntimeEnv
): Promise<{ stdout: string; stderr: string }> {
  // Serialize all qmd calls. This avoids SQLite lock contention when multiple
  // channels/agents trigger QMD operations at nearly the same time.
  return QMD_MUTEX.runExclusive(async () => {
    throwIfAborted(signal, `qmd ${args.join(" ")} aborted before start`);
    // Mark the mutation only once the caller actually holds the store lock:
    // counting queue time would degrade concurrent searches with no real
    // contention underneath them.
    const mutation = isLikelyWriteCommand(args);
    if (mutation) qmdIndexMutationStarted();
    try {
      const maxAttempts = mutation ? 3 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await runQmdOnce(args, timeoutMs, qmdPath, signal, runtimeEnv);
        } catch (err) {
          if (isAbortError(err)) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < maxAttempts && isSqliteBusyError(msg)) {
            // Another qmd call (or an external qmd process) currently holds the DB.
            // Back off briefly and retry.
            await sleepWithSignal(1500 * attempt, signal);
            continue;
          }
          throw err;
        }
      }
      // unreachable
      throw new Error("qmd command failed");
    } finally {
      if (mutation) qmdIndexMutationEnded();
    }
  }, signal);
}

const QMD_READ_ONLY_COLLECTION_SUBCOMMANDS = new Set(["list", "show", "info", "status", "ls"]);

function isLikelyWriteCommand(args: string[]): boolean {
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

function runQmdOnce(
  args: string[],
  timeoutMs: number,
  qmdPath: string,
  signal?: AbortSignal,
  runtimeEnv?: QmdRuntimeEnv
): Promise<{ stdout: string; stderr: string }> {
  const isVersionCheck = args.length === 1 && args[0] === "--version";
  return runCommandWithTimeout(qmdPath, args, {
    timeoutMs,
    signal,
    env: runtimeEnv,
    label: `qmd ${args.join(" ")}`,
    isSuccessExitCode: (code) => code === 0 || (isVersionCheck && code === 1),
  });
}

function runCommandWithTimeout(
  command: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    env?: QmdRuntimeEnv;
    label?: string;
    isSuccessExitCode?: (code: number | null) => boolean;
  }
): Promise<{ stdout: string; stderr: string }> {
  const label = options.label ?? `${command} ${args.join(" ")}`;
  const isSuccessExitCode = options.isSuccessExitCode ?? ((code: number | null) => code === 0);
  return new Promise((resolve, reject) => {
    throwIfAborted(options.signal, `${label} aborted before spawn`);
    const child = launchProcess(command, args, {
      env: mergeEnv({ NO_COLOR: "1", ...options.env }),
      stdio: ["ignore", "pipe", "pipe"],
      // POSIX: own process group so a timeout/abort kill can take down qmd's
      // grandchildren too (launcher scripts spawn workers that outlive the
      // launcher itself). Issue #2456. Windows ignores this option here —
      // kill falls back to a direct child.kill.
      detached: process.platform !== "win32",
    });
    if (!child.stdout || !child.stderr) {
      reject(new Error(`${label} failed to open stdio pipes`));
      return;
    }

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    // Bound captured output (#10689): `update`/`embed` children can emit
    // unbounded progress chatter inside the timeout window, and unbounded
    // string accumulation is a heap-growth vector. stderr keeps a diagnostic
    // TAIL — errors surface at the end of the stream. stdout is structured
    // for callers (search results reach JSON.parse), so a truncated stream
    // must never resolve: overflow kills the child and rejects.
    const STDERR_CAP = 1024 * 1024;
    const STDOUT_CAP = 8 * 1024 * 1024;

    const timer = setTimeout(() => {
      settled = true;
      cleanup();
      killBoundedChild(child);
      // Flag the deadline breach so classifyProbeFailure can tell a genuine
      // timeout from a non-zero-exit error whose message merely embeds stderr.
      reject(
        Object.assign(new Error(`${label} timed out after ${options.timeoutMs}ms`), {
          timedOut: true as const,
        })
      );
    }, options.timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      killBoundedChild(child);
      reject(abortError(`${label} aborted`));
    };
    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (data: Buffer) => {
      if (settled) return;
      stdoutBytes += data.length;
      if (stdoutBytes > STDOUT_CAP) {
        settled = true;
        clearTimeout(timer);
        cleanup();
        killBoundedChild(child);
        reject(
          Object.assign(new Error(`${label} exceeded ${STDOUT_CAP} bytes of stdout`), {
            stdoutCapExceeded: true as const,
          })
        );
        return;
      }
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      const next = stderr + data.toString();
      stderr = next.length > STDERR_CAP ? next.slice(next.length - STDERR_CAP) : next;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (isSuccessExitCode(code)) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${label} failed (code ${code}): ${truncateForLog(stderr || stdout)}`));
      }
    });
  });
}

function runProcessCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return runCommandWithTimeout(command, args, {
    timeoutMs,
    signal,
  });
}

// Kill a bounded subprocess and its descendants. On POSIX the child runs
// detached (own process group), so a negative-pid signal reaches the whole
// tree. Fall back to a direct kill on Windows, missing pid, or when the
// group is already gone. Never throws — callers use it on best-effort paths.
function killBoundedChild(child: CommandChildProcess): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Group already reaped or never became a leader — fall through.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited between the check and the kill.
  }
}

export { runCommandWithTimeout as runCommandWithTimeoutForTest };

/** Matches `#<hex-docid> <score>% <rest-of-line>` — rest is split in a second pass. */
const QMD_RESULT_LINE_RE = /^#([0-9a-fA-F]+)\s+(\d+)%\s+(.+)/;

/**
 * Splits `collection/path.ext - Title text` into path and title.
 * Non-greedy `.+?` finds the FIRST dot-extension (2+ alphabetic chars)
 * followed by ` - `, accepting any indexed file type while skipping
 * version-like segments (e.g. `v1.2` where `.2` is a single digit).
 */
const QMD_PATH_TITLE_RE = /^(.+?\.[a-zA-Z]{2,10})\s+-\s+(.*)$/;

function parseQmdMarkdownResultText(text: string, transport: QmdSearchResult["transport"]): QmdSearchResult[] {
  const results: QmdSearchResult[] = [];
  for (const line of text.split("\n")) {
    const m = QMD_RESULT_LINE_RE.exec(line.trim());
    if (!m) continue;
    const rest = m[3]; // "collection/path.md - Title with - dashes"
    // Find the path by looking for known file extensions followed by " - "
    const pathTitleSplit = QMD_PATH_TITLE_RE.exec(rest);
    if (!pathTitleSplit) continue;
    results.push({
      docid: m[1],
      path: pathTitleSplit[1] ?? "unknown",
      snippet: "",
      score: Number.parseInt(m[2], 10) / 100,
      transport,
    });
  }
  return results;
}

function parseMcpSearchResult(result: unknown, transport: QmdSearchResult["transport"] = "daemon"): QmdSearchResult[] {
  const resultObj = result as Record<string, unknown> | null;
  if (!resultObj) return [];
  const results: QmdSearchResult[] = [];
  const pushDocs = (docs: unknown[]) => {
    for (const doc of docs) {
      const d = doc as Record<string, unknown>;
      results.push({
        docid: typeof d.docid === "string" ? d.docid.replace(/^#/, "") : "",
        path:
          typeof d.file === "string"
            ? d.file
            : typeof d.path === "string"
              ? d.path
              : typeof d.docid === "string"
                ? d.docid.replace(/^#/, "")
                : "unknown",
        snippet: typeof d.snippet === "string" ? d.snippet : "",
        score: typeof d.score === "number" ? d.score : 0,
        line: typeof d.line === "number" && Number.isFinite(d.line) ? Math.max(1, Math.floor(d.line)) : undefined,
        explain: parseQmdExplain(d.explain),
        transport,
      });
    }
  };
  const topStructured = resultObj.structuredContent as Record<string, unknown> | undefined;
  const topDocs = topStructured?.results ?? topStructured?.documents;
  if (Array.isArray(topDocs)) pushDocs(topDocs);
  const content = resultObj.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const structured = item?.structuredContent;
      const docResults = structured?.results ?? structured?.documents;
      if (Array.isArray(docResults)) pushDocs(docResults);
      if (typeof item?.text === "string") {
        try {
          const parsed = JSON.parse(item.text);
          const textResults = parsed?.results ?? parsed?.documents;
          if (Array.isArray(textResults)) pushDocs(textResults);
        } catch {
          const existingKeys = new Set(results.map((r) => `${r.docid.toLowerCase()}|${r.path}`));
          const parsed = parseQmdMarkdownResultText(item.text, transport);
          for (const p of parsed) {
            const key = `${p.docid.toLowerCase()}|${p.path}`;
            if (!existingKeys.has(key)) {
              results.push(p);
              existingKeys.add(key);
            }
          }
        }
      }
    }
  }
  return results;
}

function parseQmdSearchStdout(
  stdout: string,
  transport: QmdSearchResult["transport"] = "subprocess"
): QmdSearchResult[] {
  const trimmedOut = stdout.trim();
  if (!trimmedOut || trimmedOut === "No results found.") return [];
  const parsed = JSON.parse(trimmedOut);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(
    (entry: Record<string, unknown>): QmdSearchResult => ({
      docid: (entry.docid as string) ?? "",
      path: (entry.file as string) ?? (entry.path as string) ?? (entry.docid as string) ?? "unknown",
      snippet: (entry.snippet as string) ?? "",
      score: typeof entry.score === "number" ? entry.score : 0,
      line:
        typeof entry.line === "number" && Number.isFinite(entry.line) ? Math.max(1, Math.floor(entry.line)) : undefined,
      explain: parseQmdExplain(entry.explain),
      transport,
    })
  );
}

type SharedDaemonSessionEntry = {
  refs: number;
  session: QmdDaemonSession;
};

const SHARED_DAEMON_SESSIONS = new Map<string, SharedDaemonSessionEntry>();

function stableRuntimeEnvKey(runtimeEnv: QmdRuntimeEnv): string {
  return JSON.stringify(
    Object.keys(runtimeEnv)
      .sort()
      .map((key) => [key, runtimeEnv[key]])
  );
}

function recordAutoUpgradeStatus(state: QmdGlobalState, targetKey: string, status: string): void {
  state.lastAutoUpgradeStatusByTarget[targetKey] = status;
  state.lastAutoUpgradeStatus = status;
}

function retainSharedDaemonSession(
  qmdPath: string,
  runtimeEnv: QmdRuntimeEnv = {},
  indexName?: string,
  cliVersion?: string | null
): QmdDaemonSession {
  const normalizedPath = qmdPath.trim() || "qmd";
  const normalizedIndex = indexName?.trim() || "";
  const normalizedVersion = cliVersion?.trim() || "";
  const sessionKey = `${normalizedPath}\0${normalizedIndex}\0${normalizedVersion}\0${stableRuntimeEnvKey(runtimeEnv)}`;
  const existing = SHARED_DAEMON_SESSIONS.get(sessionKey);
  if (existing) {
    existing.refs += 1;
    return existing.session;
  }

  const session = new QmdDaemonSession(normalizedPath, runtimeEnv, normalizedIndex || undefined);
  SHARED_DAEMON_SESSIONS.set(sessionKey, {
    refs: 1,
    session,
  });
  return session;
}

async function releaseSharedDaemonSession(session: QmdDaemonSession | null): Promise<void> {
  if (!session) return;

  for (const [qmdPath, entry] of SHARED_DAEMON_SESSIONS.entries()) {
    if (entry.session !== session) continue;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
      SHARED_DAEMON_SESSIONS.delete(qmdPath);
      await entry.session.close();
    }
    return;
  }
}

// Test-only seams (#1537): lifecycle tests assert the pool reaches zero after
// every holder disposes — the property the stop()-teardown fix restores.
export const sharedDaemonSessionCountForTest = (): number => SHARED_DAEMON_SESSIONS.size;
export { retainSharedDaemonSession as retainSharedDaemonSessionForTest };
export { releaseSharedDaemonSession as releaseSharedDaemonSessionForTest };

// Congestion deadlines keyed by the shared daemon session itself, so every
// QmdClient retaining the same session reads one window: a slow/timeout mark
// from any sibling gates them all (#3476).
const DAEMON_CONGESTED_UNTIL = new WeakMap<QmdDaemonSession, number>();

// In-flight slow-call markers (#3499): a hybrid/vector daemon call that is
// already past the slow-query threshold gates siblings on the same session
// even before its result opens the congestion window above. Handles carry the
// mocked-clock-friendly start time; the gate is a pure clock comparison.
type DaemonInflightHandle = { since: number };
/** What `watchDaemonCall` hands back: the settle that clears the handle. */
type DaemonInflightWatch = { settle: () => void };
const DAEMON_INFLIGHT_CALLS = new WeakMap<QmdDaemonSession, DaemonInflightHandle[]>();

// Test-only seam: congestion tests drive a stub session object directly.
export const daemonCongestionForTest = {
  get: (session: QmdDaemonSession): number => DAEMON_CONGESTED_UNTIL.get(session) ?? 0,
  set: (session: QmdDaemonSession, untilMs: number): void => {
    DAEMON_CONGESTED_UNTIL.set(session, untilMs);
  },
  inflightCalls: (session: QmdDaemonSession): number =>
    (DAEMON_INFLIGHT_CALLS.get(session) ?? []).length,
};

// The `query`/`search` MCP tools take this shape; the daemon serializes it verbatim.
type DaemonSearchToolArgs = {
  searches?: { type: string; query: string }[];
  query?: string;
  collections?: string[];
  collection?: string;
  limit: number;
  intent?: string;
  explain?: boolean;
  candidateLimit?: number;
  rerank?: boolean;
};

// ---------------------------------------------------------------------------
// QmdClient
// ---------------------------------------------------------------------------

export class QmdClient
  implements
    SearchBackend,
    Required<Pick<SearchBackend, "lastUpdateRanAtMs" | "lastUpdateFailedAtMs" | "resetUpdateThrottles" | "markUnavailable">>
{
  private available: boolean | null = null;
  private _lastUpdateFailAtMs: number | null = null;
  private lastEmbedFailAtMs: number | null = null;
  private lastUpdateRunAtMs: number | null = null;

  get lastUpdateFailedAtMs(): number | null {
    return this._lastUpdateFailAtMs;
  }

  get lastUpdateRanAtMs(): number | null {
    return this.lastUpdateRunAtMs;
  }

  resetUpdateThrottles(): void {
    this._lastUpdateFailAtMs = null;
    this.lastUpdateRunAtMs = null;
    this.lastEmbedFailAtMs = null;
    const gs = getGlobalQmdState();
    gs.lastGlobalUpdateRunAtMs = null;
    gs.lastGlobalUpdateFailAtMs = null;
    gs.lastGlobalEmbedRunAtMs = null;
    gs.lastGlobalEmbedFailAtMs = null;
    gs.lastEmbedByCollectionMs = {};
    gs.lastEmbedFailByCollectionMs = {};
  }

  private readonly updateTimeoutMs: number;
  private readonly updateMinIntervalMs: number;
  private readonly slowLog?: { enabled: boolean; thresholdMs: number };
  private readonly configuredQmdPath?: string;
  private readonly qmdSupportedVersion: string;
  private readonly qmdAutoUpgradeEnabled: boolean;
  private readonly qmdAutoUpgradeCheckIntervalMs: number;
  private readonly qmdChunkStrategy?: QmdChunkStrategy;
  private readonly qmdCandidateLimit?: number;
  private readonly qmdQueryRerankEnabled: boolean;
  private readonly qmdIndexName?: string;
  private readonly qmdSearchStrategy: QmdSearchStrategy;
  private readonly qmdSubprocessStrategy: QmdSubprocessStrategy;
  private readonly qmdFallbackPaths: string[];
  private readonly qmdStrictPath: boolean;
  private readonly daemonTimeoutMs: number;
  private daemonSlowHybridHedge = false;
  private readonly qmdRuntimeEnv: QmdRuntimeEnv;
  private qmdPathSource: "auto-path" | "auto-fallback" | "configured" = "auto-path";
  private cliVersion: string | null = null;
  private lastCliProbeError: string | null = null;
  private qmdCapabilities: QmdCapabilities = resolveQmdCapabilities(null);

  // Daemon mode fields
  private daemonSession: QmdDaemonSession | null = null;
  private daemonGeneration = 0;
  /** Identical in-flight search() calls share one daemon query. Cancel fires only when every waiter aborts. */
  private readonly daemonSearchJoiner = createInflightJoiner<{
    results: QmdSearchResult[];
    degraded: boolean;
  } | null>();
  private daemonAvailable = false;
  private daemonSessionPath: string | null = null;
  private lastDaemonCheckAtMs = 0;
  private readonly daemonEnabled: boolean;
  private readonly daemonRecheckIntervalMs: number;
  /** Consecutive transient daemon failures before invalidating the session. */
  private daemonTransientFailures = 0;
  private shouldDegradeDaemonSearch(): boolean {
    // An in-flight `qmd update`/`embed` subprocess holds index locks that
    // serialize the embedding/vector legs — run the cheap lex-only plan so a
    // recall stays fast through update churn (hourly summary / write bursts).
    if (qmdIndexMutationInFlight()) return true;
    const session = this.daemonSession;
    if (!session) return false;
    const now = performance.now();
    if (now < (DAEMON_CONGESTED_UNTIL.get(session) ?? 0)) return true;
    return (DAEMON_INFLIGHT_CALLS.get(session) ?? []).some(
      (call) => now - call.since >= this.daemonSlowQueryMs,
    );
  }

  /**
   * Daemon call budget for search-shaped requests. While an index-mutating
   * `qmd update`/`embed` subprocess is in flight, even lex-only calls can
   * stall on the store lock — clamp to a small budget in that window and let
   * the existing timeout path degrade instead of consuming a caller's recall
   * budget.
   */
  private searchDaemonTimeoutMs(): number {
    return qmdIndexMutationInFlight()
      ? Math.min(this.daemonTimeoutMs, QMD_CONTENDED_SEARCH_TIMEOUT_MS)
      : this.daemonTimeoutMs;
  }

  private daemonSlowQueryMs = QMD_DAEMON_SLOW_QUERY_MS;
  private daemonCongestionWindowMs = QMD_DAEMON_CONGESTION_WINDOW_MS;
  private static readonly DAEMON_MAX_TRANSIENT_FAILURES = 3;

  constructor(
    private readonly collection: string,
    private readonly maxResults: number,
    opts?: QmdClientOptions
  ) {
    this.slowLog = opts?.slowLog;
    this.updateTimeoutMs = opts?.updateTimeoutMs ?? 120_000;
    this.updateMinIntervalMs = Math.max(0, opts?.updateMinIntervalMs ?? 15 * 60_000);
    this.configuredQmdPath = opts?.qmdPath?.trim() ? opts.qmdPath.trim() : undefined;
    this.qmdSupportedVersion =
      parseQmdVersion(opts?.qmdSupportedVersion ?? null) !== null
        ? (opts?.qmdSupportedVersion ?? QMD_SUPPORTED_VERSION)
        : QMD_SUPPORTED_VERSION;
    this.qmdAutoUpgradeEnabled = opts?.qmdAutoUpgradeEnabled === true;
    this.qmdAutoUpgradeCheckIntervalMs = Math.max(
      60_000,
      Math.floor(opts?.qmdAutoUpgradeCheckIntervalMs ?? QMD_AUTO_UPGRADE_CHECK_INTERVAL_MS)
    );
    this.qmdChunkStrategy =
      opts?.qmdChunkStrategy === "auto" || opts?.qmdChunkStrategy === "regex" ? opts.qmdChunkStrategy : undefined;
    this.qmdCandidateLimit =
      typeof opts?.qmdCandidateLimit === "number" &&
      Number.isFinite(opts.qmdCandidateLimit) &&
      opts.qmdCandidateLimit > 0
        ? Math.floor(opts.qmdCandidateLimit)
        : undefined;
    this.qmdQueryRerankEnabled = opts?.qmdQueryRerankEnabled !== false;
    this.qmdIndexName = opts?.qmdIndexName?.trim() || undefined;
    this.qmdSearchStrategy =
      opts?.qmdSearchStrategy === "lex" || opts?.qmdSearchStrategy === "lex-vec" ? opts.qmdSearchStrategy : "hybrid";
    this.qmdSubprocessStrategy = opts?.qmdSubprocessStrategy === "search" ? "search" : "query";
    this.qmdFallbackPaths = opts?.qmdFallbackPaths
      ? opts.qmdFallbackPaths.map((candidate) => candidate.trim()).filter(Boolean)
      : QMD_FALLBACK_PATHS;
    this.qmdStrictPath = opts?.qmdStrictPath === true;
    this.daemonTimeoutMs =
      typeof opts?.qmdDaemonTimeoutMs === "number" && Number.isFinite(opts.qmdDaemonTimeoutMs)
        ? Math.max(1_000, Math.floor(opts.qmdDaemonTimeoutMs))
        : QMD_DAEMON_TIMEOUT_MS;
    this.daemonSlowHybridHedge = opts?.qmdDaemonSlowHybridHedgeEnabled === true;
    this.qmdRuntimeEnv = this.buildRuntimeEnv(opts);
    if (this.configuredQmdPath) {
      this.qmdPath = this.configuredQmdPath;
      this.qmdPathSource = "configured";
    }
    this.daemonEnabled = Boolean(opts?.daemonUrl);
    this.daemonRecheckIntervalMs = opts?.daemonRecheckIntervalMs ?? 15_000;
  }

  private qmdPath = "qmd";

  private buildRuntimeEnv(opts?: QmdClientOptions): QmdRuntimeEnv {
    const env: QmdRuntimeEnv = {};
    if (opts?.qmdForceCpu === true) {
      env.QMD_FORCE_CPU = "1";
    }
    if (opts?.qmdGpuBackend) {
      env.QMD_LLAMA_GPU = opts.qmdGpuBackend;
    }
    if (
      typeof opts?.qmdEmbedParallelism === "number" &&
      Number.isFinite(opts.qmdEmbedParallelism) &&
      opts.qmdEmbedParallelism > 0
    ) {
      env.QMD_EMBED_PARALLELISM = String(Math.min(8, Math.max(1, Math.floor(opts.qmdEmbedParallelism))));
    }
    if (opts?.qmdEmbedModel?.trim()) {
      env.QMD_EMBED_MODEL = opts.qmdEmbedModel.trim();
    }
    if (opts?.qmdRerankModel?.trim()) {
      env.QMD_RERANK_MODEL = opts.qmdRerankModel.trim();
    }
    if (opts?.qmdGenerateModel?.trim()) {
      env.QMD_GENERATE_MODEL = opts.qmdGenerateModel.trim();
    }
    return env;
  }

  async probe(execution?: SearchExecutionOptions): Promise<boolean> {
    if (execution?.signal?.aborted) return false;
    const cliOk = await this.probeCli({ signal: execution?.signal });
    if (execution?.signal?.aborted) return false;
    if (this.daemonEnabled) {
      await this.probeDaemon();
    }
    return cliOk || this.daemonAvailable;
  }

  async checkAvailability(execution?: SearchExecutionOptions): Promise<boolean> {
    const cliAvailable = await this.probeCli({
      allowAutoUpgrade: false,
      preserveStateOnFailure: true,
      signal: execution?.signal,
    });
    if (this.daemonAvailable && this.daemonSession?.isActive()) {
      return true;
    }
    if (this.daemonAvailable) {
      this.daemonAvailable = false;
      this.lastDaemonCheckAtMs = 0;
    }
    return cliAvailable;
  }

  private async probeDaemon(): Promise<boolean> {
    this.lastDaemonCheckAtMs = Date.now();
    const normalizedPath = this.qmdPath.trim() || "qmd";
    const daemonIndexName = this.qmdIndexName && this.qmdCapabilities.mcpIndexSelection ? this.qmdIndexName : undefined;
    const daemonSessionPath = `${normalizedPath}\0${daemonIndexName ?? ""}\0${this.cliVersion ?? ""}`;
    if (!this.daemonSession || this.daemonSessionPath !== daemonSessionPath) {
      this.daemonGeneration++;
      await releaseSharedDaemonSession(this.daemonSession);
      this.daemonSession = retainSharedDaemonSession(
        normalizedPath,
        this.qmdRuntimeEnv,
        daemonIndexName,
        this.cliVersion
      );
      this.daemonSessionPath = daemonSessionPath;
    }
    try {
      // Race start() against a short window: fail fast if still loading; the
      // underlying promise continues so the process is NOT killed.
      const PROBE_QUICK_TIMEOUT_MS = 3_000;
      const ok = await Promise.race([
        this.daemonSession.start(),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), PROBE_QUICK_TIMEOUT_MS)),
      ]);
      if (!ok) {
        const loading = this.daemonSession.isLoading();
        log.debug(
          `QMD daemon: stdio session not ready within ${PROBE_QUICK_TIMEOUT_MS}ms probe window${loading ? " (still loading)" : ""}`
        );
        this.daemonAvailable = false;
        return false;
      }
      log.info(`QMD daemon: stdio session active (collection=${this.collection})`);
      this.daemonAvailable = true;
      this.daemonTransientFailures = 0;
      return true;
    } catch (err) {
      log.debug(`QMD daemon: probe failed: ${err}`);
      this.daemonAvailable = false;
      return false;
    }
  }

  private runVersionProbe(qmdPath: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
    return runQmd(["--version"], QMD_PROBE_TIMEOUT_MS, qmdPath, signal, this.qmdRuntimeEnv);
  }

  private async probeCli(
    options: {
      allowAutoUpgrade?: boolean;
      preserveStateOnFailure?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<boolean> {
    const priorState =
      options.preserveStateOnFailure === true
        ? {
            available: this.available,
            qmdPath: this.qmdPath,
            qmdPathSource: this.qmdPathSource,
            cliVersion: this.cliVersion,
            lastCliProbeError: this.lastCliProbeError,
            qmdCapabilities: this.qmdCapabilities,
          }
        : null;
    const restorePriorState = (): void => {
      if (!priorState) return;
      this.available = priorState.available;
      this.qmdPath = priorState.qmdPath;
      this.qmdPathSource = priorState.qmdPathSource;
      this.cliVersion = priorState.cliVersion;
      this.lastCliProbeError = priorState.lastCliProbeError;
      this.qmdCapabilities = priorState.qmdCapabilities;
    };
    let configuredProbeFailure: string | null = null;
    const markProbeFailure = (err: unknown): void => {
      this.lastCliProbeError = err instanceof Error ? err.message : String(err);
    };
    const restoreConfiguredProbeFailure = (): void => {
      if (!this.configuredQmdPath || !configuredProbeFailure) return;
      this.qmdPath = this.configuredQmdPath;
      this.qmdPathSource = "configured";
      this.lastCliProbeError = configuredProbeFailure;
    };
    const recordProbeSuccess = async (
      result: { stdout: string; stderr: string },
      qmdPath: string,
      source: typeof this.qmdPathSource
    ): Promise<void> => {
      if (options.signal?.aborted) return;
      this.available = true;
      this.qmdPath = qmdPath;
      this.qmdPathSource = source;
      this.cliVersion = parseQmdVersionOutput(result.stdout, result.stderr);
      this.qmdCapabilities = resolveQmdCapabilities(this.cliVersion);
      this.lastCliProbeError = null;
      if (options.allowAutoUpgrade !== false && !options.signal?.aborted) {
        await this.maybeAutoUpgradeQmd(options.signal);
      }
    };

    if (this.configuredQmdPath) {
      const configuredPath = this.configuredQmdPath;
      // Retry only transient probes; ENOENT/EACCES is a hard misconfiguration (#1841).
      let failureKind: QmdProbeFailureKind = "other";
      let retries = 0;
      let callerCancelled = false;
      for (let attempt = 0; attempt <= QMD_PROBE_RETRY_BACKOFF_MS.length; attempt += 1) {
        try {
          const result = await this.runVersionProbe(configuredPath, options.signal);
          await recordProbeSuccess(result, configuredPath, "configured");
          return true;
        } catch (err) {
          markProbeFailure(err);
          configuredProbeFailure = this.lastCliProbeError;
          // Detect caller cancellation first — non-actionable noise (#1841).
          if (isCallerCancellation(err, options.signal)) {
            callerCancelled = true;
            break;
          }
          failureKind = classifyProbeFailure(err);
          // Never retry a hard misconfiguration (missing/not-executable) — only
          // transient slowness. (Caller cancellation is handled above.)
          if (failureKind === "transient" && attempt < QMD_PROBE_RETRY_BACKOFF_MS.length) {
            try {
              await sleepWithSignal(QMD_PROBE_RETRY_BACKOFF_MS[attempt] ?? 500, options.signal);
            } catch {
              // Aborted mid-backoff: caller cancelled — stop, emit no warning.
              callerCancelled = true;
              break;
            }
            retries += 1;
            continue;
          }
          break;
        }
      }
      // Distinct warnings for slow binary vs misconfiguration; suppress on caller cancellation (#1841).
      if (!callerCancelled) {
        if (failureKind === "transient") {
          this.logCliProbeWarning(
            `QMD: qmdPath ${configuredPath} version check timed out (host may be under load); retried ${retries} time${retries === 1 ? "" : "s"}`
          );
        } else if (failureKind === "missing") {
          this.logCliProbeWarning(
            `QMD: configured qmdPath not found or not executable (${configuredPath}): ${this.lastCliProbeError}`
          );
        } else {
          // Preserve the historical generic message for exit-code/other failures.
          this.logCliProbeWarning(`QMD: configured qmdPath failed (${configuredPath}): ${this.lastCliProbeError}`);
        }
      }
    }
    if (this.configuredQmdPath && this.qmdStrictPath) {
      if (priorState) {
        restorePriorState();
      } else {
        this.available = false;
        restoreConfiguredProbeFailure();
      }
      return false;
    }

    try {
      const result = await this.runVersionProbe("qmd", options.signal);
      await recordProbeSuccess(result, "qmd", "auto-path");
      return true;
    } catch (err) {
      markProbeFailure(err);
      for (const fallbackPath of this.qmdFallbackPaths) {
        try {
          const result = await this.runVersionProbe(fallbackPath, options.signal);
          await recordProbeSuccess(result, fallbackPath, "auto-fallback");
          log.info(`QMD: found at ${fallbackPath}`);
          return true;
        } catch (fallbackErr) {
          markProbeFailure(fallbackErr);
        }
      }
      if (priorState) {
        restorePriorState();
      } else {
        this.available = false;
        restoreConfiguredProbeFailure();
      }
      return false;
    }
  }

  private async maybeAutoUpgradeQmd(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.qmdAutoUpgradeEnabled) return;
    const state = getGlobalQmdState();
    const targetKey = this.autoUpgradeTargetKey();
    const now = Date.now();
    const lastCheckAtMs = state.lastAutoUpgradeCheckByTargetMs[targetKey];
    if (Number.isFinite(lastCheckAtMs) && now - lastCheckAtMs < this.qmdAutoUpgradeCheckIntervalMs) {
      return;
    }
    state.lastAutoUpgradeCheckByTargetMs[targetKey] = now;
    state.lastAutoUpgradeCheckAtMs = now;

    const installed = parseQmdVersion(this.cliVersion);
    const supported = parseQmdVersion(this.qmdSupportedVersion);
    if (!installed || !supported) {
      const status = `skipped: unable to parse installed=${this.cliVersion ?? "unknown"} supported=${this.qmdSupportedVersion}`;
      recordAutoUpgradeStatus(state, targetKey, status);
      log.warn(`QMD auto-upgrade skipped: ${status}`);
      return;
    }
    if (compareQmdVersions(installed, supported) >= 0) {
      recordAutoUpgradeStatus(
        state,
        targetKey,
        `current: installed=${qmdVersionToString(installed)} supported=${qmdVersionToString(supported)}`
      );
      return;
    }
    if (this.qmdPathSource === "configured") {
      const status = `skipped: configured qmdPath=${this.qmdPath}`;
      recordAutoUpgradeStatus(state, targetKey, status);
      log.warn(
        `QMD auto-upgrade skipped because qmdPath is explicitly configured (${this.qmdPath}); install ${QMD_PACKAGE_NAME}@${this.qmdSupportedVersion} manually for that path.`
      );
      return;
    }

    if (!autoUpgradeInstallsStockPackage(this.qmdSupportedVersion)) {
      const status = `skipped: ${this.qmdSupportedVersion} needs the pinned patched build, not stock npm`;
      recordAutoUpgradeStatus(state, targetKey, status);
      log.warn(
        `QMD auto-upgrade skipped: ${QMD_PACKAGE_NAME}@${this.qmdSupportedVersion} from npm lacks the patches Remnic needs and would migrate the index before a backup; follow docs/qmd-2.8.3.md.`
      );
      return;
    }

    if (signal?.aborted) return;
    const packageSpec = `${QMD_PACKAGE_NAME}@${this.qmdSupportedVersion}`;
    try {
      log.warn(
        `QMD auto-upgrade: installed=${qmdVersionToString(installed)} supported=${qmdVersionToString(supported)}; running npm install -g ${packageSpec}`
      );
      await runProcessCommand("npm", ["install", "-g", packageSpec], QMD_AUTO_UPGRADE_TIMEOUT_MS, signal);
      if (signal?.aborted) return;
      const postInstall = await this.probePostInstallQmdVersion(supported, signal);
      if (signal?.aborted) return;
      this.daemonGeneration++;
      this.qmdPath = postInstall.qmdPath;
      this.qmdPathSource = postInstall.source;
      this.cliVersion = postInstall.version;
      this.qmdCapabilities = resolveQmdCapabilities(this.cliVersion);
      await releaseSharedDaemonSession(this.daemonSession);
      this.daemonSession = null;
      this.daemonSessionPath = null;
      this.daemonAvailable = false;
      this.daemonTransientFailures = 0;
      const upgraded = parseQmdVersion(this.cliVersion);
      if (!upgraded || compareQmdVersions(upgraded, supported) < 0) {
        const status = `failed: post-install version=${this.cliVersion ?? "unknown"} target=${this.qmdSupportedVersion}`;
        recordAutoUpgradeStatus(state, targetKey, status);
        log.warn(`QMD auto-upgrade did not reach supported version: ${status}`);
        return;
      }
      recordAutoUpgradeStatus(
        state,
        targetKey,
        `upgraded: installed=${this.cliVersion ?? "unknown"} target=${this.qmdSupportedVersion}`
      );
    } catch (err) {
      if (signal?.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      recordAutoUpgradeStatus(state, targetKey, `failed: ${msg}`);
      log.warn(`QMD auto-upgrade failed: ${msg}`);
    }
  }

  private async probePostInstallQmdVersion(
    supported: QmdVersionTuple,
    signal?: AbortSignal,
  ): Promise<{
    qmdPath: string;
    source: "auto-path" | "auto-fallback";
    version: string | null;
  }> {
    let lastErr: unknown;
    let lastResult: { qmdPath: string; source: "auto-path" | "auto-fallback"; version: string | null } | null = null;
    for (const candidate of getQmdPostInstallProbeTargets(this.qmdPath, this.qmdPathSource)) {
      if (signal?.aborted) throw new Error("QMD auto-upgrade post-install probe aborted");
      try {
        const result = await runQmd(
          ["--version"],
          QMD_PROBE_TIMEOUT_MS,
          candidate.qmdPath,
          signal,
          this.qmdRuntimeEnv
        );
        const postInstall = {
          ...candidate,
          version: parseQmdVersionOutput(result.stdout, result.stderr),
        };
        lastResult = postInstall;
        const parsed = parseQmdVersion(postInstall.version);
        if (parsed && compareQmdVersions(parsed, supported) >= 0) {
          return postInstall;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastResult) return lastResult;
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private autoUpgradeTargetKey(): string {
    return JSON.stringify({
      path: this.qmdPath.trim() || "qmd",
      source: this.qmdPathSource,
      index: this.qmdIndexName ?? "",
      supportedVersion: this.qmdSupportedVersion,
      runtimeEnv: stableRuntimeEnvKey(this.qmdRuntimeEnv),
    });
  }

  private logCliProbeWarning(message: string): void {
    const state = getGlobalQmdState();
    const now = Date.now();
    const canWarn = state.lastCliWarnAtMs === null || now - state.lastCliWarnAtMs >= QMD_CLI_WARN_THROTTLE_MS;
    if (!canWarn) {
      log.debug(message);
      return;
    }
    state.lastCliWarnAtMs = now;
    if (this.daemonAvailable) {
      // Daemon mode is healthy; keep this as debug noise rather than warning.
      log.debug(message);
      return;
    }
    log.warn(message);
  }

  /** Re-probe daemon if it was down and recheck interval has elapsed. */
  private async maybeProbeDaemon(): Promise<void> {
    if (!this.daemonEnabled) return;
    // If daemon is marked healthy and session is active, nothing to do.
    if (this.daemonAvailable && this.daemonSession?.isActive()) return;
    // If recently checked and failed, respect the recheck interval.
    if (this.daemonAvailable === false) {
      const elapsed = Date.now() - this.lastDaemonCheckAtMs;
      if (elapsed < this.daemonRecheckIntervalMs) return;
    }
    this.daemonAvailable = false;
    await this.probeDaemon();
  }

  isAvailable(): boolean {
    return this.available === true || this.daemonAvailable;
  }

  markUnavailable(): void {
    this.available = false;
  }

  /** Debug string for troubleshooting availability issues. */
  debugStatus(): string {
    const cliPath = this.available ? this.qmdPath : (this.configuredQmdPath ?? "unavailable");
    const cliVersion = this.cliVersion ?? "unknown";
    const status = this.getVersionStatus();
    const enabledFeatures = Object.entries(status.capabilities)
      .filter(([key, value]) => key !== "version" && key !== "parsedVersion" && value === true)
      .map(([key]) => key)
      .join(",");
    const globalState = getGlobalQmdState();
    const autoUpgradeStatus =
      globalState.lastAutoUpgradeStatusByTarget[this.autoUpgradeTargetKey()] ?? globalState.lastAutoUpgradeStatus;
    const probeError = this.lastCliProbeError ? ` cliProbeError=${this.lastCliProbeError}` : "";
    return `cli=${this.available} daemon=${this.daemonAvailable} session=${!!this.daemonSession} cliPath=${cliPath} cliPathSource=${this.qmdPathSource} cliVersion=${cliVersion} supportedVersion=${status.supportedVersion} upgradeAvailable=${status.upgradeAvailable} qmdFeatures=${enabledFeatures || "none"}${autoUpgradeStatus ? ` autoUpgrade=${autoUpgradeStatus}` : ""}${probeError}`;
  }

  getVersionStatus(): QmdVersionStatus {
    const installed = parseQmdVersion(this.cliVersion);
    const supported = parseQmdVersion(this.qmdSupportedVersion) ?? parseQmdVersion(QMD_SUPPORTED_VERSION)!;
    const cmp = compareQmdVersions(installed, supported);
    return {
      installedVersion: this.cliVersion,
      supportedVersion: qmdVersionToString(supported),
      supported: installed !== null && cmp >= 0,
      newerThanSupported: installed !== null && cmp > 0,
      upgradeAvailable: installed !== null && cmp < 0,
      capabilities: this.qmdCapabilities,
    };
  }

  async doctor(): Promise<QmdDoctorReport> {
    if (!this.isAvailable()) {
      return { available: false, skipped: "qmd unavailable" };
    }
    if (!this.qmdCapabilities.doctor) {
      return {
        available: false,
        skipped: `qmd doctor requires qmd >=2.5.0; installed ${this.cliVersion ?? "unknown"}`,
      };
    }
    try {
      const { stdout } = await this.runQmdCommand(["doctor", "--json"], QMD_TIMEOUT_MS);
      const trimmed = stdout.trim();
      if (!trimmed) return { available: true, report: null };
      try {
        return { available: true, report: JSON.parse(trimmed) };
      } catch {
        return { available: true, raw: trimmed };
      }
    } catch (err) {
      return {
        available: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Passive process token for router awaits, including legacy capability absence. */
  operationalHealthIdentity(): object | null {
    return this.daemonEnabled && this.daemonAvailable
      ? this.daemonSession?.activeProcessIdentity() ?? null : null;
  }

  async readOperationalHealth(
    memoryDir: string,
    execution?: SearchExecutionOptions,
  ): Promise<OperationalSearchHealth | undefined> {
    if (execution?.signal?.aborted) return UNKNOWN_OPERATIONAL_HEALTH;
    const session = this.daemonSession;
    if (!this.daemonEnabled || !this.daemonAvailable || !session?.isActive()) return undefined;
    if (!this.getVersionStatus().supported) return UNKNOWN_OPERATIONAL_HEALTH;
    const processIdentity = session.activeProcessIdentity();
    const generation = this.daemonGeneration;
    const sessionPath = this.daemonSessionPath;
    const binary = this.qmdPath;
    const version = this.cliVersion;
    const index = this.qmdIndexName;
    const collection = this.collection;
    const selectedIndex = index && this.qmdCapabilities.mcpIndexSelection ? index : "";
    const expectedPath = `${binary.trim() || "qmd"}\0${selectedIndex.trim()}\0${version?.trim() ?? ""}`;
    const runtimeEnvKey = stableRuntimeEnvKey(this.qmdRuntimeEnv);
    const ownershipKey = `${expectedPath}\0${runtimeEnvKey}`;
    const owner = SHARED_DAEMON_SESSIONS.get(ownershipKey);
    if (sessionPath !== expectedPath || owner?.session !== session || owner.refs <= 0) {
      return UNKNOWN_OPERATIONAL_HEALTH;
    }
    const capabilities = this.qmdCapabilities;
    const beforeEnv = mergeEnv({ NO_COLOR: "1", ...this.qmdRuntimeEnv });
    const environmentKey = stableRuntimeEnvKey(beforeEnv);
    const beforeCwd = process.cwd();
    const deadline = performance.now() + 5_000;
    // The router rechecks this after its final storage await; never acquire a lease here.
    const isCurrent = () => {
      try {
        return !execution?.signal?.aborted && performance.now() < deadline &&
          processIdentity !== null && this.daemonGeneration === generation &&
          this.daemonSession === session && this.daemonAvailable &&
          session.activeProcessIdentity() === processIdentity &&
          this.daemonSessionPath === sessionPath && this.qmdPath === binary &&
          this.cliVersion === version && this.qmdCapabilities === capabilities &&
          this.qmdIndexName === index && this.collection === collection &&
          SHARED_DAEMON_SESSIONS.get(ownershipKey) === owner && owner.session === session && owner.refs > 0 &&
          stableRuntimeEnvKey(this.qmdRuntimeEnv) === runtimeEnvKey &&
          stableRuntimeEnvKey(mergeEnv({ NO_COLOR: "1", ...this.qmdRuntimeEnv })) === environmentKey &&
          process.cwd() === beforeCwd;
      } catch {
        return false;
      }
    };
    try {
      const capability = session.getHealthMetadataCapability();
      if (!isCurrent()) return UNKNOWN_OPERATIONAL_HEALTH;
      if (capability === "absent") return undefined;
      if (capability !== "available") return UNKNOWN_OPERATIONAL_HEALTH;
      const result = await session.callTool(
        "status", {}, Math.max(1, deadline - performance.now()), execution?.signal,
      );
      const snapshot = parseOperationalHealth(
        qmdHealthResponseSchema.safeParse(result).data, collection, memoryDir, beforeEnv,
        mergeEnv({ NO_COLOR: "1", ...this.qmdRuntimeEnv }), beforeCwd, process.cwd(),
      );
      return { ...(isCurrent() ? snapshot : UNKNOWN_OPERATIONAL_HEALTH), isCurrent };
    } catch {
      return { ...UNKNOWN_OPERATIONAL_HEALTH, isCurrent };
    }
  }

  /**
   * Query QMD collection status for embedding backlog metrics.
   * Runs `qmd status -c <collection>` and parses the text output.
   * Returns null fields when the command fails or output is unparseable.
   */
  async status(): Promise<QmdStatusReport> {
    if (!this.isAvailable()) {
      return { ...EMPTY_QMD_STATUS, error: "qmd unavailable" };
    }
    if (!this.qmdCapabilities.safeStatusDeviceProbe) {
      return { ...EMPTY_QMD_STATUS, error: "qmd status device probe is unsafe for this version" };
    }
    if (!this.getVersionStatus().supported) {
      return { ...EMPTY_QMD_STATUS, error: "qmd version is unsupported" };
    }
    return fetchQmdStatus((args, timeoutMs) => this.runQmdCommand(args, timeoutMs), this.collection, QMD_TIMEOUT_MS);
  }

  async collectionStatus(collection: string): Promise<Pick<QmdStatusReport, "totalFiles">> {
    if (!this.isAvailable() || !this.qmdCapabilities.safeStatusDeviceProbe) {
      return { totalFiles: null };
    }
    const report = await fetchQmdStatus(
      (args, timeoutMs) => this.runQmdCommand(args, timeoutMs),
      collection,
      QMD_TIMEOUT_MS
    );
    return { totalFiles: report.totalFiles };
  }

  isDaemonMode(): boolean {
    return this.daemonAvailable;
  }

  async dispose(): Promise<void> {
    this.daemonGeneration++;
    const session = this.daemonSession;
    this.daemonSession = null;
    this.daemonSessionPath = null;
    this.daemonAvailable = false;
    this.daemonTransientFailures = 0;
    await releaseSharedDaemonSession(session);
  }

  /**
   * Record a daemon search success — resets the transient failure counter.
   */
  private recordDaemonSuccess(): void {
    this.daemonTransientFailures = 0;
  }

  /**
   * Open the congestion window (#3476): while set, daemon searches run the
   * lex-only plan instead of lex+vec+hyde so a saturated embedding backend
   * cannot stall every recall stage serially.
   */
  private markDaemonCongested(durationMs: number, reason: "slow query" | "timeout"): void {
    if (this.daemonSession) {
      DAEMON_CONGESTED_UNTIL.set(this.daemonSession, performance.now() + this.daemonCongestionWindowMs);
    }
    log.info(
      `QMD daemon congested (${reason}, ${durationMs}ms): lex-only searches for ${this.daemonCongestionWindowMs}ms`
    );
  }

  /**
   * Watch one daemon call (#3499): register the call's start time on the
   * session so siblings see an in-flight slow call once it passes the
   * threshold. `settle` removes the handle on success, failure, and
   * cancellation; call it in a `finally`.
   */
  private watchDaemonCall(session: QmdDaemonSession): DaemonInflightWatch {
    const handle: DaemonInflightHandle & DaemonInflightWatch = {
      since: performance.now(),
      settle: () => {
        const live = DAEMON_INFLIGHT_CALLS.get(session);
        const index = live ? live.indexOf(handle) : -1;
        if (live && index >= 0) live.splice(index, 1);
      },
    };
    const calls = DAEMON_INFLIGHT_CALLS.get(session) ?? [];
    calls.push(handle);
    DAEMON_INFLIGHT_CALLS.set(session, calls);
    return handle;
  }

  /**
   * Handle a non-timeout, non-cancellation daemon error.
   * Tolerates up to DAEMON_MAX_TRANSIENT_FAILURES consecutive failures
   * before invalidating the session. This prevents a single transient
   * error from pushing all concurrent searches through the subprocess
   * mutex for the full recheck interval.
   */
  private handleDaemonTransientError(label: string, err: unknown, durationMs: number): void {
    // If daemon was already marked unavailable by a concurrent call, don't
    // increment further — the counter will reset on the next successful probe.
    if (!this.daemonAvailable) {
      log.debug(`QMD daemon ${label} failed after ${durationMs}ms (daemon already unavailable, ignoring): ${err}`);
      return;
    }
    this.daemonTransientFailures += 1;
    if (this.daemonTransientFailures >= QmdClient.DAEMON_MAX_TRANSIENT_FAILURES) {
      log.debug(
        `QMD daemon ${label} failed after ${durationMs}ms (${this.daemonTransientFailures} consecutive failures, invalidating): ${err}`
      );
      this.daemonSession?.invalidate();
      this.daemonAvailable = false;
      this.daemonTransientFailures = 0;
    } else {
      log.debug(
        `QMD daemon ${label} failed after ${durationMs}ms (transient ${this.daemonTransientFailures}/${QmdClient.DAEMON_MAX_TRANSIENT_FAILURES}): ${err}`
      );
    }
  }

  private async runQmdCommand(
    args: string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ stdout: string; stderr: string }> {
    const commandArgs =
      this.qmdIndexName && this.qmdCapabilities.mcpIndexSelection ? ["--index", this.qmdIndexName, ...args] : args;
    return runQmd(commandArgs, timeoutMs, this.qmdPath, signal, this.qmdRuntimeEnv);
  }

  private supportsIntentHints(): boolean {
    return this.qmdCapabilities.intentHints;
  }

  private supportsExplainTraces(): boolean {
    return this.qmdCapabilities.explainTraces;
  }

  private supportsCandidateLimit(): boolean {
    return this.qmdCapabilities.candidateLimit;
  }

  private supportsRerankToggle(): boolean {
    return this.qmdCapabilities.queryRerankToggle;
  }

  private supportsChunkStrategy(): boolean {
    return this.qmdCapabilities.chunkStrategy;
  }

  /**
   * QMD v2 (>= 2.0.0) uses a new MCP tool API:
   * - `search` and `vsearch` tools removed; only `query` tool exists
   * - `query` accepts `{ searches: [{ type, query }], collections?: string[] }`
   *   instead of `{ query: string, collection?: string }`
   * - `collection` (singular) → `collections` (plural array)
   */
  private isQmdV2(): boolean {
    return this.qmdCapabilities.v2McpQueryTool;
  }

  private resolveSearchOptions(options?: SearchQueryOptions): SearchQueryOptions | undefined {
    const normalized = normalizeSearchOptions(options);
    const withDefaults: SearchQueryOptions = { ...(normalized ?? {}) };
    if (this.qmdCandidateLimit !== undefined && withDefaults.candidateLimit === undefined) {
      withDefaults.candidateLimit = this.qmdCandidateLimit;
    }
    if (!this.qmdQueryRerankEnabled && withDefaults.rerank === undefined) {
      withDefaults.rerank = false;
    }
    if (this.qmdChunkStrategy && withDefaults.chunkStrategy === undefined) {
      withDefaults.chunkStrategy = this.qmdChunkStrategy;
    }
    const resolved: SearchQueryOptions = {};
    if (withDefaults.intent && this.supportsIntentHints()) {
      resolved.intent = withDefaults.intent;
    }
    if (withDefaults.explain === true && this.supportsExplainTraces()) {
      resolved.explain = true;
    }
    if (
      typeof withDefaults.candidateLimit === "number" &&
      withDefaults.candidateLimit > 0 &&
      this.supportsCandidateLimit()
    ) {
      resolved.candidateLimit = Math.floor(withDefaults.candidateLimit);
    }
    if (withDefaults.rerank === false && this.supportsRerankToggle()) {
      resolved.rerank = false;
    }
    if (withDefaults.chunkStrategy && this.supportsChunkStrategy()) {
      resolved.chunkStrategy = withDefaults.chunkStrategy;
    }
    if (this.qmdCapabilities.structuredSearches) {
      const structuredSearches = normalizeStructuredSearches(withDefaults.structuredSearches);
      if (structuredSearches.length > 0) {
        resolved.structuredSearches = structuredSearches;
      }
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  resolveSupportedSearchOptions(options?: SearchQueryOptions): SearchQueryOptions | undefined {
    return this.resolveSearchOptions(options);
  }

  private addResolvedSearchOptionsToArgs(args: string[], options?: SearchQueryOptions): void {
    if (options?.intent) {
      args.push("--intent", options.intent);
    }
    if (options?.explain === true) {
      args.push("--explain");
    }
    if (typeof options?.candidateLimit === "number" && options.candidateLimit > 0) {
      args.push("--candidate-limit", String(Math.floor(options.candidateLimit)));
    }
    if (options?.rerank === false) {
      args.push("--no-rerank");
    }
    if (options?.chunkStrategy) {
      args.push("--chunk-strategy", options.chunkStrategy);
    }
  }

  private addQmdJsonOutputArgs(args: string[]): void {
    if (this.qmdCapabilities.outputFormatFlag) {
      args.push("--format", "json");
    } else {
      args.push("--json");
    }
  }

  private addResolvedSearchOptionsToMcpArgs(args: Record<string, unknown>, options?: SearchQueryOptions): void {
    if (options?.intent) {
      args.intent = options.intent;
    }
    if (options?.explain === true) {
      args.explain = true;
    }
    if (typeof options?.candidateLimit === "number" && options.candidateLimit > 0) {
      args.candidateLimit = Math.floor(options.candidateLimit);
    }
    if (options?.rerank === false) {
      args.rerank = false;
    }
    // QMD MCP query does not expose chunkStrategy even though CLI/SDK
    // search and embed do. Keep chunk strategy on CLI/embed paths only.
  }

  private buildEmbedArgs(collection: string, force = false): string[] {
    const args = ["embed"];
    if (force) args.push("-f");
    args.push("-c", collection);
    if (this.qmdChunkStrategy && this.qmdCapabilities.chunkStrategy) {
      args.push("--chunk-strategy", this.qmdChunkStrategy);
    }
    return args;
  }

  async search(
    query: string,
    collection?: string,
    maxResults?: number,
    options?: SearchQueryOptions,
    execution?: SearchExecutionOptions
  ): Promise<QmdSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    await this.maybeProbeDaemon();
    if (!this.isAvailable()) {
      this.notifyDegradation(execution?.onDegradation, "backend_unavailable");
      return [];
    }

    const col = collection ?? this.collection;
    const n = maxResults ?? this.maxResults;
    const searchOptions = this.resolveSearchOptions(options);

    // Short-lived search result cache — avoids redundant daemon calls for
    // repeated queries within the same recall cycle (e.g., primary + hybrid
    // top-up, or conversation recall using the same collection).
    const optionsFingerprint = searchOptions ? JSON.stringify(searchOptions) : "";
    // Key must capture daemon/subprocess strategies to avoid cross-instance collisions (#1335).
    const strategyFingerprint = `${this.qmdSearchStrategy}:${this.qmdSubprocessStrategy}`;
    // Cache and join only calls with the same plan (#3476, #3499).
    const makeCacheKey = (planFingerprint: string) =>
      createHash("sha256")
        .update(`${strategyFingerprint}:${planFingerprint}:${col}:${n}:${optionsFingerprint}:${trimmed}`)
        .digest("hex");
    const degrade = this.daemonAvailable && this.shouldDegradeDaemonSearch();
    const cacheKey = makeCacheKey(degrade ? "deg" : "std");
    const cached = getCachedQmdSearch(cacheKey);
    if (cached) {
      // No degradation on cache hit by design (#1536): only trustworthy results are cached.
      log.debug(`QMD search cache hit (${cached.length} results)`);
      return cached as QmdSearchResult[];
    }

    // Try daemon first (bypasses QMD_MUTEX — daemon handles its own concurrency)
    if (this.daemonAvailable) {
      let outcome: { results: QmdSearchResult[]; degraded: boolean } | null;
      try {
        outcome = await this.daemonSearchJoiner.join(cacheKey, execution?.signal, (sharedSignal) =>
          this.searchViaDaemon(trimmed, col, n, searchOptions, sharedSignal, degrade)
        );
      } catch (err) {
        if (isCallerCancellation(err, execution?.signal)) {
          throw isAbortError(err) ? err : abortError("QMD daemon search aborted");
        }
        throw err;
      }
      // When the daemon is available, trust its outcome and skip the subprocess.
      // The subprocess runs `qmd query` (BM25 + LLM expansion) which hangs at
      // 99% CPU on large collections (75K+ files) making it strictly worse than
      // the daemon for this workload. Specifically:
      //   outcome !== null → daemon succeeded (even with 0 hits) → return as-is
      //   outcome === null → daemon timed-out or errored → still skip subprocess
      //                      because subprocess will also hang or timeout
      if (outcome !== null) {
        const { results, degraded } = outcome;
        if (results.length === 0) {
          log.debug("QMD daemon search returned 0 results; skipping subprocess");
        }
        setCachedQmdSearch(makeCacheKey(degraded ? "deg" : "std"), results);
        return results;
      }
      // Daemon timed out or had a transient error — skip subprocess for large
      // collections. Return empty rather than hanging the caller.
      log.warn("QMD daemon search timed out/failed; skipping subprocess (daemon-only mode)");
      this.notifyDegradation(execution?.onDegradation, "daemon_timeout");
      return [];
    }

    // If the daemon process is spawned but still loading (handshake not yet complete),
    // skip subprocess — it would add load and block under QMD_MUTEX without helping.
    // Return empty and let the next recheck cycle pick up the daemon once ready.
    if (this.daemonSession?.isLoading()) {
      log.debug("QMD search: daemon loading, skipping subprocess");
      this.notifyDegradation(execution?.onDegradation, "daemon_loading");
      return [];
    }

    // Subprocess fallback (only reached when daemon is unavailable and not loading)
    let subprocessDegraded = false;
    const subprocessResults = await this.searchViaSubprocess(
      trimmed,
      col,
      n,
      searchOptions,
      execution?.signal,
      (degradation) => {
        subprocessDegraded = true;
        this.notifyDegradation(execution?.onDegradation, degradation.code, degradation.detail);
      }
    );
    // Never cache a degraded empty result: a 60s TTL hit would serve the
    // failure as a genuine no-matches WITHOUT re-reporting the degradation
    // (codex review on #1544). Only trustworthy results are cacheable.
    if (!subprocessDegraded) {
      setCachedQmdSearch(cacheKey, subprocessResults);
    }
    return subprocessResults;
  }

  async searchGlobal(
    query: string,
    maxResults?: number,
    execution?: SearchExecutionOptions
  ): Promise<QmdSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    await this.maybeProbeDaemon();
    if (!this.isAvailable()) {
      this.notifyDegradation(execution?.onDegradation, "backend_unavailable");
      return [];
    }

    const n = maxResults ?? 6;
    const searchOptions = this.resolveSearchOptions();

    // Try daemon first
    if (this.daemonAvailable) {
      // Global search: no collection filter
      let outcome: { results: QmdSearchResult[]; degraded: boolean } | null;
      try {
        outcome = await this.searchViaDaemon(trimmed, undefined, n, searchOptions, execution?.signal);
      } catch (err) {
        if (isCallerCancellation(err, execution?.signal)) {
          throw isAbortError(err) ? err : abortError("QMD daemon global search aborted");
        }
        throw err;
      }
      // Same rationale as search() — trust daemon outcome, skip subprocess.
      if (outcome !== null) {
        if (outcome.results.length === 0) {
          log.debug("QMD daemon global search returned 0 results; skipping subprocess");
        }
        return outcome.results;
      }
      log.warn("QMD daemon global search timed out/failed; skipping subprocess (daemon-only mode)");
      this.notifyDegradation(execution?.onDegradation, "daemon_timeout");
      return [];
    }

    // If the daemon is spawned but still loading, skip subprocess — same as search().
    if (this.daemonSession?.isLoading()) {
      log.debug("QMD searchGlobal: daemon loading, skipping subprocess");
      this.notifyDegradation(execution?.onDegradation, "daemon_loading");
      return [];
    }

    // Subprocess fallback (only reached when daemon is unavailable and not loading)
    return this.searchGlobalViaSubprocess(trimmed, n, searchOptions, execution?.signal, execution?.onDegradation);
  }

  /**
   * BM25 keyword search (fast, ~0.3s). Uses `qmd search`.
   */
  async bm25Search(
    query: string,
    collection?: string,
    maxResults?: number,
    execution?: SearchExecutionOptions
  ): Promise<QmdSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    await this.maybeProbeDaemon();
    if (!this.isAvailable()) {
      this.notifyDegradation(execution?.onDegradation, "backend_unavailable");
      return [];
    }
    const col = collection ?? this.collection;
    const n = maxResults ?? this.maxResults;

    // Try daemon first — BM25 via daemon is much faster than subprocess.
    if (this.daemonAvailable && this.daemonSession) {
      let results: QmdSearchResult[] | null;
      try {
        results = await this.bm25SearchViaDaemon(trimmed, col, n, execution?.signal);
      } catch (err) {
        if (isCallerCancellation(err, execution?.signal)) {
          throw isAbortError(err) ? err : abortError("QMD daemon bm25 aborted");
        }
        throw err;
      }
      // When daemon is available, trust its outcome and skip subprocess (same
      // rationale as search() — subprocess hangs at 99% CPU on 75K+ files).
      if (results !== null) {
        if (results.length === 0) {
          log.debug("QMD daemon bm25 returned 0 results; skipping subprocess");
        }
        return results;
      }
      log.warn("QMD daemon bm25 timed out/failed; skipping subprocess (daemon-only mode)");
      this.notifyDegradation(execution?.onDegradation, "daemon_timeout");
      return [];
    }
    if (this.daemonSession?.isLoading()) {
      log.debug("QMD bm25: daemon loading, skipping subprocess");
      this.notifyDegradation(execution?.onDegradation, "daemon_loading");
      return [];
    }
    return this.bm25SearchViaSubprocess(trimmed, col, n, execution?.signal, execution?.onDegradation);
  }

  /**
   * Vector similarity search (~3-4s). Uses `qmd vsearch`.
   */
  async vectorSearch(
    query: string,
    collection?: string,
    maxResults?: number,
    execution?: SearchExecutionOptions
  ): Promise<QmdSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    await this.maybeProbeDaemon();
    if (!this.isAvailable()) {
      this.notifyDegradation(execution?.onDegradation, "backend_unavailable");
      return [];
    }
    const col = collection ?? this.collection;
    const n = maxResults ?? this.maxResults;

    // Try daemon first — keeps models warm, avoids cold subprocess loads.
    if (this.daemonAvailable && this.daemonSession) {
      let results: QmdSearchResult[] | null;
      try {
        results = await this.vsearchViaDaemon(trimmed, col, n, execution?.signal);
      } catch (err) {
        if (isCallerCancellation(err, execution?.signal)) {
          throw isAbortError(err) ? err : abortError("QMD daemon vsearch aborted");
        }
        throw err;
      }
      // When daemon is available, trust its outcome and skip subprocess (same
      // rationale as search() — subprocess hangs at 99% CPU on 75K+ files).
      if (results !== null) {
        if (results.length === 0) {
          log.debug("QMD daemon vsearch returned 0 results; skipping subprocess");
        }
        return results;
      }
      log.warn("QMD daemon vsearch timed out/failed; skipping subprocess (daemon-only mode)");
      this.notifyDegradation(execution?.onDegradation, "daemon_timeout");
      return [];
    }
    if (this.daemonSession?.isLoading()) {
      log.debug("QMD vsearch: daemon loading, skipping subprocess");
      this.notifyDegradation(execution?.onDegradation, "daemon_loading");
      return [];
    }
    return this.vsearchViaSubprocess(trimmed, col, n, execution?.signal, execution?.onDegradation);
  }

  /**
   * Hybrid search: runs BM25 + vector in parallel, merges/dedupes by path
   * keeping the best score and first non-empty snippet.
   */
  async hybridSearch(
    query: string,
    collection?: string,
    maxResults?: number,
    execution?: SearchExecutionOptions
  ): Promise<QmdSearchResult[]> {
    const n = maxResults ?? this.maxResults;
    const trimmed = query.trim();
    if (!trimmed) return [];

    const [bm25Results, vectorResults] = await Promise.all([
      this.bm25Search(trimmed, collection, n, execution),
      this.vectorSearch(trimmed, collection, n, execution),
    ]);

    // Merge by path, keeping best score
    const merged = new Map<string, QmdSearchResult>();
    for (const r of [...bm25Results, ...vectorResults]) {
      const key = r.path || r.docid;
      const existing = merged.get(key);
      if (!existing || r.score > existing.score) {
        merged.set(key, {
          ...r,
          snippet: r.snippet || existing?.snippet || "",
        });
      }
    }

    // Sort by score descending, take top N
    return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, n);
  }

  private async searchViaDaemon(
    query: string,
    collection: string | undefined,
    maxResults: number,
    options?: SearchQueryOptions,
    signal?: AbortSignal,
    degrade = this.shouldDegradeDaemonSearch(),
  ): Promise<{ results: QmdSearchResult[]; degraded: boolean } | null> {
    if (!this.daemonSession || !this.daemonAvailable) return null;

    // Keep the collection scope when falling back to lexical search.
    if (degrade) {
      const degraded = await this.bm25SearchViaDaemon(query, collection, maxResults, signal, options);
      return degraded === null ? null : { results: degraded, degraded: true };
    }

    const startedAtMs = performance.now();
    const v2 = this.isQmdV2();
    let watch: DaemonInflightWatch | undefined;
    try {
      let args: Record<string, unknown>;
      let usesModels = true; // The v1 tool chooses its own search legs.
      if (v2) {
        // QMD v2: query tool expects { searches: [...], collections?: [...] }
        // The MCP tool is structured-only in 2.x; use lex+vec+hyde by default
        // to exercise QMD's RRF + rerank path and let callers override when
        // they have stronger query-document structure. Operators on CPU-only
        // models can downgrade the plan via qmdSearchStrategy (issue #1335).
        const searches = buildDefaultStructuredSearches(query, options, this.qmdSearchStrategy);
        args = { searches, limit: maxResults };
        if (collection) {
          args.collections = [collection];
        }
        this.addResolvedSearchOptionsToMcpArgs(args, options);
        usesModels = args.rerank !== false || searches.some(({ type }) => type !== "lex");
      } else {
        // QMD v1: query tool accepts { query, collection?, limit }
        args = { query, limit: maxResults };
        if (collection) {
          args.collection = collection;
        }
        this.addResolvedSearchOptionsToMcpArgs(args, options);
      }

      if (usesModels) watch = this.watchDaemonCall(this.daemonSession);
      // Opt-in hedge (#3752): a model-backed query still running at the
      // slow-query mark is cancelled there and answered with the lex-only plan,
      // so a busy embedding/rerank backend cannot hold recall up to the daemon
      // timeout. Off by default: a slow hybrid query is normal on CPU-only
      // models, and BM25-only trade-offs stay opt-in (issue #1335).
      let hedged = false;
      const hybridAbort = new AbortController();
      // A model-backed query dispatched just before an index mutation stalls
      // behind the store lock for the rest of its caller budget — abort it on
      // the 0 -> 1 mutation transition and answer with the lex-only plan,
      // mirroring the opt-in slow-query hedge above.
      const mutationAbort = new AbortController();
      const removeMutationListener = usesModels
        ? onQmdIndexMutationStart(() => mutationAbort.abort())
        : undefined;
      const hedgeTimer = usesModels && this.daemonSlowHybridHedge
        ? setTimeout(() => {
            hedged = true;
            hybridAbort.abort();
          }, this.daemonSlowQueryMs)
        : undefined;
      let result: unknown;
      try {
        result = await this.daemonSession.callTool(
          "query",
          args,
          this.searchDaemonTimeoutMs(),
          signal
            ? AbortSignal.any([signal, hybridAbort.signal, mutationAbort.signal])
            : AbortSignal.any([hybridAbort.signal, mutationAbort.signal]),
        );
      } catch (err) {
        if ((!hedged && !mutationAbort.signal.aborted) || signal?.aborted) throw err;
        this.markDaemonCongested(performance.now() - startedAtMs, "slow query");
        const lex = await this.bm25SearchViaDaemon(query, collection, maxResults, signal, options);
        return lex === null ? null : { results: lex, degraded: true };
      } finally {
        clearTimeout(hedgeTimer);
        removeMutationListener?.();
      }
      const durationMs = performance.now() - startedAtMs;

      if (this.slowLog?.enabled && durationMs >= this.slowLog.thresholdMs) {
        log.warn(
          `SLOW QMD daemon query: durationMs=${durationMs} collection=${collection ?? "global"} maxResults=${maxResults} queryChars=${query.length} v2=${v2}`
        );
      }

      const results = parseMcpSearchResult(result, "daemon");

      if (durationMs >= this.daemonSlowQueryMs) {
        this.markDaemonCongested(durationMs, "slow query");
      }

      log.debug(`QMD daemon search: ${results.length} results in ${durationMs}ms (v2=${v2})`);
      this.recordDaemonSuccess();
      return { results, degraded: false };
    } catch (err) {
      const durationMs = performance.now() - startedAtMs;
      if (isCallerCancellation(err, signal)) {
        // A call cancelled after the slow-query mark (e.g. a namespace leg
        // deadline) is itself congestion evidence — the daemon really did
        // stall. An explicit cancel of a fast call still skips the mark.
        if (durationMs >= this.daemonSlowQueryMs) {
          this.markDaemonCongested(durationMs, "slow query");
        }
        log.debug(`QMD daemon search aborted/cancelled after ${durationMs}ms`);
        throw isAbortError(err) ? err : abortError("QMD daemon search aborted");
      }
      // Timeout: don't invalidate session — daemon is still running, just slow.
      if (isDaemonTimeoutError(err)) {
        this.markDaemonCongested(durationMs, "timeout");
        log.debug(`QMD daemon search timed out after ${durationMs}ms, falling back to subprocess`);
        return null;
      }
      // Transient error: tolerate a few before invalidating.
      this.handleDaemonTransientError("search", err, durationMs);
      return null;
    } finally {
      watch?.settle();
    }
  }

  private async bm25SearchViaDaemon(
    query: string,
    collection: string | undefined,
    maxResults: number,
    signal?: AbortSignal,
    options?: SearchQueryOptions
  ): Promise<QmdSearchResult[] | null> {
    if (!this.daemonSession || !this.daemonAvailable) return null;

    const startedAtMs = performance.now();
    const v2 = this.isQmdV2();
    try {
      let result: unknown;
      if (v2) {
        // QMD v2: no `search` tool — use `query` with lex-only sub-queries:
        // the caller's explicit lex entries, else the outer query. No
        // `collections` arg means a global (all-collections) search.
        const explicitLex = normalizeStructuredSearches(options?.structuredSearches).filter(
          ({ type }) => type === "lex",
        );
        const args: DaemonSearchToolArgs = {
          searches: explicitLex.length > 0 ? explicitLex : [{ type: "lex", query }],
          limit: maxResults,
        };
        if (collection) {
          args.collections = [collection];
        }
        // A lex-only plan never pays the remote rerank leg — congestion or
        // dedicated bm25 alike. Forward supported options, then force it off.
        this.addResolvedSearchOptionsToMcpArgs(args, options);
        args.rerank = false;
        result = await this.daemonSession.callTool("query", args, this.searchDaemonTimeoutMs(), signal);
      } else {
        // QMD v1: dedicated `search` tool for BM25
        const args: DaemonSearchToolArgs = { query, limit: maxResults };
        if (collection) {
          args.collection = collection;
        }
        result = await this.daemonSession.callTool("search", args, this.searchDaemonTimeoutMs(), signal);
      }
      const durationMs = performance.now() - startedAtMs;
      const results = parseMcpSearchResult(result);
      log.debug(`QMD daemon bm25: ${results.length} results in ${durationMs}ms (v2=${v2})`);
      this.recordDaemonSuccess();
      return results;
    } catch (err) {
      const durationMs = performance.now() - startedAtMs;
      if (isCallerCancellation(err, signal)) {
        log.debug(`QMD daemon bm25 aborted/cancelled after ${durationMs}ms`);
        throw isAbortError(err) ? err : abortError("QMD daemon bm25 aborted");
      }
      if (isDaemonTimeoutError(err)) {
        log.debug(`QMD daemon bm25 timed out after ${durationMs}ms, falling back to subprocess`);
        return null;
      }
      this.handleDaemonTransientError("bm25", err, durationMs);
      return null;
    }
  }

  private async vsearchViaDaemon(
    query: string,
    collection: string,
    maxResults: number,
    signal?: AbortSignal
  ): Promise<QmdSearchResult[] | null> {
    if (!this.daemonSession || !this.daemonAvailable) return null;

    // Use lexical search here too so vector callers skip embedding.
    if (this.shouldDegradeDaemonSearch()) {
      return this.bm25SearchViaDaemon(query, collection, maxResults, signal);
    }

    const startedAtMs = performance.now();
    const v2 = this.isQmdV2();
    const watch = this.watchDaemonCall(this.daemonSession);
    try {
      let result: unknown;
      if (v2) {
        // QMD v2: no `vsearch` tool — use `query` with vec-only sub-query
        result = await this.daemonSession.callTool(
          "query",
          {
            searches: [{ type: "vec", query }],
            collections: [collection],
            limit: maxResults,
          },
          this.searchDaemonTimeoutMs(),
          signal
        );
      } else {
        // QMD v1: dedicated `vsearch` tool for vector search
        result = await this.daemonSession.callTool(
          "vsearch",
          { query, limit: maxResults, collection },
          this.searchDaemonTimeoutMs(),
          signal
        );
      }
      const durationMs = performance.now() - startedAtMs;
      const results = parseMcpSearchResult(result);
      if (durationMs >= this.daemonSlowQueryMs) {
        this.markDaemonCongested(durationMs, "slow query");
      }
      log.debug(`QMD daemon vsearch: ${results.length} results in ${durationMs}ms (v2=${v2})`);
      this.recordDaemonSuccess();
      return results;
    } catch (err) {
      const durationMs = performance.now() - startedAtMs;
      if (isCallerCancellation(err, signal)) {
        if (durationMs >= this.daemonSlowQueryMs) {
          this.markDaemonCongested(durationMs, "slow query");
        }
        log.debug(`QMD daemon vsearch aborted/cancelled after ${durationMs}ms`);
        throw isAbortError(err) ? err : abortError("QMD daemon vsearch aborted");
      }
      if (isDaemonTimeoutError(err)) {
        this.markDaemonCongested(durationMs, "timeout");
        log.debug(`QMD daemon vsearch timed out after ${durationMs}ms, falling back to subprocess`);
        return null;
      }
      this.handleDaemonTransientError("vsearch", err, durationMs);
      return null;
    } finally {
      watch.settle();
    }
  }

  /**
   * Report a backend degradation to the caller's observer (#1536): an empty
   * result caused by unavailability/loading/timeout is otherwise
   * indistinguishable from "no matches" (CLAUDE.md rule 34). Observer
   * failures are swallowed — observability must never break search.
   */
  private notifyDegradation(
    onDegradation: SearchExecutionOptions["onDegradation"],
    code: SearchDegradation["code"],
    detail?: string
  ): void {
    if (!onDegradation) return;
    try {
      onDegradation({ backend: "qmd", code, ...(detail !== undefined ? { detail } : {}) });
    } catch (err) {
      log.debug(`QMD degradation observer threw: ${err}`);
    }
  }

  /**
   * Condense an error into a degradation `detail` string that is safe to
   * serialize on LastRecallSnapshot and expose via last-recall MCP/HTTP
   * surfaces (cursor review on #1544): first line only, path-like tokens
   * redacted (absolute, home-rooted, and Windows drive paths can leak
   * usernames and filesystem layout), capped at 160 chars. The unredacted
   * error still reaches operators via the warn log at the failure site.
   */
  private degradationDetail(err: unknown, sensitive?: string[]): string {
    let message = String(err instanceof Error ? err.message : err);
    // Strip known-sensitive strings BEFORE any line-splitting: runQmdCommand
    // error labels embed the full command line including the raw recall
    // query, and a multi-line query would otherwise leave its first-line
    // prefix behind after the first-line cut (codex round-6 P1 on #1544).
    // Whole values first, then their individual line fragments so truncated
    // embeddings cannot leak partial prompt text either.
    for (const value of sensitive ?? []) {
      if (typeof value !== "string" || value.length === 0) continue;
      message = message.split(value).join("<query>");
      for (const fragment of value.split("\n")) {
        const trimmed = fragment.trim();
        if (trimmed.length >= 4) {
          message = message.split(trimmed).join("<query>");
        }
      }
    }
    const firstLine = message.split("\n")[0] ?? "";
    const redacted = firstLine.replace(/(?:~|\/|[A-Za-z]:\\)[^\s'"`]+/g, "<path>");
    return redacted.length > 160 ? `${redacted.slice(0, 159)}…` : redacted;
  }

  private async searchViaSubprocess(
    query: string,
    collection: string,
    maxResults: number,
    options?: SearchQueryOptions,
    signal?: AbortSignal,
    onDegradation?: SearchExecutionOptions["onDegradation"]
  ): Promise<QmdSearchResult[]> {
    if (this.available === false) return [];

    // INTENTIONAL — DO NOT change the default command from `query` to `search`.
    // `qmd query` performs LLM query expansion + reranking that Remnic depends on
    // (Remnic's own reranking is disabled because `qmd query` handles it). This is
    // CLAUDE.md gotcha #7. On very large collections `qmd query` can be slow/hang
    // (issue #1335), so operators may opt into BM25-only `qmd search` by setting
    // `qmdSubprocessStrategy: "search"` — but that trades away expansion + rerank,
    // so it stays opt-in and the default remains `query`.
    // A subprocess search would first queue on QMD_MUTEX behind the running
    // index mutation (up to the mutation's long timeout) and then still read
    // through the contended store — degrade fast instead of parking the call.
    if (qmdIndexMutationInFlight()) {
      this.notifyDegradation(onDegradation, "backend_unavailable", "qmd index mutation in flight");
      return [];
    }
    if (this.qmdSubprocessStrategy === "search") {
      return this.bm25SearchViaSubprocess(query, collection, maxResults, signal, onDegradation);
    }

    const startedAtMs = Date.now();
    try {
      const args = ["query", query, "-c", collection];
      this.addQmdJsonOutputArgs(args);
      args.push("-n", String(maxResults));
      this.addResolvedSearchOptionsToArgs(args, options);
      const { stdout } = await this.runQmdCommand(args, QMD_TIMEOUT_MS, signal);
      const durationMs = Date.now() - startedAtMs;
      if (this.slowLog?.enabled && durationMs >= this.slowLog.thresholdMs) {
        log.warn(
          `SLOW QMD query: durationMs=${durationMs} collection=${collection} maxResults=${maxResults} queryChars=${query.length}`
        );
      }

      return parseQmdSearchStdout(stdout, "subprocess");
    } catch (err) {
      if (isCallerCancellation(err, signal)) {
        throw isAbortError(err) ? err : abortError("QMD subprocess search aborted");
      }
      // Sanitized in the LOG too: the raw error label embeds the argv,
      // which includes the user's recall query (codex round-5 P1 on #1544).
      const detail = this.degradationDetail(err, [query]);
      log.warn(`QMD subprocess search failed (returning empty): ${detail}`);
      this.notifyDegradation(onDegradation, "subprocess_error", detail);
      return [];
    }
  }

  private async bm25SearchViaSubprocess(
    query: string,
    collection: string,
    maxResults: number,
    signal?: AbortSignal,
    onDegradation?: SearchExecutionOptions["onDegradation"]
  ): Promise<QmdSearchResult[]> {
    if (this.available === false) return [];
    // A subprocess search would first queue on QMD_MUTEX behind the running
    // index mutation (up to the mutation's long timeout) and then still read
    // through the contended store — degrade fast instead of parking the call.
    if (qmdIndexMutationInFlight()) {
      this.notifyDegradation(onDegradation, "backend_unavailable", "qmd index mutation in flight");
      return [];
    }
    const startedAtMs = Date.now();
    try {
      const args = ["search", query, "-c", collection];
      this.addQmdJsonOutputArgs(args);
      args.push("-n", String(maxResults));
      const { stdout } = await this.runQmdCommand(args, QMD_TIMEOUT_MS, signal);
      log.debug(`QMD bm25: ${Date.now() - startedAtMs}ms`);
      return parseQmdSearchStdout(stdout);
    } catch (err) {
      if (isCallerCancellation(err, signal)) {
        throw isAbortError(err) ? err : abortError("QMD subprocess bm25 aborted");
      }
      const detail = this.degradationDetail(err, [query]);
      log.warn(`QMD bm25 subprocess search failed (returning empty): ${detail}`);
      this.notifyDegradation(onDegradation, "subprocess_error", detail);
      return [];
    }
  }

  private async vsearchViaSubprocess(
    query: string,
    collection: string,
    maxResults: number,
    signal?: AbortSignal,
    onDegradation?: SearchExecutionOptions["onDegradation"]
  ): Promise<QmdSearchResult[]> {
    if (this.available === false) return [];
    // A subprocess search would first queue on QMD_MUTEX behind the running
    // index mutation (up to the mutation's long timeout) and then still read
    // through the contended store — degrade fast instead of parking the call.
    if (qmdIndexMutationInFlight()) {
      this.notifyDegradation(onDegradation, "backend_unavailable", "qmd index mutation in flight");
      return [];
    }
    const startedAtMs = Date.now();
    try {
      const { stdout } = await this.runQmdCommand(
        ["vsearch", query, "-c", collection, "--json", "-n", String(maxResults)],
        QMD_TIMEOUT_MS,
        signal
      );
      log.debug(`QMD vsearch: ${Date.now() - startedAtMs}ms`);
      return parseQmdSearchStdout(stdout);
    } catch (err) {
      if (isCallerCancellation(err, signal)) {
        throw isAbortError(err) ? err : abortError("QMD subprocess vsearch aborted");
      }
      const detail = this.degradationDetail(err, [query]);
      log.warn(`QMD vsearch subprocess failed (returning empty): ${detail}`);
      this.notifyDegradation(onDegradation, "subprocess_error", detail);
      return [];
    }
  }

  private async searchGlobalViaSubprocess(
    query: string,
    maxResults: number,
    options?: SearchQueryOptions,
    signal?: AbortSignal,
    onDegradation?: SearchExecutionOptions["onDegradation"]
  ): Promise<QmdSearchResult[]> {
    if (this.available === false) return [];
    // A subprocess search would first queue on QMD_MUTEX behind the running
    // index mutation (up to the mutation's long timeout) and then still read
    // through the contended store — degrade fast instead of parking the call.
    if (qmdIndexMutationInFlight()) {
      this.notifyDegradation(onDegradation, "backend_unavailable", "qmd index mutation in flight");
      return [];
    }

    const startedAtMs = Date.now();
    try {
      // Mirror searchViaSubprocess: default `qmd query` keeps LLM expansion +
      // rerank (gotcha #7); `qmdSubprocessStrategy: "search"` opts into BM25-only
      // `qmd search` for both scoped AND global recall so the gate stays uniform
      // across every subprocess path (gotcha #39). Issue #1335.
      const bm25 = this.qmdSubprocessStrategy === "search";
      const args = bm25 ? ["search", query] : ["query", query];
      this.addQmdJsonOutputArgs(args);
      args.push("-n", String(maxResults));
      // BM25 `qmd search` takes no expansion/rerank options — only forward them
      // for the `query` command.
      if (!bm25) {
        this.addResolvedSearchOptionsToArgs(args, options);
      }
      const { stdout } = await this.runQmdCommand(args, QMD_TIMEOUT_MS, signal);
      const durationMs = Date.now() - startedAtMs;
      if (this.slowLog?.enabled && durationMs >= this.slowLog.thresholdMs) {
        log.warn(
          `SLOW QMD global ${bm25 ? "search" : "query"}: durationMs=${durationMs} maxResults=${maxResults} queryChars=${query.length}`
        );
      }

      return parseQmdSearchStdout(stdout);
    } catch (err) {
      if (isCallerCancellation(err, signal)) {
        throw isAbortError(err) ? err : abortError("QMD subprocess global search aborted");
      }
      const detail = this.degradationDetail(err, [query]);
      log.warn(`QMD global subprocess search failed (returning empty): ${detail}`);
      this.notifyDegradation(onDegradation, "subprocess_error", detail);
      return [];
    }
  }

  async update(execution?: SearchExecutionOptions): Promise<void> {
    await this.runUpdateForCollection(this.collection, { perCollectionThrottle: false }, execution?.signal);
  }

  async updateStrict(execution?: SearchExecutionOptions): Promise<void> {
    await this.runUpdateForCollection(
      this.collection,
      { perCollectionThrottle: false, strict: true },
      execution?.signal
    );
  }

  async updateCollection(collection: string, execution?: SearchExecutionOptions): Promise<void> {
    await this.runUpdateForCollection(collection, { perCollectionThrottle: true }, execution?.signal);
  }

  async updateCollectionStrict(collection: string, execution?: SearchExecutionOptions): Promise<void> {
    await this.runUpdateForCollection(
      collection,
      { perCollectionThrottle: true, strict: true, force: true },
      execution?.signal
    );
  }

  updatesAllCollections(): boolean {
    return true;
  }

  private async runUpdateForCollection(
    collection: string,
    options: { perCollectionThrottle: boolean; strict?: boolean; force?: boolean },
    signal?: AbortSignal
  ): Promise<void> {
    if (this.available === false) {
      if (options.strict) {
        throw new Error("QMD unavailable");
      }
      return;
    }
    const name = collection.trim();
    if (!name) {
      if (options.strict) {
        throw new Error("QMD collection name is required");
      }
      return;
    }
    const globalState = getGlobalQmdState();
    const now = Date.now();
    if (!options.force && options.perCollectionThrottle) {
      if (globalState.lastGlobalUpdateFailAtMs && now - globalState.lastGlobalUpdateFailAtMs < QMD_UPDATE_BACKOFF_MS) {
        log.debug("QMD update: suppressed by global failure backoff");
        if (options.strict) throw new Error("QMD update skipped by global failure backoff");
        return;
      }
      const lastCollectionRun = globalState.lastUpdateByCollectionMs[name];
      if (Number.isFinite(lastCollectionRun) && now - lastCollectionRun < this.updateMinIntervalMs) {
        log.debug(`QMD update: suppressed by per-collection min-interval gate (${name})`);
        if (options.strict) throw new Error("QMD update skipped by per-collection min-interval gate");
        return;
      }
      const lastCollectionFail = globalState.lastUpdateFailByCollectionMs[name];
      if (Number.isFinite(lastCollectionFail) && now - lastCollectionFail < QMD_UPDATE_BACKOFF_MS) {
        log.debug(`QMD update: suppressed by per-collection failure backoff (${name})`);
        if (options.strict) throw new Error("QMD update skipped by per-collection failure backoff");
        return;
      }
    } else if (!options.force) {
      if (this.lastUpdateRunAtMs && now - this.lastUpdateRunAtMs < this.updateMinIntervalMs) {
        log.debug("QMD update: suppressed due to min-interval gate");
        if (options.strict) throw new Error("QMD update skipped by min-interval gate");
        return;
      }
      if (this._lastUpdateFailAtMs && now - this._lastUpdateFailAtMs < QMD_UPDATE_BACKOFF_MS) {
        log.debug("QMD update: suppressed due to recent failures (backoff)");
        if (options.strict) throw new Error("QMD update skipped by recent failure backoff");
        return;
      }
      if (globalState.lastGlobalUpdateRunAtMs && now - globalState.lastGlobalUpdateRunAtMs < this.updateMinIntervalMs) {
        log.debug("QMD update: suppressed by global min-interval gate");
        if (options.strict) throw new Error("QMD update skipped by global min-interval gate");
        return;
      }
      if (globalState.lastGlobalUpdateFailAtMs && now - globalState.lastGlobalUpdateFailAtMs < QMD_UPDATE_BACKOFF_MS) {
        log.debug("QMD update: suppressed by global failure backoff");
        if (options.strict) throw new Error("QMD update skipped by global failure backoff");
        return;
      }
    }
    try {
      if (!globalState.warnedGlobalUpdateBehavior) {
        globalState.warnedGlobalUpdateBehavior = true;
        log.warn(
          "QMD update runs globally across collections in current CLI versions; Engram now rate-limits update calls to reduce gateway load."
        );
      }
      const startedAtMs = Date.now();
      await this.runQmdCommand(["update", "-c", name], this.updateTimeoutMs, signal);
      const durationMs = Date.now() - startedAtMs;
      if (this.slowLog?.enabled && durationMs >= this.slowLog.thresholdMs) {
        log.warn(`SLOW QMD update: durationMs=${durationMs}`);
      }
      const at = Date.now();
      if (options.perCollectionThrottle) {
        globalState.lastUpdateByCollectionMs[name] = at;
        globalState.lastGlobalUpdateRunAtMs = at;
      } else {
        this.lastUpdateRunAtMs = at;
        globalState.lastGlobalUpdateRunAtMs = at;
      }
      // A successful index refresh makes newly-persisted facts searchable, so
      // any cached pre-refresh QMD search/recall bundle is now stale. Clear the
      // global QMD result caches here, at the single success point EVERY update
      // path funnels through (direct calls, wearable/OpenClaw sync reindex, and
      // the namespace router's per-backend update), so no caller can forget and
      // serve a stale bundle past the refresh (#1904, Codex/Cursor).
      clearQmdResultCaches();
      log.debug(`QMD update completed for collection=${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Another qmd process holds the index. Arming the 15-minute failure
      // backoff would make the next converge attempt fail even after the lock
      // is gone. A real index failure still backs off.
      if (!/database is locked|SQLITE_BUSY/i.test(msg)) {
        const at = Date.now();
        if (options.perCollectionThrottle) {
          globalState.lastUpdateFailByCollectionMs[name] = at;
          globalState.lastGlobalUpdateFailAtMs = at;
        } else {
          this._lastUpdateFailAtMs = at;
          globalState.lastGlobalUpdateFailAtMs = at;
        }
      }
      log.warn(`QMD update failed for collection ${name}: ${msg}`);
      if (options.strict) {
        throw err;
      }
    }
  }

  async embed(): Promise<void> {
    await this.runEmbedForCollection(this.collection, { perCollectionThrottle: false });
  }

  async embedStrict(): Promise<void> {
    await this.runEmbedForCollection(this.collection, { perCollectionThrottle: false, strict: true });
  }

  async embedCollection(collection: string): Promise<void> {
    await this.runEmbedForCollection(collection, { perCollectionThrottle: true });
  }

  async embedCollectionStrict(collection: string): Promise<void> {
    await this.runEmbedForCollection(collection, { perCollectionThrottle: true, strict: true });
  }

  /** Trigger a collection-level embed for fresh writes (debounced by prioritized-embed). */
  async embedFiles(filePaths: string[]): Promise<boolean> {
    if (this.available === false || filePaths.length === 0) {
      return false;
    }
    const result = await embedQmdFiles(
      (args, timeoutMs) => this.runQmdCommand(args, timeoutMs),
      this.collection,
      filePaths,
      300_000,
      this.buildEmbedArgs(this.collection)
    );
    if (result.ok) clearQmdResultCaches();
    return result.ok;
  }

  private async runEmbedForCollection(
    collection: string,
    options: { perCollectionThrottle: boolean; strict?: boolean }
  ): Promise<void> {
    if (this.available === false) {
      if (options.strict) throw new Error("QMD unavailable");
      return;
    }
    const name = collection.trim();
    if (!name) {
      if (options.strict) throw new Error("QMD collection name is required");
      return;
    }
    const globalState = getGlobalQmdState();
    const now = Date.now();
    if (options.perCollectionThrottle) {
      if (globalState.lastGlobalEmbedFailAtMs && now - globalState.lastGlobalEmbedFailAtMs < QMD_EMBED_BACKOFF_MS) {
        log.debug(`QMD embed: suppressed by global failure backoff (${name})`);
        if (options.strict) throw new Error("QMD embed skipped by global failure backoff");
        return;
      }
      const lastCollectionRun = globalState.lastEmbedByCollectionMs[name];
      if (Number.isFinite(lastCollectionRun) && now - lastCollectionRun < this.updateMinIntervalMs) {
        log.debug(`QMD embed: suppressed by per-collection min-interval gate (${name})`);
        if (options.strict) throw new Error("QMD embed skipped by per-collection min-interval gate");
        return;
      }
      const lastCollectionFail = globalState.lastEmbedFailByCollectionMs[name];
      if (Number.isFinite(lastCollectionFail) && now - lastCollectionFail < QMD_EMBED_BACKOFF_MS) {
        log.debug(`QMD embed: suppressed by per-collection failure backoff (${name})`);
        if (options.strict) throw new Error("QMD embed skipped by per-collection failure backoff");
        return;
      }
    } else {
      if (this.lastEmbedFailAtMs && now - this.lastEmbedFailAtMs < QMD_EMBED_BACKOFF_MS) {
        log.debug("QMD embed: suppressed due to recent failures (backoff)");
        if (options.strict) throw new Error("QMD embed skipped by recent failure backoff");
        return;
      }
      if (globalState.lastGlobalEmbedRunAtMs && now - globalState.lastGlobalEmbedRunAtMs < this.updateMinIntervalMs) {
        log.debug("QMD embed: suppressed by global min-interval gate");
        if (options.strict) throw new Error("QMD embed skipped by global min-interval gate");
        return;
      }
      if (globalState.lastGlobalEmbedFailAtMs && now - globalState.lastGlobalEmbedFailAtMs < QMD_EMBED_BACKOFF_MS) {
        log.debug("QMD embed: suppressed by global failure backoff");
        if (options.strict) throw new Error("QMD embed skipped by global failure backoff");
        return;
      }
    }
    try {
      const startedAtMs = Date.now();
      await this.runQmdCommand(this.buildEmbedArgs(name), 300_000);
      const durationMs = Date.now() - startedAtMs;
      if (this.slowLog?.enabled && durationMs >= this.slowLog.thresholdMs) {
        log.warn(`SLOW QMD embed: durationMs=${durationMs}`);
      }
      const at = Date.now();
      if (options.perCollectionThrottle) {
        globalState.lastEmbedByCollectionMs[name] = at;
      }
      globalState.lastGlobalEmbedRunAtMs = at;
      // A successful embed changes vector searchability, so cached pre-embed
      // bundles may now be stale. Clear at this single success point (#1904).
      clearQmdResultCaches();
      log.debug(`QMD embed completed for collection=${name}`);
    } catch (err) {
      let failure: unknown = err;
      if (isVectorDimensionMismatchError(err)) {
        try {
          log.warn(`QMD embed for collection ${name} hit a vector dimension mismatch; retrying with force re-embed`);
          await this.runQmdCommand(this.buildEmbedArgs(name, true), 300_000);
          const recoveredAt = Date.now();
          if (options.perCollectionThrottle) {
            globalState.lastEmbedByCollectionMs[name] = recoveredAt;
            delete globalState.lastEmbedFailByCollectionMs[name];
          } else {
            this.lastEmbedFailAtMs = null;
          }
          globalState.lastGlobalEmbedRunAtMs = recoveredAt;
          globalState.lastGlobalEmbedFailAtMs = null;
          // Recovery also changed vector searchability — clear cached bundles.
          clearQmdResultCaches();
          log.warn(`QMD embed for collection ${name} recovered by forcing a full vector rebuild`);
          return;
        } catch (retryErr) {
          failure = retryErr;
          const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          log.warn(`QMD force re-embed failed for collection ${name}: ${retryMsg}`);
        }
      }
      const at = Date.now();
      if (options.perCollectionThrottle) {
        globalState.lastEmbedFailByCollectionMs[name] = at;
      } else {
        this.lastEmbedFailAtMs = at;
      }
      globalState.lastGlobalEmbedFailAtMs = at;
      const msg = failure instanceof Error ? failure.message : String(failure);
      log.warn(`QMD embed failed for collection ${name}: ${msg}`);
      if (options.strict) {
        throw failure;
      }
    }
  }

  supportsAdditionalCollections(): boolean {
    return true;
  }

  async collectionRoot(collection: string, execution?: SearchExecutionOptions): Promise<string | null> {
    const { stdout } = await this.runQmdCommand(
      ["collection", "show", collection],
      QMD_TIMEOUT_MS,
      execution?.signal
    );
    const match = stdout.match(/^\s*Path:\s*(.+?)\s*$/m);
    return match?.[1]?.trim() || null;
  }

  async excludeCollectionFromGlobalSearch(collection: string, execution?: SearchExecutionOptions): Promise<void> {
    await this.runQmdCommand(["collection", "exclude", collection], QMD_TIMEOUT_MS, execution?.signal);
  }

  async deleteCollection(collection: string, execution?: SearchExecutionOptions): Promise<boolean> {
    if (collection === this.collection) {
      throw new Error("Refusing to delete the primary QMD collection");
    }
    await this.runQmdCommand(["collection", "remove", collection], QMD_TIMEOUT_MS, execution?.signal);
    return true;
  }

  async checkCollection(
    collectionOrExecution?: string | SearchExecutionOptions,
    execution?: SearchExecutionOptions
  ): Promise<"present" | "missing" | "unknown" | "skipped"> {
    const { collection, execution: effectiveExecution } = resolveEnsureCollectionArgs(collectionOrExecution, execution);
    if (this.available === false && !this.daemonAvailable) return "unknown";
    // If only daemon is available (no CLI), skip collection check
    if (this.available === false) return "skipped";
    const targetCollection = collection ?? this.collection;
    try {
      const { stdout } = await this.runQmdCommand(["collection", "list"], QMD_TIMEOUT_MS, effectiveExecution?.signal);
      // Parse text output: "openclaw-engram (qmd://openclaw-engram/)"
      const collectionRegex = new RegExp(`^${escapeRegExp(targetCollection)}\\s+\\(qmd://`, "m");
      if (collectionRegex.test(stdout)) {
        return "present";
      }
      return "missing";
    } catch (err) {
      // Treat command/probe failures as unknown so callers do not disable features
      // permanently after a transient CLI or daemon hiccup.
      log.debug(
        `QMD collection check unavailable for "${targetCollection}" (will not disable features): ${err instanceof Error ? err.message : String(err)}`
      );
      return "unknown";
    }
  }

  async ensureCollection(
    memoryDir: string,
    collectionOrExecution?: string | SearchExecutionOptions,
    execution?: SearchExecutionOptions
  ): Promise<"present" | "missing" | "unknown" | "skipped"> {
    const { collection, execution: effectiveExecution } = resolveEnsureCollectionArgs(collectionOrExecution, execution);
    const targetCollection = collection ?? this.collection;
    const collectionState = await this.checkCollection(targetCollection, effectiveExecution);
    if (collectionState !== "missing") return collectionState;

    try {
      await this.runQmdCommand(
        ["collection", "add", memoryDir, "--name", targetCollection],
        QMD_TIMEOUT_MS,
        effectiveExecution?.signal
      );
      log.info(`QMD collection "${targetCollection}" auto-created at ${memoryDir}`);
      return "present";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isCallerCancellation(err, effectiveExecution?.signal)) {
        log.debug(
          `QMD collection auto-create for "${targetCollection}" was cancelled; keeping collection state unknown`
        );
        return "unknown";
      }
      const postCreateState = await this.checkCollection(targetCollection, effectiveExecution);
      if (postCreateState === "present") {
        log.info(`QMD collection "${targetCollection}" is present after auto-create failure; continuing`);
        return "present";
      }
      if (/\balready exists\b|\bexists already\b/i.test(msg)) {
        log.info(`QMD collection "${targetCollection}" already exists after concurrent auto-create; continuing`);
        return "present";
      }
      if (postCreateState !== "missing") return postCreateState;
      log.warn(`QMD collection "${targetCollection}" not found and auto-create failed: ${msg}`);
      return "missing";
    }
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
