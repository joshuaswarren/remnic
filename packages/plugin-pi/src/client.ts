import { createHash, randomUUID } from "node:crypto";
import packageJson from "../package.json" with { type: "json" };

import type { GitContext } from "@remnic/core/coding/git-context";

import type { RemnicPiConfig } from "./config.js";

export interface RecallResponse {
  context?: string;
  results?: Array<{ id?: string; content?: string; score?: number; category?: string }>;
  count?: number;
  storageCorpusVersionsAtRecallStart?: Array<{ namespace: string; version: number | null }>;
}

export interface ObserveMessagePart {
  ordinal?: number;
  kind: "text" | "tool_call" | "tool_result" | "patch" | "file_read" | "file_write" | "step_start" | "step_finish" | "snapshot" | "retry";
  payload: Record<string, unknown>;
  toolName?: string | null;
  filePath?: string | null;
  createdAt?: string | null;
}

export interface ObserveMessage {
  role: "user" | "assistant";
  content: string;
  sourceFormat?: "pi";
  rawContent?: unknown;
  parts?: ObserveMessagePart[];
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface RecordOutcomeBody {
  memoryId: string;
  outcome: "success" | "failure";
  reason?: string;
  lesson?: string;
  sessionKey?: string;
  namespace?: string;
}

interface RecordFeedbackBody {
  memoryId: string;
  vote: "up" | "down";
  note?: string;
  sessionKey?: string;
  namespace?: string;
}

export interface RequestOptions {
  timeoutMs?: number;
  /** Optional caller abort signal (e.g. shared breaker trip). */
  signal?: AbortSignal;
  /** Transient-retry budget for connection-level failures (socket close, ECONNRESET). */
  maxRetries?: number;
  /**
   * Per-request writer-principal override, used by outbox replay to preserve
   * the queued writer's identity when a different process drains the entry.
   * Falls back to `config.principal` when unset.
   */
  principal?: string;
}

/** Response of `POST /engram/v1/coding-context` — acknowledged or empty body. */
export interface SetCodingContextResponse {
  ok?: boolean;
}

export interface ObserveOptions extends RequestOptions {
  /** Soft cap on a single observe POST body in bytes; oversize batches are chunked. */
  maxBytes?: number;
  /**
   * Replay identity of ONE enqueued observe. Generated once per logical observe and
   * reused on every retry or outbox replay of it; omitted means a fresh random one.
   */
  replayNonce?: string;
}

/**
 * Result of a startup namespace-writability preflight (issue #1888 part 3).
 * `not_writable` is a DEFINITIVE misconfiguration answer from the daemon (the
 * configured namespace resolves as non-writable for this principal), which the
 * client surfaces loudly. `indeterminate` means the daemon could not be reached
 * or answered unexpectedly (timeout, network, auth, 5xx) — the client must NOT
 * cry wolf about the namespace on those, since the answer is unknown.
 */
export type NamespacePreflightResult =
  | { readonly status: "writable"; readonly namespace: string }
  | { readonly status: "not_writable"; readonly reason: "not_writable" | "unsupported"; readonly namespace: string }
  | { readonly status: "indeterminate"; readonly detail: string };

export class RemnicHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Machine-readable error code from the daemon's JSON error body (e.g. `not_ready`). */
    readonly code?: string,
    /** Server backpressure hint from the `retry-after` header, parsed to ms. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class RemnicRequestTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Remnic request timed out after ${timeoutMs}ms`);
    this.name = "RemnicRequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class RemnicRequestAbortedError extends Error {
  constructor() {
    super("Remnic request aborted");
    this.name = "RemnicRequestAbortedError";
  }
}

interface ObserveBody {
  sessionKey: string;
  cwd: string;
  namespace?: string;
  skipExtraction: boolean;
  messages: ObserveMessage[];
  /** Replay identity (`obs-<nonce>-<body hash>`), assigned per chunk in chunkObservePayload. */
  idempotencyKey?: string;
}

const encoder = new TextEncoder();
const pluginVersion = packageJson.version;
const RETRY_BASE_DELAY_MS = 200;
const STORE_JITTER_MS = 250;
const MAX_COOLDOWN_MS = 60_000;
const TRUNCATION_MARKER = "\n\n[Remnic observe truncated: payload exceeded client size cap]";

/** Response-egress reserve subtracted from the published recall deadline so the
 * daemon's degraded answer (or its deadline error) reaches the client BEFORE
 * the client's own AbortController fires at the full budget (#3499). */
const RECALL_DEADLINE_EGRESS_RESERVE_MS = 1_000;

/** The daemon reads an absolute `deadlineMs` as the answer-by instant and a
 * small value as a relative budget (force-flush convention, #3140), so the
 * client publishes the absolute deadline its socket timeout implies. */
function publishableRecallDeadlineMs(budgetMs: number | undefined): number | undefined {
  if (budgetMs === undefined || !Number.isFinite(budgetMs) || budgetMs <= 0) return undefined;
  return Date.now() + Math.max(1, budgetMs - RECALL_DEADLINE_EGRESS_RESERVE_MS);
}

/** MCP tool names whose arguments validate into the recall request schema —
 * the only surface where `deadlineMs` is accepted (recall_xray's strict schema
 * and the write tools reject it). */
function isRecallDeadlineTool(name: string): boolean {
  return name.replace(/^(?:remnic|engram)[._]/, "") === "recall";
}

/** Epoch-ms floor separating the two `deadlineMs` readings: at or above it
 * the value is an absolute timestamp, below it a relative budget from now —
 * the daemon applies the same convention in resolveClientDeadlineAtMs
 * (force-flush, issue #3140). */
const CLIENT_DEADLINE_EPOCH_FLOOR_MS = 1e11;

/** A caller-supplied `deadlineMs` tighter than the client budget wins; a
 * looser (or invalid/missing) one is capped at the client deadline (#3499 —
 * the client's socket closes at its own timeout, so a later deadline would
 * only waste daemon work nobody is waiting for). Relative budgets are
 * normalized to absolute before comparing, like the daemon does. */
function capRecallDeadlineMs(callerDeadlineMs: number | undefined, clientDeadlineMs: number, now = Date.now()): number {
  if (
    callerDeadlineMs === undefined ||
    !Number.isFinite(callerDeadlineMs) ||
    callerDeadlineMs < 0
  ) {
    return clientDeadlineMs;
  }
  const callerAbsolute =
    callerDeadlineMs > CLIENT_DEADLINE_EPOCH_FLOOR_MS ? callerDeadlineMs : now + callerDeadlineMs;
  return Math.min(callerAbsolute, clientDeadlineMs);
}

export class RemnicClient {
  private requestId = 0;
  private versionCheckStarted = false;
  // Circuit-breaker state: when the daemon is known-unreachable, observe/recall
  // callers skip fast instead of blocking every turn on a doomed request (#1626).
  private unreachableUntil = 0;
  private consecutiveFailures = 0;
  /** Bumped on every markReachable so a deferred startup probe can drop a stale unreachable. */
  private reachabilityGeneration = 0;

  constructor(private readonly config: RemnicPiConfig) {}

  /** True when the daemon is not in a known-unreachable cooldown. */
  isReachable(): boolean {
    return Date.now() >= this.unreachableUntil;
  }

  /** Sample before a deferred probe; compare later via markUnreachableIfGeneration. */
  reachabilityGenerationToken(): number {
    return this.reachabilityGeneration;
  }

  /** Clear the circuit breaker — call after any successful daemon interaction. */
  markReachable(): void {
    this.consecutiveFailures = 0;
    this.unreachableUntil = 0;
    this.reachabilityGeneration += 1;
  }

  /**
   * Enter (or extend) an unreachable cooldown. The cooldown grows exponentially
   * with consecutive failures (base, 2×base, 4×base, …) capped at 60 s, so a
   * flapping daemon is retried gently while a hard-down host backs off hard.
   */
  markUnreachable(baseCooldownMs: number): void {
    this.consecutiveFailures += 1;
    const factor = 2 ** Math.min(this.consecutiveFailures - 1, 4);
    const cooldown = Math.min(baseCooldownMs * factor, MAX_COOLDOWN_MS);
    this.unreachableUntil = Date.now() + cooldown;
  }

  /**
   * Trip unreachable only if no markReachable has run since `generation` was
   * sampled. A late startup-health failure must not clobber a newer success.
   */
  markUnreachableIfGeneration(generation: number, baseCooldownMs: number): void {
    if (generation !== this.reachabilityGeneration) return;
    this.markUnreachable(baseCooldownMs);
  }

  async health(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return this.request("GET", "/engram/v1/health", undefined, options);
  }

  /**
   * Liveness probe (issue #3257): readiness-gated `/engram/v1/live`, whose 503
   * `not_ready` body matches `health()` so callers keep their handling. One
   * aggregate budget: only a 404 (daemon predating the live route) retries the
   * legacy `/engram/v1/health` with the remaining time; auth and 503 answers
   * are final, never re-probed. Diagnostic `health()` is unchanged.
   */
  async live(options: RequestOptions = {}): Promise<{ ok: boolean; ready?: boolean }> {
    const budgetMs = options.timeoutMs ?? this.config.requestTimeoutMs;
    const deadline = Date.now() + budgetMs;
    try {
      return await this.request("GET", "/engram/v1/live", undefined, options);
    } catch (err) {
      if (!(err instanceof RemnicHttpError) || err.status !== 404) throw err;
      const remaining = Math.floor(deadline - Date.now());
      if (remaining <= 0) throw err;
      return await this.request("GET", "/engram/v1/health", undefined, { ...options, timeoutMs: remaining });
    }
  }

  /** Best-effort startup diagnostic, once per extension instance; never gates recall. */
  async warnIfVersionMismatch(options: RequestOptions = {}): Promise<void> {
    if (this.versionCheckStarted) return;
    this.versionCheckStarted = true;
    try {
      // Health has no release version; MCP initialize advertises serverInfo.version.
      const result = await this.mcpRequest("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "remnic-plugin-pi", version: pluginVersion },
      }, options);
      const serverInfo = result.serverInfo as { version?: unknown } | undefined;
      const daemonVersion = serverInfo?.version;
      if (
        typeof daemonVersion === "string" &&
        /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:[-+][0-9A-Za-z.+-]{1,100})?$/.test(daemonVersion) &&
        daemonVersion !== pluginVersion
      ) {
        console.warn(`[remnic] Version mismatch: plugin-pi ${pluginVersion}, daemon ${daemonVersion}; update both to the same release and restart the session.`);
      }
    } catch {
      // An unavailable/older daemon must not turn a diagnostic into a startup failure.
    }
  }

  /**
   * Startup namespace-writability preflight (issue #1888 part 3). Asks the
   * daemon — read-only, no write, no side effect — whether the configured
   * namespace resolves as writable for this client's (token-resolved)
   * principal. A `not_writable` answer is definitive and surfaced loudly; any
   * transport failure returns `indeterminate` so a flaky daemon never triggers
   * a false namespace-misconfig alarm.
   */
  async preflightNamespace(
    sessionKey: string | undefined,
    options: RequestOptions = {},
  ): Promise<NamespacePreflightResult> {
    const params = new URLSearchParams();
    if (this.config.namespace) params.set("namespace", this.config.namespace);
    if (sessionKey) params.set("session", sessionKey);
    // Check the op this client's ENABLED write path uses: automatic turn
    // capture (observe) when observation is on, else the explicit store op.
    params.set("op", this.config.observeEnabled ? "observe" : "memory_store");
    const qs = params.toString();
    const path = `/engram/v1/namespace/writable${qs ? `?${qs}` : ""}`;
    try {
      const payload = await this.request<{ ok?: unknown; reason?: unknown; namespace?: unknown }>(
        "GET",
        path,
        undefined,
        options,
      );
      // Both branches require the full contract before they are trusted: an
      // `ok:true` without a concrete namespace, or an `ok:false` without a known
      // reason + concrete namespace, is malformed → indeterminate, never a false
      // writable/not-writable verdict.
      if (
        payload?.ok === true &&
        typeof payload.namespace === "string" &&
        payload.namespace.length > 0
      ) {
        return { status: "writable", namespace: payload.namespace };
      }
      if (
        payload?.ok === false &&
        (payload.reason === "not_writable" || payload.reason === "unsupported") &&
        typeof payload.namespace === "string" &&
        payload.namespace.length > 0
      ) {
        return { status: "not_writable", reason: payload.reason, namespace: payload.namespace };
      }
      return { status: "indeterminate", detail: "unexpected preflight response shape" };
    } catch (err) {
      return { status: "indeterminate", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async recall(
    query: string,
    sessionKey: string,
    cwd: string,
    options: RequestOptions = {},
  ): Promise<RecallResponse> {
    // Recall is a read-only query; retry transient connection failures with the
    // same budget as observe (#1602). Default to the per-turn budget when the
    // caller omits timeoutMs so the retries share one deadline (like observe)
    // instead of each attempt reusing the full general request timeout (cursor
    // review). Callers that need more (e.g. the manual /remnic-recall command)
    // pass an explicit timeoutMs.
    const merged: RequestOptions = {
      ...options,
      timeoutMs: options.timeoutMs ?? this.config.turnRequestTimeoutMs,
      maxRetries: options.maxRetries ?? this.config.observeMaxRetries,
    };
    return this.requestWithRetry("POST", "/engram/v1/recall", {
      query,
      sessionKey,
      cwd,
      namespace: this.config.namespace,
      topK: this.config.recallTopK,
      mode: this.config.recallMode,
      // Issue #3499: the daemon clamps its outer deadline to the client's
      // published budget, so a cold recall (QMD warmup etc.) degrades inside
      // the window the client is actually waiting on. `undefined` here drops
      // out of the JSON body — a missing/invalid budget publishes nothing.
      deadlineMs: publishableRecallDeadlineMs(merged.timeoutMs),
    }, merged);
  }

  async recallExplain(sessionKey: string, options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return this.requestWithRetry(
      "POST",
      "/engram/v1/recall/explain",
      {
        sessionKey,
        namespace: this.config.namespace,
      },
      options,
    );
  }

  async observe(
    sessionKey: string,
    cwd: string,
    messages: ObserveMessage[],
    options: ObserveOptions = {},
  ): Promise<Record<string, unknown>> {
    const maxBytes = options.maxBytes ?? this.config.observeMaxBytes;
    // Observe runs on the live turn hooks, so bound it by the per-turn budget
    // (#1626) regardless of how many chunks the payload splits into. A missing
    // override previously let single-chunk observe fall back to the 60s general
    // budget while multi-chunk used the 20s turn budget (cursor review). An
    // explicit override is honored so callers outside the turn (shutdown replay,
    // tests) can extend it.
    const turnBudgetMs = options.timeoutMs ?? this.config.turnRequestTimeoutMs;
    const retryOptions: RequestOptions = {
      timeoutMs: turnBudgetMs,
      signal: options.signal,
      maxRetries: options.maxRetries ?? this.config.observeMaxRetries,
    };
    if (options.principal !== undefined) retryOptions.principal = options.principal;
    const chunks = chunkObservePayload(
      this.config,
      sessionKey,
      cwd,
      messages,
      maxBytes,
      options.replayNonce ?? randomUUID(),
    );
    if (chunks.length === 1) {
      return this.requestWithRetry("POST", "/engram/v1/observe", chunks[0], retryOptions);
    }
    // Multiple chunks: send sequentially within the SAME per-turn deadline so
    // the TOTAL observe time stays under turnBudgetMs (not per-chunk), which
    // keeps it inside the host's ~30s handler budget (#1626). Each chunk is
    // retried independently on transient connection failures; observe is
    // dedupe-safe, so a partial failure just re-sends on the next turn.
    const deadline = Date.now() + turnBudgetMs;
    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Remnic observe exceeded the per-turn budget of ${turnBudgetMs}ms across ${chunks.length} chunks (completed ${i})`,
        );
      }
      const chunkOptions: RequestOptions = { ...retryOptions, timeoutMs: remaining };
      const result = await this.requestWithRetry("POST", "/engram/v1/observe", chunks[i], chunkOptions);
      if (result && typeof result === "object") {
        results.push(result);
      }
    }
    return mergeObserveResults(results);
  }

  /**
   * Post the pane-host's resolved git context (#3515). Resolution happens on
   * the client because the daemon's filesystem may not contain the pane's cwd
   * (remote panes). `codingContext: null` clears the attached context. Shares
   * the per-turn budget; no retries — the next sync re-posts when unchanged.
   */
  async setCodingContext(
    sessionKey: string,
    codingContext: GitContext | null,
    options: RequestOptions = {},
  ): Promise<SetCodingContextResponse> {
    return this.requestWithRetry(
      "POST",
      "/engram/v1/coding-context",
      { sessionKey, codingContext },
      { ...options, timeoutMs: options.timeoutMs ?? this.config.turnRequestTimeoutMs, maxRetries: options.maxRetries ?? 0 },
    );
  }

  async recordOutcome(
    input: {
      memoryId?: string;
      outcome: "success" | "failure";
      reason?: string;
      lesson?: string;
      sessionKey?: string;
      namespace?: string;
    },
    options: RequestOptions = {},
  ): Promise<{ ok?: boolean; memoryId?: string; promotedRuleId?: string; reason?: string }> {
    const body: RecordOutcomeBody = {
      memoryId: input.memoryId ?? "",
      outcome: input.outcome,
      namespace: input.namespace ?? this.config.namespace,
    };
    if (input.reason) body.reason = input.reason;
    if (input.lesson) body.lesson = input.lesson;
    if (input.sessionKey) body.sessionKey = input.sessionKey;
    return this.requestWithRetry(
      "POST",
      "/engram/v1/memories/outcome",
      body,
      { ...options, timeoutMs: options.timeoutMs ?? this.config.turnRequestTimeoutMs, maxRetries: options.maxRetries ?? 0 },
    );
  }

  async recordFeedback(
    input: {
      memoryId: string;
      vote: "up" | "down";
      note?: string;
      sessionKey?: string;
      namespace?: string;
    },
    options: RequestOptions = {},
  ): Promise<{ recorded?: boolean; enabled?: boolean; promotedRuleId?: string; reason?: string }> {
    const body: RecordFeedbackBody = {
      memoryId: input.memoryId,
      vote: input.vote,
      namespace: input.namespace ?? this.config.namespace,
    };
    if (input.note) body.note = input.note;
    if (input.sessionKey) body.sessionKey = input.sessionKey;
    return this.requestWithRetry(
      "POST",
      "/engram/v1/memories/feedback",
      body,
      { ...options, timeoutMs: options.timeoutMs ?? this.config.turnRequestTimeoutMs, maxRetries: options.maxRetries ?? 0 },
    );
  }

  async storeMemory(content: string, sessionKey: string, options: RequestOptions = {}): Promise<Record<string, unknown>> {
    const body = {
      idempotencyKey: randomUUID(),
      content,
      category: "fact",
      sourceReason: "Captured from Pi via Remnic extension",
      sessionKey,
      namespace: this.config.namespace,
    };
    return this.storeWithRetry(() => this.request("POST", "/engram/v1/memories", body, options), options);
  }

  async lcmSearch(query: string, sessionKey: string, limit = 10): Promise<Record<string, unknown>> {
    return this.requestWithRetry("POST", "/engram/v1/lcm/search", {
      query,
      sessionKey,
      namespace: this.config.namespace,
      limit,
    });
  }

  async lcmCompactionFlush(sessionKey: string, options: RequestOptions = {}): Promise<void> {
    await this.requestWithRetry("POST", "/engram/v1/lcm/compaction/flush", {
      sessionKey,
      namespace: this.config.namespace,
    }, options);
  }

  async lcmCompactionRecord(
    sessionKey: string,
    tokensBefore: number,
    tokensAfter: number,
    options: RequestOptions = {},
  ): Promise<void> {
    await this.requestWithRetry("POST", "/engram/v1/lcm/compaction/record", {
      sessionKey,
      namespace: this.config.namespace,
      tokensBefore,
      tokensAfter,
    }, options);
  }

  async contextCheckpoint(sessionKey: string, context: string, options: RequestOptions = {}): Promise<void> {
    await this.mcpTool("remnic.context_checkpoint", {
      sessionKey,
      context,
      namespace: this.config.namespace,
    }, options);
  }

  async mcpListTools(options: RequestOptions = {}): Promise<McpTool[]> {
    const result = await this.mcpRequest("tools/list", {}, options);
    const tools = result.tools;
    // A malformed catalog (no tools array) must fail the listing, not pass as
    // an empty one: registerMcpTools would treat it as a successful
    // zero-tool listing and leave the session silently without Remnic tools.
    if (!Array.isArray(tools)) {
      throw new Error("Remnic MCP tools/list returned a malformed catalog (tools is not an array)");
    }
    return tools.filter(isMcpTool);
  }

  async mcpTool(
    name: string,
    args: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<Record<string, unknown>> {
    if (name === "remnic.memory_store" || name === "remnic_memory_store") {
      const storeArgs = { ...args, idempotencyKey: args.idempotencyKey ?? randomUUID() };
      return this.storeWithRetry(() => this.mcpRequest("tools/call", {
        name,
        arguments: storeArgs,
      }, options), options);
    }
    let callArgs = args;
    if (isRecallDeadlineTool(name)) {
      // Issue #3499: explicit remnic_recall after a cold start burned the
      // daemon's unclamped ceiling while the client's socket already closed.
      // Publish the request budget so the daemon degrades inside it.
      const budgetMs = options.timeoutMs ?? this.config.requestTimeoutMs;
      const deadlineMs = publishableRecallDeadlineMs(budgetMs);
      if (deadlineMs !== undefined) {
        // SAFETY: tool arguments arrive as untyped decoded JSON; a non-numeric
        // or non-finite deadlineMs fails the cap helper's finite check and
        // falls back to the client deadline.
        const callerDeadlineMs = args.deadlineMs as number | undefined;
        callArgs = { ...args, deadlineMs: capRecallDeadlineMs(callerDeadlineMs, deadlineMs) };
      }
    }
    return this.mcpRequest("tools/call", {
      name,
      arguments: callArgs,
    }, options);
  }

  /**
   * Stores alone get jitter and at most one retry, protected by a stable key.
   * Each attempt keeps its full store timeout so even a timed-out write can be
   * replayed: at most 2 * timeoutMs + 700ms including both jitter/backoff waits.
   * Recall/observe keep their existing shared deadlines and retry policy.
   */
  private async storeWithRetry(
    send: () => Promise<Record<string, unknown>>,
    options: RequestOptions,
  ): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      await sleep(attempt * RETRY_BASE_DELAY_MS + Math.floor(Math.random() * (STORE_JITTER_MS + 1)), options.signal);
      try {
        return await send();
      } catch (err) {
        if (
          attempt >= 1 || options.maxRetries === 0 ||
          !(err instanceof RemnicRequestTimeoutError ||
            (err instanceof RemnicHttpError && err.status === 503) ||
            isTransientNetworkError(err))
        ) throw err;
      }
    }
  }

  /**
   * Single HTTP attempt with the configured timeout. No retry — retry of
   * transient connection failures lives in {@link requestWithRetry}.
   */
  private async request<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (options.signal?.aborted) {
      throw new RemnicRequestAbortedError();
    }
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const override = options.timeoutMs;
    const timeoutMs =
      override === undefined
        ? this.config.requestTimeoutMs
        : (() => {
            if (!Number.isInteger(override) || override <= 0) {
              throw new TypeError("Request timeoutMs must be a positive integer");
            }
            return override;
          })();
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const headers = new Headers({ "X-Engram-Client-Id": "pi" });
      if (body !== undefined) {
        headers.set("Content-Type", "application/json");
      }
      if (this.config.authToken) {
        headers.set("Authorization", `Bearer ${this.config.authToken}`);
      }
      const principal = options.principal ?? this.config.principal;
      if (principal) {
        headers.set("x-engram-principal", principal);
      }
      const response = await fetch(`${this.config.remnicDaemonUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        // Fail closed: a daemon redirect (including an https -> http downgrade
        // or a bounce to another host) must never carry the bearer token.
        redirect: "error",
      });
      const text = await response.text();
      let payload: unknown = {};
      let parseError: Error | undefined;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch (err) {
          parseError = err instanceof Error ? err : new Error(String(err));
        }
      }
      if (!response.ok) {
        const message = responseErrorMessage(response, text, payload, parseError);
        const code = responseErrorCode(payload, parseError);
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        if (response.status === 413) {
          const bodyBytes = body === undefined ? 0 : jsonBytes(body);
          throw new RemnicHttpError(response.status, `${message} (observed body ${bodyBytes} bytes; cap via observeMaxBytes)`, code, retryAfterMs);
        }
        throw new RemnicHttpError(response.status, message, code, retryAfterMs);
      }
      if (parseError) {
        const reason = parseError instanceof Error ? parseError.message : String(parseError);
        throw new Error(`Invalid JSON response from Remnic daemon (${response.status} ${response.statusText || "OK"}): ${reason}`);
      }
      return payload as T;
    } catch (err) {
      if (timedOut) throw new RemnicRequestTimeoutError(timeoutMs);
      if (options.signal?.aborted) throw new RemnicRequestAbortedError();
      throw err;
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Wrap {@link request} with a small bounded retry loop for transient
   * connection-level failures (socket close mid-request, ECONNRESET, EPIPE).
   * Timeouts (our own AbortController) and HTTP responses (4xx/5xx) are NOT
   * retried here — timeouts already burned the full budget, and HTTP errors
   * carry semantic meaning the caller must handle. A later observe call reuses
   * the chunk key until that send is acknowledged (#3368).
   */
  private async requestWithRetry<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    body: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const maxRetries = options.maxRetries ?? 0;
    // Share ONE deadline across all attempts (including backoff sleeps) when the
    // caller passes a per-turn/per-operation budget, so a late transient failure
    // cannot burn a full timeout on every retry and overshoot the host's ~30s
    // handler window (#1602/#1626 — cursor + codex reviews). The first attempt
    // keeps the original timeoutMs verbatim (preserving error messages/timing);
    // only retries are tightened to the remaining budget.
    const budgetMs = options.timeoutMs;
    const hasDeadline = typeof budgetMs === "number" && Number.isFinite(budgetMs) && budgetMs > 0;
    const deadline = hasDeadline ? Date.now() + budgetMs : Number.POSITIVE_INFINITY;
    let attempt = 0;
    let attemptOptions = options;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        return await this.request<T>(method, pathname, body, attemptOptions);
      } catch (err) {
        if (attempt >= maxRetries || !isTransientNetworkError(err)) throw err;
        const delayMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
        if (hasDeadline) {
          // sleeping if the sleep alone would overshoot the remaining budget,
          // so a sub-backoff timeoutMs never blocks for the full backoff only
          // to then throw (cursor review).
          const remainingBeforeSleep = deadline - Date.now();
          if (remainingBeforeSleep <= delayMs) {
            throw new Error(
              `Remnic request exceeded the ${budgetMs}ms budget before retry ${attempt + 1} (${method} ${pathname})`,
            );
          }
        }
        await sleep(delayMs, options.signal);
        attempt += 1;
        if (hasDeadline) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(
              `Remnic request exceeded the ${budgetMs}ms budget before retry ${attempt} (${method} ${pathname})`,
            );
          }
          attemptOptions = { ...options, timeoutMs: remaining };
        }
      }
    }
  }

  private async mcpRequest(
    method: string,
    params: Record<string, unknown>,
    options: RequestOptions = {},
  ): Promise<Record<string, unknown>> {
    this.requestId += 1;
    const payload = await this.request<Record<string, unknown>>("POST", "/mcp", {
      jsonrpc: "2.0",
      id: this.requestId,
      method,
      params,
    }, options);
    if (payload.error) {
      throw new Error(JSON.stringify(payload.error));
    }
    return (payload.result && typeof payload.result === "object" ? payload.result : payload) as Record<string, unknown>;
  }
}

function isMcpTool(value: unknown): value is McpTool {
  return !!value && typeof value === "object" && "name" in value && typeof value.name === "string";
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.message === "This operation was aborted");
}

/**
 * Classify connection-level failures that are safe to retry: the request never
 * reached the daemon (or died mid-flight), so a retry is idempotent. Excludes
 * our own AbortController timeouts and HTTP responses (those carry meaning).
 */
/** True when the error means the daemon was not answerable this turn
 *  (timeouts, exhausted retry budgets, transient socket failures) — the
 *  startup probe and hook fast-skip breakers key off this. */
export function isDaemonUnreachableError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (/Remnic request timed out/.test(cause.message)) return true;
  // Retry-budget exhaustion means transient failures ate the whole per-turn
  // deadline inside requestWithRetry — the daemon is effectively unreachable
  // for this turn, so trip the breaker and cool down instead of burning another
  // full budget on the next hook (codex review). This error only arises from
  // transient connection failures, never from a semantic HTTP response.
  if (/Remnic request exceeded the \d+ms budget before retry/.test(cause.message)) return true;
  // Multi-chunk observe throws its own budget-exceeded message when the shared
  // per-turn deadline is exhausted across chunks; that is also an effectively-
  // unreachable condition for the turn, so trip the breaker and fast-skip
  // subsequent turns instead of piling on more doomed chunked observes (cursor).
  if (/Remnic observe exceeded the per-turn budget of \d+ms/.test(cause.message)) return true;
  return isTransientNetworkError(cause);
}

export function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (isAbortError(err)) return false;
  if (err instanceof RemnicHttpError) return false;
  const lower = (err.message ?? "").toLowerCase();
  if (lower.includes("socket connection was closed")) return true;
  if (lower.includes("socket closed")) return true;
  if (lower.includes("econnreset")) return true;
  if (lower.includes("epipe")) return true;
  if (lower.includes("und_err_socket")) return true;
  if (lower.includes("fetch failed")) return true;
  const cause = err.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    const code = cause.code;
    if (typeof code === "string" && (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET")) {
      return true;
    }
  }
  return false;
}

/**
 * Retry-budget or per-turn-budget exhaustion inside requestWithRetry / chunked
 * observe means the daemon is effectively unreachable for this turn, so the
 * breaker should trip and cool down instead of burning another full budget on
 * the next hook (codex review). These errors only arise from transient
 * connection failures, never from a semantic HTTP response.
 */
// Moved unchanged from index.ts (re-exported from the package entry): callers
// may pass an `unknown` catch variable straight in, so the public input
// contract stays `unknown` and the instanceof guard below classifies it.
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function isDaemonUnreachableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/Remnic request timed out/.test(err.message)) return true;
  if (/Remnic request exceeded the \d+ms budget before retry/.test(err.message)) return true;
  // Multi-chunk observe throws its own budget-exceeded message when the shared
  // per-turn deadline is exhausted across chunks (cursor).
  if (/Remnic observe exceeded the per-turn budget of \d+ms/.test(err.message)) return true;
  return isTransientNetworkError(err);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new RemnicRequestAbortedError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RemnicRequestAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

function buildObserveEnvelope(config: RemnicPiConfig, sessionKey: string, cwd: string, messages: ObserveMessage[]): ObserveBody {
  return {
    sessionKey,
    cwd,
    namespace: config.namespace,
    skipExtraction: config.observeSkipExtraction,
    messages,
  };
}

/**
 * Split an observe batch into POST bodies whose serialized JSON stays under
 * `maxBytes`. Single messages that alone exceed the per-message budget are
 * truncated with a marker rather than dropped, so large tool outputs still
 * leave a trace in memory (#1600).
 */
export function chunkObservePayload(
  config: RemnicPiConfig,
  sessionKey: string,
  cwd: string,
  messages: ObserveMessage[],
  maxBytes: number,
  nonce: string = randomUUID(),
): ObserveBody[] {
  const emptyEnvelope = buildObserveEnvelope(config, sessionKey, cwd, []);
  const envelopeOverhead = jsonBytes(emptyEnvelope) +
    // The idempotencyKey is appended after hashing, so it adds a fixed number of
    // serialized bytes (fixed for a given nonce); reserve exactly that much so bodies
    // still respect observeMaxBytes (#1600 caps).
    (jsonBytes({ ...emptyEnvelope, idempotencyKey: observeIdempotencyKey(emptyEnvelope, nonce) }) - jsonBytes(emptyEnvelope));
  const messageBudget = maxBytes - envelopeOverhead;
  if (messageBudget <= 0) {
    // The envelope overhead alone meets/exceeds the cap, so no valid body can
    // fit — return a single chunk and let the daemon reject it visibly (this is
    // a degenerate/misconfigured cap, not the common case). A small-but-positive
    // budget (<=1024) is NOT degenerate: truncate/pack normally so oversized
    // messages are shrunk to fit instead of bypassing the #1600 safeguards
    // (cursor review).
    return [withIdempotencyKey(buildObserveEnvelope(config, sessionKey, cwd, messages), nonce)];
  }
  const chunks: ObserveMessage[][] = [];
  let current: ObserveMessage[] = [];
  let currentSize = 0;
  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      currentSize = 0;
    }
  };
  for (const message of messages) {
    const size = jsonBytes(message);
    if (size > messageBudget) {
      flush();
      chunks.push([truncateObserveMessage(message, messageBudget)]);
      continue;
    }
    // Account for the JSON array comma separator before this message when it is
    // not the first in the chunk, so the serialized body never overshoots the
    // cap (review: cursor).
    if (current.length > 0 && currentSize + 1 + size > messageBudget) {
      flush();
    }
    if (current.length > 0) currentSize += 1;
    current.push(message);
    currentSize += size;
  }
  flush();
  if (chunks.length === 0) {
    return [withIdempotencyKey(buildObserveEnvelope(config, sessionKey, cwd, []), nonce)];
  }
  return chunks.map((msgs, index) =>
    withIdempotencyKey(buildObserveEnvelope(config, sessionKey, cwd, msgs), nonce, index),
  );
}

const decoder = new TextDecoder();

function truncateObserveMessage(message: ObserveMessage, budgetBytes: number): ObserveMessage {
  // A truncated observe keeps ONLY role + a content marker, dropping rawContent
  // and parts. Live Pi turns carry the full original message in rawContent and
  // parsed parts; those fields dominate the serialized size and would keep the
  // chunk over the cap (defeating #1600), so they are removed — the daemon
  // extracts from content. JSON-escape-aware: measures ACTUAL jsonBytes of each
  // candidate so escaping (\n -> \\\\n) can't overshoot.
  const slim: ObserveMessage = { role: message.role, content: "" };
  const markerOnly = jsonBytes({ ...slim, content: TRUNCATION_MARKER });
  if (markerOnly > budgetBytes) {
    // Pathological: even the marker alone doesn't fit. Keep it anyway so the
    // turn isn't silently dropped.
    return { role: message.role, content: TRUNCATION_MARKER };
  }
  const fullContent = message.content + TRUNCATION_MARKER;
  if (jsonBytes({ ...slim, content: fullContent }) <= budgetBytes) {
    return { role: message.role, content: fullContent };
  }
  // Binary-search the largest content slice whose slim message fits. Slicing by
  // encoded bytes keeps multi-byte sequences intact where possible; the decoder
  // replaces any dangling tail with the replacement char.
  const encoded = encoder.encode(message.content);
  let lo = 0;
  let hi = encoded.length;
  while (lo < hi) {
    const mid = hi - Math.floor((hi - lo) / 2);
    const candidate = decoder.decode(encoded.subarray(0, mid)) + TRUNCATION_MARKER;
    if (jsonBytes({ ...slim, content: candidate }) <= budgetBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const truncated = lo > 0 ? decoder.decode(encoded.subarray(0, lo)) : "";
  return { role: message.role, content: truncated + TRUNCATION_MARKER };
}

function mergeObserveResults(results: Record<string, unknown>[]): Record<string, unknown> {
  if (results.length === 0) return {};
  if (results.length === 1) return results[0];
  const merged: Record<string, unknown> = {};
  let countSum = 0;
  let hasCount = false;
  for (const result of results) {
    for (const key of Object.keys(result)) {
      const value = result[key];
      if (key === "count" && typeof value === "number" && Number.isFinite(value)) {
        countSum += value;
        hasCount = true;
      } else {
        merged[key] = value;
      }
    }
  }
  if (hasCount) merged.count = countSum;
  return merged;
}

function responseErrorMessage(response: Response, text: string, payload: unknown, parseError: unknown): string {
  if (!parseError && payload && typeof payload === "object") {
    if ("error" in payload && typeof payload.error === "string" && payload.error.trim().length > 0) {
      return payload.error;
    }
    if ("message" in payload && typeof payload.message === "string" && payload.message.trim().length > 0) {
      return payload.message;
    }
  }

  const snippet = text.trim().replace(/\s+/g, " ").slice(0, 200);
  if (snippet.length > 0) {
    return response.statusText ? `${response.statusText}: ${snippet}` : snippet;
  }
  return response.statusText || `HTTP ${response.status}`;
}

function responseErrorCode(payload: unknown, parseError: unknown): string | undefined {
  if (parseError || !payload || typeof payload !== "object") return undefined;
  if ("code" in payload && typeof payload.code === "string" && payload.code.trim().length > 0) {
    return payload.code;
  }
  return undefined;
}

/**
 * Parse a `retry-after` header (integer seconds or HTTP-date) into
 * milliseconds. Returns undefined for missing/garbage values; negative deltas
 * (already-elapsed date) clamp to 0.
 */
export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
}

/**
 * Request identity for one observe chunk. The daemon dedupes a replayed observe under
 * the same `idempotencyKey` + identical payload (#1649), so a request whose response
 * was lost (server accepted, client timed out) can be replayed without double-ingesting.
 * The key is `obs-<nonce>-<body hash>`: the nonce is random per logical observe and is
 * reused only by retries of that same observe, so two genuinely separate identical
 * turns ("yes" twice) never collide, while the body hash keeps a re-split chunk from
 * reusing a key with a different payload (which the daemon answers as a conflict).
 * The chunk position is hashed too (#3381): one observe can split into identical
 * chunks (the same tool output twice), and those must not share a key. Position 0
 * hashes the body alone, so a single-chunk observe keeps the key it had before.
 */
export function observeIdempotencyKey(
  body: Omit<ObserveBody, "idempotencyKey">,
  nonce: string,
  chunkIndex = 0,
): string {
  const identity = chunkIndex === 0 ? JSON.stringify(body) : `${chunkIndex}:${JSON.stringify(body)}`;
  return `obs-${nonce}-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

function withIdempotencyKey(body: Omit<ObserveBody, "idempotencyKey">, nonce: string, chunkIndex = 0): ObserveBody {
  return { ...body, idempotencyKey: observeIdempotencyKey(body, nonce, chunkIndex) };
}
