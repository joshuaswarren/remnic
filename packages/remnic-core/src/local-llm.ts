import { log } from "./logger.js";
import { isParameterConfigRejection } from "./extraction-error-classification.js";
import { isUnsupportedJsonSchemaError } from "./fallback-llm-codex-subscription.js";
import { estimateTokenCount } from "./token-estimate.js";
import type { PluginConfig } from "./types.js";
import fs from "node:fs";
import os from "node:os";
import type { ModelRegistry } from "./model-registry.js";
import { launchProcessSync } from "./runtime/child-process.js";
import { mergeEnv, readEnvVar } from "./runtime/env.js";
import { resolveLocalLlmCapabilities, resolvePipelineProcessingCapabilities } from "./capabilities.js";
import { ChatTransport, routeBudgets, type ChatWireResponse } from "./local-llm-transport.js";
import { LocalLlmRateLimitSession, resolveRateLimitSettings, isTerminalLocalLlmProxyPoolError } from "./local-llm-rate-limit.js";
import {
  extractNonRecoverableBackendReason,
  extractNonRecoverableBackendReasonFromErrorText,
  isAbortError,
  probeFetch,
  resolveUnavailableVerdict,
  type ProbeFetchResult,
  normalizeBackendTripReason,
  waitForRetryBackoff,
  combineClientAbortSignals,
  SingleFlightProbe,
  buildLocalLlmRoutingHeaders,
  formatLocalLlmPoolKey,
  localLlmBackendPoolExpiredAtMs,
  getLocalLlmTrippedBackendPoolState,
  markLocalLlmBackendPoolUnavailable,
  type LocalLlmChatCompletionOptions,
  type LocalLlmChatCompletionResult,
} from "./local-llm-helpers.js";
import { NativeSchemaGate, type LocalLlmChatRequestBody } from "./local-llm-native-schema.js";
import {
  isObjectRecord,
  orderedLocalServers,
  type LocalLlmType,
} from "./local-llm-servers.js";

export type { LocalLlmType } from "./local-llm-servers.js";

/** Trim trailing slash characters without backtracking regex. */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.substring(0, end);
}

function stripTrailingV1Path(s: string): string {
  return s.endsWith("/v1") ? s.slice(0, -3) : s;
}

function isLlamaCppPropsResponse(value: unknown): boolean {
  return (
    isObjectRecord(value) &&
    isObjectRecord(value.default_generation_settings) &&
    typeof value.total_slots === "number" &&
    (
      typeof value.model_path === "string" ||
      typeof value.chat_template === "string" ||
      typeof value.build_info === "string"
    )
  );
}

function isLlamaCppModelsResponse(value: unknown): boolean {
  if (!isObjectRecord(value) || !Array.isArray(value.data)) {
    return false;
  }
  return value.data.some((entry) => {
    if (!isObjectRecord(entry)) return false;
    if (entry.owned_by === "llamacpp") return true;
    if (typeof entry.id === "string" && entry.id.endsWith(".gguf")) return true;
    const meta = entry.meta;
    return (
      isObjectRecord(meta) &&
      ("n_ctx_train" in meta || "n_params" in meta || "vocab_type" in meta)
    );
  });
}

function isLmStudioApiV1ModelsResponse(value: unknown): boolean {
  if (!isObjectRecord(value) || !Array.isArray(value.models)) {
    return false;
  }
  return value.models.some((entry) => {
    if (!isObjectRecord(entry)) return false;
    return (
      typeof entry.key === "string" &&
      typeof entry.display_name === "string" &&
      (
        typeof entry.format === "string" ||
        typeof entry.max_context_length === "number" ||
        Array.isArray(entry.loaded_instances)
      )
    );
  });
}

function isLmStudioApiV0ModelsResponse(value: unknown): boolean {
  if (!isObjectRecord(value) || !Array.isArray(value.data)) {
    return false;
  }
  return value.data.some((entry) => {
    if (!isObjectRecord(entry)) return false;
    return (
      typeof entry.id === "string" &&
      typeof entry.publisher === "string" &&
      (
        typeof entry.compatibility_type === "string" ||
        typeof entry.max_context_length === "number" ||
        typeof entry.state === "string"
      )
    );
  });
}

function isLmStudioNativeModelsResponse(value: unknown): boolean {
  return isLmStudioApiV1ModelsResponse(value) || isLmStudioApiV0ModelsResponse(value);
}

/**
 * Backends known to honor `chat_template_kwargs: { enable_thinking: false }`
 * on OpenAI-compatible `/v1/chat/completions`.  LM Studio, vLLM, and
 * llama.cpp forward this field to the jinja chat template, where thinking-capable
 * models (Qwen 3.5, Gemma 4, DeepSeek) suppress reasoning tokens.
 *
 * Strict OpenAI-compatible backends (standard OpenAI, Azure OpenAI, some
 * proxies) reject unknown request fields with 400 — which trips the
 * `localLlm400*` cooldown path.  `LocalLlmClient` therefore only injects
 * the kwarg when the detected backend is in this set; unknown / `generic`
 * / `ollama` / `mlx` fail open (no injection, no 400 risk).  Issue #548.
 */
const THINKING_COMPATIBLE_BACKENDS: ReadonlySet<LocalLlmType> = new Set([
  "lmstudio",
  "vllm",
  "llamacpp",
]);

const THINKING_SUPPRESSED_OPERATIONS: ReadonlySet<string> = new Set([
  "extraction",
  "extraction-judge",
  "extraction-faithfulness",
  "contradiction-judge",
  "contradiction_verification",
  "link_suggestion",
  "memory_summarization",
  "proactive_extraction",
  "lcm-summarize",
  "day_summary",
  "hourly_summary",
  "hourly_summary_extended",
  "correction-classify",
]);

export interface LocalModelInfo {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
}

export type LocalLlmRequestPriority = "recall-critical" | "background";

// LocalLlmChatCompletionOptions and LocalLlmChatCompletionResult live in
// local-llm-helpers.ts so this file stays under its size ceiling (#1995).
interface LocalLlmQueuedRequest {
  messages: Array<{ role: string; content: string }>;
  options: LocalLlmChatCompletionOptions;
  priority: LocalLlmRequestPriority;
  enqueuedAtMs: number;
  resolve: (value: LocalLlmChatCompletionResult | null) => void;
}

/**
 * Local LLM client for OpenAI-compatible endpoints (LM Studio, Ollama, MLX, etc.)
 *
 * Based on openclaw-tactician's provider detection patterns for consistency.
 * Provides privacy-preserving, cost-effective LLM operations with
 * graceful fallback to cloud providers when local LLM is unavailable.
 */
export class LocalLlmClient {
  private config: PluginConfig;
  private isAvailable: boolean | null = null;
  private lastHealthCheck: number = 0;
  private poolExpirySeenMs = new Map<string, number>(); // pool key → lapsed-circuit instant already invalidated
  private poolCircuitOpenLoggedMs = new Map<string, number>(); // pool key → last "circuit open" info log
  private static readonly CIRCUIT_OPEN_LOG_INTERVAL_MS = 60_000;
  private readonly availabilityProbe = new SingleFlightProbe();
  private detectedType: LocalLlmType | null = null;
  private cachedModelInfo: LocalModelInfo | null = null;
  private cachedLmsContext: number | null = null;
  private lastLmsCheck: number = 0;
  private consecutive400s: number = 0;
  private cooldownUntilMs: number = 0;
  private modelRegistry?: ModelRegistry;
  private readonly nativeSchemaGate = new NativeSchemaGate(() => this.modelRegistry);
  private _disableThinking: boolean = false;
  private readonly requestQueues: Record<LocalLlmRequestPriority, LocalLlmQueuedRequest[]> = {
    "recall-critical": [],
    background: [],
  };
  private readonly queueProcessing = new Set<LocalLlmRequestPriority>();
  private queueDrainScheduled: boolean = false;
  private static readonly HEALTH_CHECK_INTERVAL_MS = 60000; // 1 minute
  private static readonly LMS_CACHE_INTERVAL_MS = 30000; // 30 seconds
  private readonly chatTransport = new ChatTransport();
  /** Orchestrator-owned stop signal: aborts every in-flight and queued
   *  request (and their retry backoffs) the moment teardown begins. */
  private readonly shutdownSignal: AbortSignal | undefined;

  constructor(config: PluginConfig, modelRegistry?: ModelRegistry, shutdownSignal?: AbortSignal) {
    this.config = config;
    this.modelRegistry = modelRegistry;
    this.shutdownSignal = shutdownSignal;
  }

  /**
   * Request thinking/reasoning suppression on the next chat completion.
   *
   * When `true`, the client will inject
   * `chat_template_kwargs: { enable_thinking: false }` into the request
   * body — **but only when the detected backend is known to support it**
   * (LM Studio, vLLM; see `THINKING_COMPATIBLE_BACKENDS`).  Strict
   * OpenAI-compat backends reject unknown fields with 400; on those the
   * client fails open (thinking runs normally).  This is the safe
   * default for Remnic extraction-style operations: measurable latency
   * win on thinking-capable backends, zero risk on others. Consolidation
   * operations keep thinking enabled unless explicitly added to
   * `THINKING_SUPPRESSED_OPERATIONS`. Issues #548 and #979.
   */
  set disableThinking(value: boolean) {
    this._disableThinking = value;
  }

  private resolveHomeDir(): string {
    return this.config.localLlmHomeDir || readEnvVar("HOME") || os.homedir();
  }

  private buildRequestHeaders(base: Record<string, string> = {}): Record<string, string> {
    const headers = { ...base } satisfies Record<string, string>;
    const configured = this.config.localLlmHeaders ?? {};
    for (const [key, value] of Object.entries(configured)) {
      const existing = Object.keys(headers).find((name) => name.toLowerCase() === key.toLowerCase());
      if (existing !== undefined) delete headers[existing];
      headers[key] = value;
    }
    if (this.config.localLlmApiKey && this.config.localLlmAuthHeader !== false) {
      const existing = Object.keys(headers).find((name) => name.toLowerCase() === "authorization");
      if (existing !== undefined) delete headers[existing];
      headers.Authorization = `Bearer ${this.config.localLlmApiKey}`;
    }
    return headers;
  }


  /**
   * Set the ModelRegistry for caching detected capabilities
   */
  setModelRegistry(registry: ModelRegistry): void {
    this.modelRegistry = registry;
  }

  /**
   * Get the detected server type (null if not detected)
   */
  getDetectedType(): LocalLlmType | null {
    return this.detectedType;
  }

  private markBackendUnavailable(
    reason: string,
    durationMs: number,
    chatUrl: string,
    operation: string,
  ): void {
    markLocalLlmBackendPoolUnavailable(reason, durationMs, chatUrl, operation);
    this.isAvailable = false;
    this.lastHealthCheck = 0;
    log.warn(
      `local LLM backend unavailable for ${durationMs}ms: model=${this.config.localLlmModel} reason=${normalizeBackendTripReason(reason)} op=${operation}`,
    );
  }


  /**
   * Fetch with timeout for health checks. Body lives in the sibling helper so
   * this file stays under its size ceiling (issue #1995).
   */
  private async fetchWithTimeout(
    url: string,
    timeoutMs: number = 2000,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ProbeFetchResult> {
    return await probeFetch(url, {
      timeoutMs,
      headers: this.buildRequestHeaders({ Accept: "application/json", ...(headers ?? {}) }),
      signal,
    });
  }

  private async probeLmStudioNativeModels(
    probeBaseUrl: string,
    signal?: AbortSignal,
  ): Promise<{ matched: boolean; unauthorized: boolean }> {
    let unauthorized = false;
    for (const endpoint of ["/api/v1/models", "/api/v0/models"]) {
      if (signal?.aborted) return { matched: false, unauthorized };
      const probe = await this.fetchWithTimeout(`${probeBaseUrl}${endpoint}`, 2000, undefined, signal);
      if (signal?.aborted) return { matched: false, unauthorized };
      if (probe.ok && isLmStudioNativeModelsResponse(probe.data)) {
        return { matched: true, unauthorized };
      }
      if (probe.status === 401 || probe.status === 403) {
        unauthorized = true;
      }
    }
    return { matched: false, unauthorized };
  }

  /**
   * Check if local LLM is available
   * Uses 127.0.0.1 instead of localhost to avoid DNS issues (consistent with tactician)
   */
  async checkAvailability(
    signal?: AbortSignal,
    chatUrl?: string,
    operation?: string,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const now = Date.now(); // cache health check results for 1 minute
    if (chatUrl) {
      // An empty label is a real pool key: a "" caller still sees a recorded circuit (wAN on #3474).
      const poolOperation = operation ?? "unspecified";
      const poolKey = formatLocalLlmPoolKey(chatUrl, poolOperation);
      // A lapsed circuit stays visible as a tombstone; each client clears its cached verdict once.
      const expiredAtMs = localLlmBackendPoolExpiredAtMs(now, chatUrl, poolOperation);
      if (expiredAtMs !== null && expiredAtMs > (this.poolExpirySeenMs.get(poolKey) ?? 0)) {
        this.poolExpirySeenMs.set(poolKey, expiredAtMs);
        this.isAvailable = null;
        this.lastHealthCheck = 0;
      }
      const trippedState = getLocalLlmTrippedBackendPoolState(now, chatUrl, poolOperation);
      if (trippedState) {
        this.isAvailable = false;
        this.lastHealthCheck = 0;
        const lastLogged = this.poolCircuitOpenLoggedMs.get(poolKey) ?? 0;
        if (now - lastLogged >= LocalLlmClient.CIRCUIT_OPEN_LOG_INTERVAL_MS) {
          this.poolCircuitOpenLoggedMs.set(poolKey, now);
          log.info(
            `local LLM availability: backend circuit open for ${Math.max(0, trippedState.untilMs - now)}ms (${trippedState.reason}) op=${poolOperation}`,
          );
        }
        return false;
      }
    }
    if (this.isAvailable !== null && now - this.lastHealthCheck < LocalLlmClient.HEALTH_CHECK_INTERVAL_MS) {
      return this.isAvailable;
    }
    return await this.availabilityProbe.run((probeSignal) => this.probeAvailability(probeSignal), signal);
  }

  private async probeAvailability(signal?: AbortSignal): Promise<boolean> {
    const now = Date.now();
    // Probe server-native endpoints from the server root even when users configure
    // the OpenAI-compatible `/v1` base URL for chat completions.
    const configuredBaseUrl = trimTrailingSlashes(
      this.config.localLlmUrl.replace("localhost", "127.0.0.1"),
    );
    const probeBaseUrl = stripTrailingV1Path(configuredBaseUrl);
    let sawUnauthorizedProbe = false;
    // A probe that TIMED OUT says the event loop was busy, not that the backend
    // is down (issue #2210). Tracked separately so a loaded daemon cannot cache
    // itself into a blackout.
    let sawAbortedProbe = false;
    // Several server shapes share a probe URL (LiteLLM and Ollama both use
    // `/`); fetch each URL once per pass.
    const probed = new Map<string, ProbeFetchResult>();
    const probeOnce = async (url: string): Promise<ProbeFetchResult> => {
      const cached = probed.get(url);
      if (cached) return cached;
      const result = await this.fetchWithTimeout(url, 2000, undefined, signal);
      probed.set(url, result);
      return result;
    };

    // Try to detect which server type is running
    if (signal?.aborted) return false;
    for (const serverConfig of orderedLocalServers(configuredBaseUrl)) {
      const healthUrl = `${probeBaseUrl}${serverConfig.healthEndpoint}`;
      log.debug(`checking ${serverConfig.type} at ${healthUrl}`);

      const result = await probeOnce(healthUrl);
      if (result.aborted) sawAbortedProbe = true;
      if (signal?.aborted) return false;
      if (result.ok && serverConfig.detectFn(result.data)) {
        if (serverConfig.type === "mlx") {
          const lmStudioProbe = await this.probeLmStudioNativeModels(probeBaseUrl, signal);
          if (signal?.aborted) return false;
          if (lmStudioProbe.unauthorized) {
            sawUnauthorizedProbe = true;
          }
          if (lmStudioProbe.matched) {
            this.isAvailable = true;
            this.detectedType = "lmstudio";
            this.lastHealthCheck = now;
            log.info(`detected lmstudio at ${configuredBaseUrl}`);
            return true;
          }
        }
        if (serverConfig.type === "llamacpp") {
          let sawLlamaCppSignal = false;
          const propsProbe = await this.fetchWithTimeout(`${probeBaseUrl}/props`, 2000, undefined, signal);
          if (propsProbe.aborted) sawAbortedProbe = true;
          if (signal?.aborted) return false;
          if (propsProbe.ok && isLlamaCppPropsResponse(propsProbe.data)) {
            sawLlamaCppSignal = true;
          }
          if (propsProbe.status === 401 || propsProbe.status === 403) {
            sawUnauthorizedProbe = true;
          }

          const modelsUrl = `${probeBaseUrl}${serverConfig.modelsEndpoint}`;
          const modelsProbe = await this.fetchWithTimeout(modelsUrl, 2000, undefined, signal);
          if (modelsProbe.aborted) sawAbortedProbe = true;
          if (signal?.aborted) return false;
          if (modelsProbe.ok && isLlamaCppModelsResponse(modelsProbe.data)) {
            sawLlamaCppSignal = true;
          }
          if (modelsProbe.status === 401 || modelsProbe.status === 403) {
            sawUnauthorizedProbe = true;
            continue;
          }

          const authConfigured = Boolean(this.config.localLlmApiKey) && this.config.localLlmAuthHeader !== false;
          if (!sawLlamaCppSignal || (authConfigured && !modelsProbe.ok)) {
            continue;
          }
        }
        this.isAvailable = true;
        this.detectedType = serverConfig.type;
        this.lastHealthCheck = now;
        log.info(`detected ${serverConfig.type} at ${configuredBaseUrl}`);
        return true;
      }
      if (result.status === 401 || result.status === 403) {
        sawUnauthorizedProbe = true;
      }
    }
    if (signal?.aborted) return false;

    // Generic check if specific detection failed
    try {
      const modelsUrl = `${probeBaseUrl}/v1/models`;
      const result = await this.fetchWithTimeout(modelsUrl, 2000, undefined, signal);
      if (result.aborted) sawAbortedProbe = true;
      if (signal?.aborted) return false;
      if (result.ok) {
        this.isAvailable = true;
        this.detectedType = "generic";
        this.lastHealthCheck = now;
        log.info(`detected generic OpenAI-compatible server at ${configuredBaseUrl}`);
        return true;
      }
      if (result.status === 401 || result.status === 403) {
        sawUnauthorizedProbe = true;
      }
    } catch {
      // Fall through to unavailable
    }

    const wasAvailable = this.isAvailable;
    this.detectedType = null;
    if (sawUnauthorizedProbe) {
      log.warn(
        `local LLM availability probe was unauthorized at ${configuredBaseUrl}; verify localLlmApiKey and localLlmAuthHeader settings`,
      );
    }
    const verdict = resolveUnavailableVerdict({
      baseUrl: configuredBaseUrl,
      sawAbortedProbe,
      wasAvailable,
    });
    this.isAvailable = verdict.cacheVerdict ? false : null;
    this.lastHealthCheck = verdict.cacheVerdict ? now : 0;
    if (verdict.warning) log.warn(verdict.warning);
    log.debug("local LLM not available at", configuredBaseUrl);
    return false;
  }

  /**
   * Try to get context window from LM Studio settings.json as fallback.
   * This reads the defaultContextLength setting which is what LM Studio uses
   * when loading models without explicit context configuration.
   */
  private getContextFromLmStudioSettings(): number | null {
    try {
      const homeDir = this.resolveHomeDir();
      const settingsPath = `${homeDir}/.cache/lm-studio/settings.json`;

      if (!fs.existsSync(settingsPath)) {
        log.debug(`LM Studio settings: file not found at ${settingsPath}`);
        return null;
      }

      const content = fs.readFileSync(settingsPath, "utf-8");
      const settings = JSON.parse(content) as {
        defaultContextLength?: {
          type?: string;
          value?: number;
        };
      };

      if (settings.defaultContextLength?.value) {
        const contextWindow = settings.defaultContextLength.value;
        log.debug(`LM Studio settings: found default context length: ${contextWindow}`);
        return contextWindow;
      }

      return null;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.debug(`LM Studio settings: failed to read - ${errorMsg}`);
      return null;
    }
  }

  /**
   * Try to get context window from LMS CLI (LM Studio specific).
   * Uses --json flag for reliable parsing.
   * Returns null if LMS CLI is not available or model not found.
   */
  private getContextFromLmsCli(modelId: string): number | null {
    try {
      // Prefer the resolved helper: HOME may be absent in launchd environments.
      const homeDir = this.resolveHomeDir();
      const lmsPaths = [
        this.config.localLmsCliPath || "",
        `${homeDir}/.cache/lm-studio/bin/lms`,
        "/usr/local/bin/lms",
        "/opt/homebrew/bin/lms",
      ];

      const lmsPath = lmsPaths.find((p) => p.length > 0 && fs.existsSync(p));
      if (!lmsPath) {
        log.debug(`LMS CLI: not found in standard locations (checked: ${lmsPaths.join(", ")})`);
        return null;
      }

      // Run `lms ps --json` for loaded models; explicit PATH so lms finds its deps
      log.debug(`LMS CLI: running: ${lmsPath} ps --json`);
      const existingPath = readEnvVar("PATH") || "";
      const result = launchProcessSync(lmsPath, ["ps", "--json"], {
        encoding: "utf-8",
        timeout: 5000,
        shell: false, // Don't use shell for JSON output - more reliable
        env: mergeEnv({
          PATH: `${this.config.localLmsBinDir || `${homeDir}/.cache/lm-studio/bin`}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:${existingPath}`,
          HOME: homeDir,
        }),
      });

      if (result.error) {
        log.debug(`LMS CLI: spawn error - ${result.error.message}`);
        return null;
      }

      if (result.stderr && result.stderr.trim()) {
        log.debug(`LMS CLI: stderr - ${result.stderr.slice(0, 200)}`);
      }

      const output = result.stdout || "";
      if (!output.trim()) {
        log.debug("LMS CLI: empty output - LM Studio may not be running or no models loaded");
        return null;
      }

      // Parse JSON output
      let models: Array<{
        identifier?: string;
        modelKey?: string;
        contextLength?: number;
        maxContextLength?: number;
      }>;

      try {
        models = JSON.parse(output) as typeof models;
      } catch (parseErr) {
        log.debug(`LMS CLI: JSON parse error - ${parseErr}`);
        return null;
      }

      if (!Array.isArray(models) || models.length === 0) {
        log.debug("LMS CLI: no models loaded");
        return null;
      }

      // Find the model matching our configured model ID
      const model = models.find((m) =>
        m.identifier === modelId ||
        m.modelKey === modelId ||
        (m.identifier?.includes(modelId.replace(/@\d+bit$/, "")))
      );

      if (!model) {
        log.debug(`LMS CLI: model "${modelId}" not found in loaded models: ${models.map(m => m.identifier).join(", ")}`);
        return null;
      }

      // Use contextLength (actual configured) or fall back to maxContextLength (model max)
      const contextWindow = model.contextLength || model.maxContextLength;

      if (contextWindow) {
        log.info(`LMS CLI detected context window: ${contextWindow} for ${modelId} (max: ${model.maxContextLength})`);
        return contextWindow;
      }

      return null;
    } catch (err) {
      // LMS CLI not available or failed
      const errorMsg = err instanceof Error ? err.message : String(err);
      log.debug(`LMS CLI: failed - ${errorMsg}`);
      return null;
    }
  }

  /**
   * Get full model info from LMS CLI including context length and max context length.
   * Returns null if LMS CLI is unavailable or model not found.
   */
  private getLmsModelInfo(modelId: string): { contextLength: number; maxContextLength: number; identifier: string } | null {
    try {
      const result = launchProcessSync("lms", ["ps", "--json"], {
        encoding: "utf-8",
        timeout: 5000,
        shell: false,
      });

      if (result.error) {
        return null;
      }

      const output = result.stdout || "";
      if (!output.trim()) {
        return null;
      }

      let models: Array<{
        identifier?: string;
        modelKey?: string;
        contextLength?: number;
        maxContextLength?: number;
      }>;

      try {
        models = JSON.parse(output) as typeof models;
      } catch {
        return null;
      }

      if (!Array.isArray(models) || models.length === 0) {
        return null;
      }

      const model = models.find((m) =>
        m.identifier === modelId ||
        m.modelKey === modelId ||
        (m.identifier?.includes(modelId.replace(/@\d+bit$/, "")))
      );

      if (!model || !model.contextLength) {
        return null;
      }

      return {
        contextLength: model.contextLength,
        maxContextLength: model.maxContextLength || model.contextLength,
        identifier: model.identifier || modelId,
      };
    } catch {
      return null;
    }
  }

  /**
   * Get context window for the configured model, using cache if available.
   * This method caches the result to avoid repeated LMS CLI calls.
   * Order: ModelRegistry (persistent) -> memory cache -> LMS CLI -> settings.json
   */
  getCachedContextWindow(modelId: string): number | null {
    const now = Date.now();

    // 1. Check ModelRegistry for persisted context window
    if (this.modelRegistry) {
      const caps = this.modelRegistry.getCapabilities(modelId);
      if (caps.source === "lmstudio" && caps.contextWindow) {
        log.debug(`ModelRegistry: using persisted LM Studio context: ${caps.contextWindow}`);
        // Also update memory cache
        this.cachedLmsContext = caps.contextWindow;
        this.lastLmsCheck = now;
        return caps.contextWindow;
      }
    }

    // 2. Return in-memory cached value if still valid
    if (this.cachedLmsContext && now - this.lastLmsCheck < LocalLlmClient.LMS_CACHE_INTERVAL_MS) {
      log.debug(`LMS CLI: returning in-memory cached context: ${this.cachedLmsContext}`);
      return this.cachedLmsContext;
    }

    // 3. Try LMS CLI (authoritative source)
    const lmsInfo = this.getLmsModelInfo(modelId);
    if (lmsInfo?.contextLength) {
      this.cachedLmsContext = lmsInfo.contextLength;
      this.lastLmsCheck = now;
      // Calculate appropriate output tokens based on context size
      // Use 12.5% of context window, capped at 16K (generous but safe)
      const calculatedOutputTokens = Math.min(Math.floor(lmsInfo.contextLength / 8), 16384);
      const outputTokens = Math.max(calculatedOutputTokens, 4096); // Minimum 4K
      // Persist to ModelRegistry with detected capabilities
      if (this.modelRegistry) {
        this.modelRegistry.setCapabilities(modelId, {
          maxPositionEmbeddings: lmsInfo.maxContextLength || lmsInfo.contextLength,
          contextWindow: lmsInfo.contextLength,
          supportsExtendedContext: (lmsInfo.maxContextLength || lmsInfo.contextLength) > 65536,
          typicalOutputTokens: outputTokens,
          source: "lmstudio",
        });
        log.info(`LMS CLI: Stored capabilities for ${modelId}: ${lmsInfo.contextLength} context, ${outputTokens} output tokens`);
      }
      return lmsInfo.contextLength;
    }

    // Legacy: Try LMS CLI context only (fallback)
    const legacyContext = this.getContextFromLmsCli(modelId);
    if (legacyContext) {
      this.cachedLmsContext = legacyContext;
      this.lastLmsCheck = now;
      // Persist to ModelRegistry with calculated output tokens
      if (this.modelRegistry) {
        const calculatedOutputTokens = Math.min(Math.floor(legacyContext / 8), 16384);
        const outputTokens = Math.max(calculatedOutputTokens, 4096);
        this.modelRegistry.setCapabilities(modelId, {
          maxPositionEmbeddings: legacyContext,
          contextWindow: legacyContext,
          supportsExtendedContext: false,
          typicalOutputTokens: outputTokens,
          source: "lmstudio",
        });
      }
      return legacyContext;
    }

    // 4. Fall back to LM Studio settings.json
    const settingsContext = this.getContextFromLmStudioSettings();
    if (settingsContext) {
      log.info(`LM Studio settings: using default context: ${settingsContext}`);
      this.cachedLmsContext = settingsContext;
      this.lastLmsCheck = now;
      return settingsContext;
    }

    return null;
  }

  /**
   * Clear the LMS context cache. Call this when the model changes.
   */
  clearContextCache(): void {
    this.cachedLmsContext = null;
    this.lastLmsCheck = 0;
    log.debug("LMS CLI: context cache cleared");
  }

  private remainingCooldownMs(now: number = Date.now()): number {
    return Math.max(0, this.cooldownUntilMs - now);
  }

  private scheduleQueueDrain(): void {
    if (this.queueDrainScheduled) return;
    this.queueDrainScheduled = true;

    queueMicrotask(() => {
      this.queueDrainScheduled = false;
      this.startAvailableQueuedRequests();
    });
  }

  /** True when a background-priority request occupies or awaits this client's local lane (issue #2011). */
  isBackgroundLaneContended(): boolean {
    return this.queueProcessing.has("background") || this.requestQueues.background.length > 0;
  }

  private dequeueQueuedRequest(priority: LocalLlmRequestPriority): LocalLlmQueuedRequest | null {
    const next = this.requestQueues[priority].shift();
    return next ?? null;
  }

  private failOpenQueuedRequestsForCooldown(): number {
    let dropped = 0;
    for (const priority of ["recall-critical", "background"] as const) {
      while (this.requestQueues[priority].length > 0) {
        const queued = this.requestQueues[priority].shift();
        queued?.resolve(null);
        dropped += 1;
      }
    }
    return dropped;
  }

  private startAvailableQueuedRequests(): void {
    if (!this.queueProcessing.has("recall-critical")) {
      const nextCritical = this.dequeueQueuedRequest("recall-critical");
      if (nextCritical) {
        this.queueProcessing.add("recall-critical");
        void this.runQueuedRequest(nextCritical);
      }
    }

    if (!this.queueProcessing.has("background")) {
      const nextBackground = this.dequeueQueuedRequest("background");
      if (nextBackground) {
        this.queueProcessing.add("background");
        void this.runQueuedRequest(nextBackground);
      }
    }
  }

  private async runQueuedRequest(next: LocalLlmQueuedRequest): Promise<void> {
    try {
      if (combineClientAbortSignals(next.options.signal, this.shutdownSignal)?.aborted) {
        next.resolve(null);
        return;
      }
      const remainingCooldownMs = this.remainingCooldownMs();
      if (remainingCooldownMs > 0) {
        const additionalDropped = this.failOpenQueuedRequestsForCooldown();
        log.warn(
          `local LLM: cooldown active (${remainingCooldownMs}ms remaining), dropping ${additionalDropped + 1} queued request(s) fail-open`,
        );
        next.resolve(null);
        return;
      }

      let result: LocalLlmChatCompletionResult | null = null;
      try {
        result = await this.runChatCompletionRequest(next.messages, next.options, {
          priority: next.priority,
          enqueuedAtMs: next.enqueuedAtMs,
        });
      } catch (err) {
        log.warn(`local LLM queue drain failed open: ${next.options.redactProviderErrors ? "provider error details redacted" : err instanceof Error ? err.message : String(err)}`);
      }
      next.resolve(result);
    } finally {
      this.queueProcessing.delete(next.priority);
      if (this.requestQueues["recall-critical"].length > 0 || this.requestQueues.background.length > 0) {
        this.scheduleQueueDrain();
      }
    }
  }

  private async runChatCompletionRequest(
    messages: Array<{ role: string; content: string }>,
    options: LocalLlmChatCompletionOptions,
    queueMeta?: { priority: LocalLlmRequestPriority; enqueuedAtMs: number },
  ): Promise<LocalLlmChatCompletionResult | null> {
    log.debug(
      `local LLM chatCompletion: localLlmEnabled=${resolveLocalLlmCapabilities(this.config).localLlm}, model=${this.config.localLlmModel}`,
    );

    const operation = options.operation ?? "unspecified";
    const startedAtMs = Date.now();
    if (queueMeta) {
        log.debug(
          `local LLM queue start: priority=${queueMeta.priority} waitMs=${startedAtMs - queueMeta.enqueuedAtMs} op=${operation}`,
        );
    }

    let chatUrl = "";
    try {
      const signal = combineClientAbortSignals(options.signal, this.shutdownSignal);
      if (signal?.aborted) return null;
      const baseUrl = trimTrailingSlashes(
        this.config.localLlmUrl.replace("localhost", "127.0.0.1"),
      );
      chatUrl = baseUrl.endsWith("/v1")
        ? `${baseUrl}/chat/completions`
        : `${baseUrl}/v1/chat/completions`;
      const isAvailable = await this.checkAvailability(signal, chatUrl, operation);
      if (!isAvailable) {
        log.debug(
          `local LLM: checkAvailability returned false for ${this.config.localLlmUrl} op=${operation}`,
        );
        return null;
      }

      const promptChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
      const requestModel = options.model ?? this.config.localLlmModel;
      const requestBody: LocalLlmChatRequestBody = {
        model: requestModel,
        messages,
        temperature: options.temperature ?? 0.7,
        // Use max_tokens consistent with cloud models
        max_tokens: options.maxTokens ?? 4096,
        stream: false,
      };
      this.nativeSchemaGate.attach(requestBody, options, requestModel);

      // Suppress thinking for operations that benefit from terse output:
      // thinking-capable models default to thinking-on; `chat_template_kwargs:
      // { enable_thinking: false }` skips it. Consolidation keeps thinking on;
      // fast-tier callers can force suppression. Gate on detected backend
      // support (issue #548): strict OpenAI backends reject the extension with
      // 400 — fail open when unidentified.
      const shouldSuppressThinking =
        options.forceDisableThinking === true ||
        ((options.disableThinking ?? this._disableThinking) &&
          THINKING_SUPPRESSED_OPERATIONS.has(operation));
      if (
        shouldSuppressThinking &&
        this.detectedType !== null &&
        THINKING_COMPATIBLE_BACKENDS.has(this.detectedType)
      ) {
        requestBody.chat_template_kwargs = { enable_thinking: false };
      } else if (shouldSuppressThinking && this.detectedType === "ollama") {
        // Ollama's /v1 endpoint silently drops `chat_template_kwargs` and
        // `enable_thinking` — only `reasoning_effort` maps to think-off (issue
        // #1996). Without it thinking models burn reasoning tokens per
        // extraction and retry forever. Empty `localLlmReasoningEffort`
        // disables injection (pre-#1996).
        const effort = this.config.localLlmReasoningEffort;
        if (effort) {
          requestBody.reasoning_effort = effort;
        }
      }

      let requestBodyJson = JSON.stringify(requestBody);
      log.debug(
        `local LLM: sending request to ${chatUrl} with model ${this.config.localLlmModel}`,
      );
      // Avoid logging request bodies by default (can contain sensitive user content).
      log.debug(`local LLM: request body length=${requestBodyJson.length}`);

      // Extraction floors its dispatcher inactivity budgets at fifteen minutes
      // (issue #2148 root cause); the sizing lives with the transport budgets.
      const { effectiveTimeoutMs, transportBudgetMs } = routeBudgets(operation, this.config.localLlmTimeoutMs, options.timeoutMs);
      const maxAttempts = 1 + Math.max(0, this.config.localLlmRetry5xxCount);
      // COS-447: rate-limit responses (429/503/408, LiteLLM cooldown) get their
      // own retry budget with exponential full-jitter backoff, and a process-wide
      // semaphore caps concurrent HTTP attempts. Waits stay bounded by the
      // request timeout so a short caller budget is never stretched.
      const rateLimit = new LocalLlmRateLimitSession(
        formatLocalLlmPoolKey(chatUrl, operation),
        resolveRateLimitSettings(this.config),
        (queueMeta?.priority ?? options.priority) === "recall-critical",
        effectiveTimeoutMs,
      );
      let lastRateLimitDelayMs: number | null = null;
      let response: ChatWireResponse | null = null, responseBody = "";
      let lastAbortError: Error | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        response = null;
        responseBody = "";
        // Wait out the shared endpoint backoff, then take a concurrency slot.
        const gate = await rateLimit.beforeAttempt(signal);
        if (gate.kind === "skip") {
          log.warn(gate.reason === "queue"
            ? `local LLM concurrency queue exceeded the ${effectiveTimeoutMs}ms request budget; skipping request (op=${operation})`
            : `local LLM rate-limit backoff active (${gate.remainingMs}ms remaining); skipping request (op=${operation})`);
          if (options.failureDiag) {
            options.failureDiag.lastError = Object.assign(new Error("local LLM rate limited"), { status: 429 });
            options.failureDiag.sawTransientAttempt = true;
          }
          return null;
        }
        if (gate.kind === "aborted") return null;
        const attemptAbort = new AbortController();
        const onCallerAbort = (): void => {
          attemptAbort.abort(signal?.reason);
        };
        if (signal) {
          if (signal.aborted) {
            onCallerAbort();
          } else {
            signal.addEventListener("abort", onCallerAbort, { once: true });
          }
        }
        const attemptTimeout = setTimeout(() => attemptAbort.abort(), effectiveTimeoutMs);
        const routingHeaders = buildLocalLlmRoutingHeaders(operation, options.priority);
        const postAttempt = (bodyJson: string): Promise<ChatWireResponse> => this.chatTransport.post({
          url: chatUrl,
          headers: this.buildRequestHeaders(routingHeaders),
          body: bodyJson,
          signal: attemptAbort.signal,
          budgetMs: transportBudgetMs,
        });
        try {
          response = await postAttempt(requestBodyJson);
          responseBody = await response.text();
          if (
            response.status === 400 &&
            requestBody.response_format &&
            isUnsupportedJsonSchemaError(`400 ${responseBody}`)
          ) {
            this.nativeSchemaGate.rememberRejection(requestModel);
            // Match gateway degradation without extending this attempt's deadline.
            delete requestBody.response_format;
            requestBodyJson = JSON.stringify(requestBody);
            log.debug("local LLM rejected native JSON schema; retrying without it");
            response = null;
            response = await postAttempt(requestBodyJson);
            responseBody = await response.text();
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (signal?.aborted) {
            response = null;
            lastAbortError = error;
            break;
          }
          if (response && !response.ok) {
            log.debug(`local LLM failed to read ${response.status} response body: ${options.redactProviderErrors ? "details redacted" : error.message}`);
          } else {
            response = null;
            if (!isAbortError(err)) {
              if (options.failureDiag) options.failureDiag.sawTransientAttempt = true;
              throw err;
            }
            lastAbortError = error;
            if (options.failureDiag) options.failureDiag.sawTransientAttempt = true;
            if (attempt >= maxAttempts) break;
            const backoffMs = this.config.localLlmRetryBackoffMs * attempt;
            log.warn(
              `local LLM request aborted: op=${operation} attempt=${attempt}/${maxAttempts} timeoutMs=${effectiveTimeoutMs} model=${this.config.localLlmModel}; retrying after ${backoffMs}ms`,
            );
            if (!(await waitForRetryBackoff(backoffMs, signal))) return null;
            continue;
          }
        } finally {
          clearTimeout(attemptTimeout);
          signal?.removeEventListener("abort", onCallerAbort);
          gate.release();
        }

        if (response.ok) {
          rateLimit.onSuccess();
          break;
        }
        // A transient attempt stays evidence even when a later attempt fails terminally (#3757).
        if (options.failureDiag && (response.status === 408 || response.status === 429 || response.status >= 500))
          options.failureDiag.sawTransientAttempt = true;
        if (response.status >= 500 && attempt < maxAttempts) {
          const nonRecoverableReason = extractNonRecoverableBackendReasonFromErrorText(responseBody);
          if (nonRecoverableReason) {
            this.markBackendUnavailable(
              nonRecoverableReason,
              this.config.localLlm400CooldownMs,
              chatUrl,
              operation,
            );
            this.consecutive400s = 0;
            return null;
          }
        }
        const decision = rateLimit.onResponse(response.status, response.headers?.get("retry-after"), responseBody);
        lastRateLimitDelayMs = decision.kind === "not-rate-limited" ? null : decision.delayMs;
        if (decision.kind === "give-up") break;
        if (decision.kind === "retry") {
          log.warn(`local LLM rate limited: ${response.status}; backing off ${decision.delayMs}ms before retry ${decision.retry}/${rateLimit.settings.retryCount} (op=${operation}, serverHintMs=${decision.hintMs ?? "none"}, consecutive=${decision.consecutive})`);
          attempt -= 1; // own retry budget; the loop top waits out the backoff
          continue;
        }
        // A terminal pool-unavailable 503 must not reach the generic 5xx retry.
        if (isTerminalLocalLlmProxyPoolError(response.status, responseBody)) break;
        if (response.status < 500 || attempt >= maxAttempts) break;

        const backoffMs = this.config.localLlmRetryBackoffMs * attempt;
        log.warn(
          `local LLM request got ${response.status}; retrying (attempt ${attempt + 1}/${maxAttempts}) after ${backoffMs}ms`,
        );
        if (!(await waitForRetryBackoff(backoffMs, signal))) return null;
      }
      log.debug(
        `local LLM: received response, status=${response?.status}, ok=${response?.ok}`,
      );
      if (!response) {
        if (lastAbortError) {
          log.warn(
            `local LLM request aborted after ${maxAttempts} attempt(s): op=${operation} timeoutMs=${effectiveTimeoutMs} model=${this.config.localLlmModel} promptChars=${promptChars} durationMs=${Date.now() - startedAtMs}${queueMeta ? ` waitMs=${startedAtMs - queueMeta.enqueuedAtMs}` : ""}`,
          );
        } else {
          log.warn(
            `local LLM request failed: no response object (op=${operation} model=${this.config.localLlmModel} durationMs=${Date.now() - startedAtMs})`,
          );
        }
        return null;
      }

      if (!response.ok) {
        if (lastRateLimitDelayMs !== null)
          log.warn(`local LLM rate-limit retries exhausted: op=${operation} retries=${rateLimit.retryCount} nextBackoffMs=${lastRateLimitDelayMs}`);
        let reason = "";
        let providerMessage: string | undefined;
        let providerCode: string | undefined;
        try {
          // SAFETY: OpenAI-compatible error envelope; optional fields read defensively.
          const parsed = JSON.parse(responseBody) as { error?: { message?: string; code?: unknown } };
          providerMessage = parsed?.error?.message;
          providerCode = parsed?.error?.code === undefined ? undefined : String(parsed.error.code);
          reason = providerMessage ? ` — ${providerMessage}` : "";
        } catch {
          if (!options.redactProviderErrors) log.debug(`local LLM error body: ${responseBody.slice(0, 500)}`);
        }
        log.warn(
          `local LLM request failed: ${response.status}${options.redactProviderErrors ? "" : ` ${response.statusText}${reason}`} ` +
          `(op=${operation}, model=${this.config.localLlmModel}, url=${chatUrl}, promptChars=${promptChars}, maxTokens=${requestBody.max_tokens as number})`,
        );
        const nonRecoverableReason =
          extractNonRecoverableBackendReason(reason) ??
          extractNonRecoverableBackendReasonFromErrorText(responseBody);
        if (nonRecoverableReason) {
          this.markBackendUnavailable(
            nonRecoverableReason,
            this.config.localLlm400CooldownMs,
            chatUrl,
            operation,
          );
          this.consecutive400s = 0;
          return null;
        }
        // Wrong model name / route (404) is a config or pool mismatch — retrying
        // every lcm-summarize batch pegs the event loop (jarvis-ml #3836).
        if (response.status === 404) {
          const modelRouteFailure =
            extractNonRecoverableBackendReason(reason) ??
            extractNonRecoverableBackendReasonFromErrorText(responseBody);
          if (modelRouteFailure) {
            this.markBackendUnavailable(
              modelRouteFailure,
              this.config.localLlm400CooldownMs,
              chatUrl,
              operation,
            );
            this.consecutive400s = 0;
            return null;
          }
        }
        if (response.status === 400) {
          this.consecutive400s += 1;
          if (this.consecutive400s >= this.config.localLlm400TripThreshold) {
            this.cooldownUntilMs = Date.now() + this.config.localLlm400CooldownMs;
            log.warn(
              `local LLM: entering cooldown for ${this.config.localLlm400CooldownMs}ms ` +
                `after ${this.consecutive400s} consecutive 400 responses`,
            );
            this.consecutive400s = 0;
          }
        } else {
          this.consecutive400s = 0;
        }
        if (options.failureDiag) {
          const lastError = Object.assign(new Error("local LLM http failure"), { status: response.status });
          // Tag a parameter-refusing rejection so classification parks the
          // window as a config failure; sanitized — no provider text (#3757).
          if (isParameterConfigRejection({ code: providerCode, message: providerMessage }))
            Object.assign(lastError, { code: "unsupported_parameter" });
          options.failureDiag.lastError = lastError;
        }
        return null;
      }
      this.consecutive400s = 0;
      this.nativeSchemaGate.recordSuccess(requestBody, requestModel);

      // SAFETY: OpenAI-compatible wire format; every field is optional and read defensively below.
      const data = JSON.parse(responseBody) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string }; finish_reason?: string }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      log.debug(
        `local LLM response: choices=${data.choices?.length}, usage=${JSON.stringify(data.usage)}`,
      );

      // Thinking models (e.g. Qwen 3.5) may put their response in
      // `reasoning_content` and leave `content` empty. Fall back to
      // reasoning_content so engram still gets a usable result.
      const msg = data.choices?.[0]?.message;
      if (options.failureDiag) options.failureDiag.finishReason = data.choices?.[0]?.finish_reason;
      const content = msg?.content || msg?.reasoning_content || "";
      if (!content) {
        log.warn(`local LLM returned empty content.${options.redactProviderErrors ? "" : ` choices=${JSON.stringify(data.choices)?.slice(0, 200)}`}`);
        return null;
      }

      // Estimate tokens if not provided by local LLM
      const usage = data.usage
        ? {
            promptTokens: data.usage.prompt_tokens ?? 0,
            completionTokens: data.usage.completion_tokens ?? 0,
            totalTokens: data.usage.total_tokens ?? 0,
          }
        : this.estimateTokens(messages, content);

      const durationMs = Date.now() - startedAtMs;
      if (resolvePipelineProcessingCapabilities(this.config).slowLog && durationMs >= this.config.slowLogThresholdMs) {
        const promptChars = messages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0);
        const op = options.operation ? ` op=${options.operation}` : "";
        log.warn(
          `SLOW local LLM:${op} durationMs=${durationMs} model=${this.config.localLlmModel} url=${chatUrl} promptChars=${promptChars} outputTokens=${usage.completionTokens} totalTokens=${usage.totalTokens}`,
        );
      }

      log.debug("local LLM: request succeeded, tokens:", usage.totalTokens);
      return { content, usage };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startedAtMs;
      if (isAbortError(err)) {
        log.warn(
          `local LLM request aborted: op=${operation} timeoutMs=${options.timeoutMs ?? this.config.localLlmTimeoutMs} model=${this.config.localLlmModel} durationMs=${durationMs} error=${options.redactProviderErrors ? "provider error details redacted" : errMsg}`,
        );
        return null;
      }
      log.warn(`local LLM request error: op=${operation} error=${options.redactProviderErrors ? "provider error details redacted" : errMsg}`);
      this.isAvailable = false; // Mark as unavailable on non-abort errors
      const nonRecoverableReason = extractNonRecoverableBackendReason(errMsg);
      if (nonRecoverableReason && chatUrl.length > 0) {
        this.markBackendUnavailable(
          nonRecoverableReason,
          this.config.localLlm400CooldownMs,
          chatUrl,
          operation,
        );
      }
      return null;
    } finally {
      if (queueMeta) {
        const finishedAtMs = Date.now();
        const waitMs = startedAtMs - queueMeta.enqueuedAtMs;
        log.debug(
          `local LLM queue finish: priority=${queueMeta.priority} waitMs=${waitMs} runMs=${finishedAtMs - startedAtMs} totalMs=${finishedAtMs - queueMeta.enqueuedAtMs} op=${operation}`,
        );
      }
    }
  }

  /**
   * Query the local LLM server for loaded model information.
   * Returns null if unavailable or if the model is not found.
   */
  async getLoadedModelInfo(): Promise<LocalModelInfo | null> {
    const baseUrl = trimTrailingSlashes(
      this.config.localLlmUrl.replace("localhost", "127.0.0.1"),
    );

    // Handle URL construction - localLlmUrl may already include /v1
    const modelsUrl = baseUrl.endsWith("/v1")
      ? `${baseUrl}/models`
      : `${baseUrl}/v1/models`;
    log.debug(`Fetching model info from ${modelsUrl}`);

    try {
      const result = await this.fetchWithTimeout(modelsUrl, 3000);
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          log.warn(
            `Local LLM: unauthorized while fetching models from ${modelsUrl}; verify localLlmApiKey and localLlmAuthHeader settings`,
          );
        }
        log.warn(`Local LLM: Failed to fetch models from ${modelsUrl} - server returned error`);
        return null;
      }
      if (!result.data) {
        log.warn(`Local LLM: No data returned from ${modelsUrl}`);
        return null;
      }

      const data = result.data as {
        data?: Array<{
          id?: string;
          object?: string;
          owned_by?: string;
          // LM Studio specific fields
          max_context_length?: number;
          max_tokens?: number;
          // Ollama specific
          name?: string;
          details?: {
            parameter_size?: string;
            family?: string;
          };
        }>;
      };

      if (!Array.isArray(data.data) || data.data.length === 0) {
        log.warn("Local LLM returned no models");
        return null;
      }

      // Verbose model listings are noisy on every gateway restart. Keep it debug-only.
      const modelIds = data.data.map((m) => m.id).filter(Boolean);
      log.debug(
        `Local LLM: Found ${modelIds.length} model(s). First 10: ${modelIds.slice(0, 10).join(", ")}`,
      );

      // Find the model matching our configured model ID
      const configuredModel = this.config.localLlmModel;
      let model = data.data.find((m) => m.id === configuredModel);

      // If not found by exact match, try partial match (handle suffixes like @4bit)
      if (!model) {
        model = data.data.find((m) =>
          configuredModel.includes(m.id || "") ||
          (m.id || "").includes(configuredModel.replace(/@\d+bit$/, ""))
        );
      }

      // If still not found, use the first loaded model and warn
      if (!model) {
        model = data.data[0];
        const availablePreview = data.data
          .map((m) => m.id)
          .filter(Boolean)
          .slice(0, 10)
          .join(", ");
        log.warn(
          `Configured model "${configuredModel}" not found in local LLM. ` +
          `Using "${model.id}" instead. Available (first 10): ${availablePreview}`
        );
      }

      // Extract context window - try multiple field names
      let contextWindow = model.max_context_length || model.max_tokens;

      // If API doesn't report context window, try LMS CLI (LM Studio specific)
      if (!contextWindow) {
        log.info("Local LLM: API did not report context window, trying LMS CLI...");
        const lmsContext = this.getCachedContextWindow(model.id || "");
        if (lmsContext) {
          contextWindow = lmsContext;
        }
      }

      this.cachedModelInfo = {
        id: model.id || "unknown",
        contextWindow: contextWindow,
        maxTokens: model.max_tokens,
      };

      log.info(
        `Local LLM model detected: ${this.cachedModelInfo.id}, ` +
        `context window: ${contextWindow?.toLocaleString() || "unknown (may use default)"}`
      );

      return this.cachedModelInfo;
    } catch (err) {
      log.warn(`Failed to fetch model info: ${err}`);
      return null;
    }
  }

  /**
   * Check if the configured model is available and get its actual context window.
   * Warns if there's a mismatch between expected and actual context.
   */
  async validateModelConfig(expectedContextWindow?: number): Promise<{
    available: boolean;
    actualContextWindow?: number;
    warnings: string[];
  }> {
    const warnings: string[] = [];

    const modelInfo = await this.getLoadedModelInfo();
    if (!modelInfo) {
      return { available: false, warnings: ["Could not query local LLM for model info"] };
    }

    // If we have expected context and the server reports one, check for mismatch
    if (expectedContextWindow && modelInfo.contextWindow) {
      if (modelInfo.contextWindow < expectedContextWindow) {
        warnings.push(
          `Context window mismatch: Model ${modelInfo.id} supports ${modelInfo.contextWindow.toLocaleString()} tokens, ` +
          `but engram is configured for ${expectedContextWindow.toLocaleString()}. ` +
          `Set localLlmMaxContext: ${modelInfo.contextWindow} in config to avoid errors.`
        );
      }
    }

    // Warn if server doesn't report context window (common with some local LLM setups)
    if (!modelInfo.contextWindow) {
      warnings.push(
        `Local LLM server did not report context window for ${modelInfo.id}. ` +
        `If you get "context length exceeded" errors, set localLlmMaxContext in config.`
      );
    }

    return {
      available: true,
      actualContextWindow: modelInfo.contextWindow,
      warnings,
    };
  }

  /**
   * Make a chat completion request to local LLM
   */
  async chatCompletion(
    messages: Array<{ role: string; content: string }>,
    options: LocalLlmChatCompletionOptions = {},
  ): Promise<LocalLlmChatCompletionResult | null> {
    if (!resolveLocalLlmCapabilities(this.config).localLlm) {
      log.debug("local LLM: disabled, returning null");
      return null;
    }

    const remainingMs = this.remainingCooldownMs();
    if (remainingMs > 0) {
      log.debug(`local LLM: cooldown active (${remainingMs}ms remaining), skipping request`);
      return null;
    }
    if (options.priority) {
      const priority = options.priority;
      const signal = combineClientAbortSignals(options.signal, this.shutdownSignal);
      return await new Promise<LocalLlmChatCompletionResult | null>((resolve) => {
        let settled = false;
        let onAbort: (() => void) | undefined;
        const finish = (value: LocalLlmChatCompletionResult | null): void => {
          if (settled) return;
          settled = true;
          if (onAbort) signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const queued: LocalLlmQueuedRequest = {
          messages,
          options,
          priority,
          enqueuedAtMs: Date.now(),
          resolve: finish,
        };
        onAbort = () => {
          const queue = this.requestQueues[priority];
          const index = queue.indexOf(queued);
          if (index >= 0) queue.splice(index, 1);
          finish(null);
        };
        this.requestQueues[priority].push(queued);
        if (signal?.aborted) onAbort();
        else if (signal) signal.addEventListener("abort", onAbort, { once: true });
        this.scheduleQueueDrain();
      });
    }

    return await this.runChatCompletionRequest(messages, options);
  }
  /**
   * Estimate tokens when local LLM does not return usage stats.
   */
  private estimateTokens(
    messages: Array<{ role: string; content: string }>,
    response: string
  ): { promptTokens: number; completionTokens: number; totalTokens: number } {
    const promptTokens = messages.reduce((sum, message) => sum + estimateTokenCount(message.content), 0);
    const completionTokens = estimateTokenCount(response);

    return {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }

  /**
   * Try local LLM first, fallback to cloud provider if configured
   */
  async withFallback<T>(
    localOperation: () => Promise<T | null>,
    fallbackOperation: () => Promise<T>,
    operationName: string
  ): Promise<T> {
    // Try local LLM first if enabled
    if (resolveLocalLlmCapabilities(this.config).localLlm) {
      const localResult = await localOperation();
      if (localResult !== null) {
        log.debug(`${operationName}: used local LLM`);
        return localResult;
      }

      // Local failed or unavailable
      if (this.config.localLlmFallback) {
        log.info(`${operationName}: local LLM unavailable, falling back to cloud`);
      } else {
        throw new Error(`${operationName}: local LLM unavailable and fallback disabled`);
      }
    }

    // Use fallback (cloud provider)
    return fallbackOperation();
  }
}
