import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

// Leaf submodule (not the `@remnic/core` barrel) so the omp pre-bundle's
// `bun build` does not pull the rest of core — including the LanceDB native
// asset — into the extension bundle. See PR #1641.
import { expandTildePath } from "@remnic/core/utils/path";

import { REMNIC_PI_EXTENSION_DIR_NAME, resolvePiAgentHome } from "./paths.js";

export interface RemnicPiConfig {
  remnicDaemonUrl: string;
  authToken?: string;
  namespace?: string;
  /**
   * Writer identity sent as the `x-engram-principal` request header, stamped on
   * every turn as `sessionOwnerPrincipal`. Honored only when the daemon has
   * `server.trustPrincipalHeader` enabled; unset keeps the daemon's
   * `server.principal` default.
   */
  principal?: string;
  recallMode: "auto" | "minimal" | "full" | "graph_mode" | "no_recall";
  recallTopK: number;
  recallBudgetChars: number;
  recallEnabled: boolean;
  observeEnabled: boolean;
  observeSkipExtraction: boolean;
  compactionEnabled: boolean;
  mcpToolsEnabled: boolean;
  statusEnabled: boolean;
  requestTimeoutMs: number;
  startupRequestTimeoutMs: number;
  /**
   * Per-turn request budget for observe/recall. MUST stay below the host's
   * in-handler kill budget (Pi/omp kills handlers at 30 s). Defaults to 20 s,
   * capped at 25 s so a misconfiguration can never produce a structurally
   * unsatisfiable timeout (issue #1626).
   */
  turnRequestTimeoutMs: number;
  /**
   * A positive value limits the first turn's wait for semantic recall in ms.
   * If the budget expires, recall continues for the next turn.
   * Zero waits for recall within the turn request budget left after the startup probe join.
   */
  firstTurnRecallBudgetMs: number;
  /**
   * Soft cap on a single observe POST body in bytes. The client chunks observe
   * batches to stay under this; individual oversized messages are truncated
   * with a marker. Defaults to 100 KiB, safely under the daemon's default
   * 128 KiB `maxBodyBytes` (issue #1600).
   */
  observeMaxBytes: number;
  /**
   * Maximum retry attempts for observe/recall on transient connection-level
   * failures (socket close, ECONNRESET, EPIPE). Observe is dedupe-safe so
   * retrying is harmless (issue #1602).
   */
  observeMaxRetries: number;
  /**
   * File backing the durable observe outbox (capacity refusals and ambiguous
   * failures queue here until the daemon accepts them). Empty/undefined
   * resolves to `<pi agent home>/remnic/observe-outbox.jsonl`.
   */
  observeOutboxPath?: string;
  /**
   * The durable observe outbox's in-memory spill threshold: entries beyond
   * this bound spill to disk segments, so raising it delays the spill rather
   * than increasing total retention. Size it for memory and disk alike; the
   * default 5000 rides out a long daemon outage without spilling early.
   */
  observeOutboxMaxEntries?: number;
  /**
   * Cooldown base for the daemon-reachability circuit breaker. When observe/
   * recall fails on a timeout or connection error, subsequent turns skip fast
   * for an exponentially growing window starting at this value (issue #1626).
   */
  daemonCooldownMs: number;
  /**
   * Number of explicit recall timeout errors in the last {@link recallTimeoutWindow}
   * recall calls that pause automatic recall until the fixed 5 minute cooldown elapses.
   */
  recallTimeoutThreshold: number;
  /**
   * Size of the rolling window of recent recall calls used by the recall-timeout
   * circuit breaker.
   */
  recallTimeoutWindow: number;
}

export interface LoadConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_CONFIG: RemnicPiConfig = {
  remnicDaemonUrl: "http://127.0.0.1:4318",
  recallMode: "auto",
  recallTopK: 8,
  recallBudgetChars: 12000,
  recallEnabled: true,
  observeEnabled: true,
  observeSkipExtraction: false,
  compactionEnabled: true,
  mcpToolsEnabled: true,
  statusEnabled: true,
  requestTimeoutMs: 60000,
  startupRequestTimeoutMs: 1000,
  // Default 20 s is comfortably under the Pi/omp 30 s handler budget (#1626).
  turnRequestTimeoutMs: 20000,
  firstTurnRecallBudgetMs: 0,
  // Default 100 KiB leaves headroom under the daemon's 128 KiB default (#1600).
  observeMaxBytes: 102400,
  observeMaxRetries: 2,
  // Durable outbox capacity: the daemon refuses captures while its extraction
  // buffer is full, and every refusal queues here. The outbox never evicts:
  // entries beyond the bound spill to disk segments, and the only loss path
  // is an enqueue throw when a spill write fails. 200 spilled too early
  // during the 2026-11-22 fleet outage; 5000 keeps the hot file small.
  observeOutboxMaxEntries: 5000,
  // Base cooldown for the circuit breaker; doubles on consecutive failures (#1626).
  daemonCooldownMs: 5000,
  // Recall-timeout circuit breaker: 7 timeouts in the last 10 recall calls pause recall for a 5 minute cooldown.
  recallTimeoutThreshold: 7,
  recallTimeoutWindow: 10,
};

function defaultConfigPath(env: NodeJS.ProcessEnv): string {
  return path.join(resolvePiAgentHome(env), "extensions", REMNIC_PI_EXTENSION_DIR_NAME, "remnic.config.json");
}

function coerceBoolean(value: unknown, fallback: boolean, fieldName: string): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  throw new Error(`Invalid boolean value for Remnic Pi config field ${fieldName}`);
}

function coercePositiveInt(value: unknown, fallback: number, max: number, fieldName: string): number {
  if (value === undefined || value === null || value === "") return fallback;
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return fallback;
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 1 to ${max}`);
    }
    parsed = Number(trimmed);
  } else {
    throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 1 to ${max}`);
  }
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 1 to ${max}`);
  }
  return parsed;
}

/**
 * Like {@link coercePositiveInt} but allows 0, for knobs where 0 is a
 * meaningful "disabled" value (e.g. observeMaxRetries). Still rejects
 * negatives, non-integers, and values above the cap.
 */
function coerceNonNegativeInt(value: unknown, fallback: number, max: number, fieldName: string): number {
  if (value === undefined || value === null || value === "") return fallback;
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return fallback;
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 0 to ${max}`);
    }
    parsed = Number(trimmed);
  } else {
    throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 0 to ${max}`);
  }
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) {
    throw new Error(`Invalid numeric value for Remnic Pi config field ${fieldName}: expected an integer from 0 to ${max}`);
  }
  return parsed;
}

function coerceOptionalNonEmptyString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  throw new Error(`Invalid string value for Remnic Pi config field ${fieldName}`);
}

function coerceOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  throw new Error(`Invalid string value for Remnic Pi config field ${fieldName}`);
}

function coerceOptionalHttpUrl(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Invalid URL value for Remnic Pi config field ${fieldName}: expected an http or https URL`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimTrailingSlashes(trimmed);
  } catch {
    // Fall through to the shared error below.
  }
  throw new Error(`Invalid URL value for Remnic Pi config field ${fieldName}: expected an http or https URL`);
}

function coerceRecallMode(value: unknown): RemnicPiConfig["recallMode"] {
  if (value === undefined || value === null || value === "") return DEFAULT_CONFIG.recallMode;
  if (
    value === "minimal" ||
    value === "full" ||
    value === "graph_mode" ||
    value === "no_recall" ||
    value === "auto"
  ) {
    return value;
  }
  throw new Error(`Invalid recallMode value for Remnic Pi config: ${JSON.stringify(value)}`);
}

const PRINCIPAL_MAX_CHARS = 128;
/**
 * Client-side mirror of the daemon's trusted-header contract, tightened to
 * printable ASCII because fetch `Headers` carries a ByteString: a value like
 * `writer-α` would throw inside Headers.set on every request (#3461 review).
 * No whitespace, control chars, path separators, or `..`.
 */
function isSendablePrincipal(value: string): boolean {
  if (value.length === 0 || value.length > PRINCIPAL_MAX_CHARS) return false;
  if (/[\s\/\\]|\.{2}/.test(value)) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function assertSendablePrincipal(value: string, fieldName: string): string {
  if (!isSendablePrincipal(value)) {
    throw new Error(
      `Invalid principal for Remnic Pi config field ${fieldName}: must be 1-128 printable ASCII chars with no whitespace or path separators`,
    );
  }
  return value;
}

/**
 * Last-resort writer identity when no explicit principal is configured: a
 * herdr-style pane id from the agent process env joined to this host, so a
 * fleet of panes on one machine self-labels as `w7F:p1@host` with zero config.
 */
function deriveWriterPrincipal(env: NodeJS.ProcessEnv): string | undefined {
  const pane = env.HERDR_PANE_ID?.trim();
  if (!pane) return undefined;
  try {
    const host = hostname().trim();
    return host ? `${pane}@${host}` : pane;
  } catch {
    return pane;
  }
}

function readConfigFile(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error("expected a JSON object");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to load Remnic Pi config at ${configPath}: ${reason}`);
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

export function resolveConfigPath(options: LoadConfigOptions = {}): string {
  const env = options.env ?? process.env;
  // REMNIC_PI_CONFIG keeps precedence for upstream Pi; REMNIC_OMP_CONFIG lets an
  // omp (oh-my-pi) direct load (`omp -e npm:@remnic/plugin-pi`) point the shared
  // runtime module at its own config without an explicit configPath. Connector
  // installs always pass an explicit configPath, so this only affects direct loads.
  return expandTildePath(
    options.configPath || env.REMNIC_PI_CONFIG || env.REMNIC_OMP_CONFIG || defaultConfigPath(env),
  );
}

// Mirror the plugin-agy/plugin-devin transport safeguard (#3456, #3438): the
// bearer token must never travel plain http:// to a non-loopback host unless
// REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1 is set explicitly (warn + proceed).
function applyCleartextHttpGate(daemonUrl: string, env: NodeJS.ProcessEnv): string {
  let parsed: URL;
  try {
    parsed = new URL(daemonUrl);
  } catch {
    return daemonUrl; // already rejected by coerceOptionalHttpUrl
  }
  if (parsed.protocol !== "http:") return daemonUrl;
  const bare = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const loopback = bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
  if (loopback) return daemonUrl;
  if (env.REMNIC_MCP_ALLOW_CLEARTEXT_HTTP === "1") {
    // Redact userinfo/path/query/fragment: only the origin is safe to echo.
    process.stderr.write(
      `remnic-plugin-pi: WARNING: daemon URL ${parsed.origin} uses plain http:// to a non-loopback host (${parsed.hostname}); the bearer token will be sent cleartext because REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1 is set.\n`,
    );
    return daemonUrl;
  }
  throw new Error(
    `Invalid daemon URL ${parsed.origin}: plain http:// to a non-loopback host (${parsed.hostname}) would send the bearer token cleartext. ` +
      "Use https:// or a loopback address (http://localhost / http://127.0.0.x), or set REMNIC_MCP_ALLOW_CLEARTEXT_HTTP=1 on a trusted network.",
  );
}

// Apply the cleartext gate to a programmatically supplied config; loadConfig
// already gates its own result, so callers skip this on that path (avoids a
// double opt-in warning).
export function gateDirectConfigDaemonUrl(config: RemnicPiConfig, env: NodeJS.ProcessEnv): void {
  // Direct config bypasses loadConfig's coercion, and the gate's parse-error
  // catch would otherwise return a malformed URL (e.g. "http:") un-gated.
  const coerced = coerceOptionalHttpUrl(config.remnicDaemonUrl, "remnicDaemonUrl");
  if (coerced === undefined) {
    throw new Error("Invalid remnicDaemonUrl: expected an http or https URL");
  }
  config.remnicDaemonUrl = applyCleartextHttpGate(coerced, env);
}

export function loadConfig(options: LoadConfigOptions = {}): RemnicPiConfig {
  const env = options.env ?? process.env;
  const fileConfig = readConfigFile(resolveConfigPath(options));
  const daemonUrl = applyCleartextHttpGate(
    coerceOptionalHttpUrl(fileConfig.remnicDaemonUrl, "remnicDaemonUrl") ??
      coerceOptionalHttpUrl(env.REMNIC_DAEMON_URL, "REMNIC_DAEMON_URL") ??
      DEFAULT_CONFIG.remnicDaemonUrl,
    env,
  );
  const authToken =
    coerceOptionalString(fileConfig.authToken, "authToken") ??
    coerceOptionalString(env.REMNIC_PI_AUTH_TOKEN, "REMNIC_PI_AUTH_TOKEN");
  const namespace = coerceOptionalNonEmptyString(fileConfig.namespace, "namespace");
  const filePrincipal = coerceOptionalNonEmptyString(fileConfig.principal, "principal");
  const envPrincipal = coerceOptionalString(env.REMNIC_PI_PRINCIPAL, "REMNIC_PI_PRINCIPAL");
  const explicitPrincipal = filePrincipal ?? envPrincipal;
  const derivedPrincipal = explicitPrincipal === undefined ? deriveWriterPrincipal(env) : undefined;
  // Validate the winner only: a bad explicit value is a config error; a bad
  // derived value just means this process cannot self-label, so it degrades
  // to unset rather than breaking pane startup (#3461 review).
  const principal =
    explicitPrincipal !== undefined
      ? assertSendablePrincipal(explicitPrincipal, filePrincipal !== undefined ? "principal" : "REMNIC_PI_PRINCIPAL")
      : derivedPrincipal !== undefined && isSendablePrincipal(derivedPrincipal)
        ? derivedPrincipal
        : undefined;

  const requestTimeoutMs = coercePositiveInt(
    fileConfig.requestTimeoutMs,
    DEFAULT_CONFIG.requestTimeoutMs,
    60_000,
    "requestTimeoutMs",
  );
  // When turnRequestTimeoutMs is not explicitly set, derive it from the
  // configured requestTimeoutMs (capped at the default turn budget) so an
  // existing install that lowered requestTimeoutMs below 20s keeps its tighter
  // per-turn budget instead of being silently raised back to 20s (codex review).
  const turnFallback = Math.min(requestTimeoutMs, DEFAULT_CONFIG.turnRequestTimeoutMs);
  const turnRequestTimeoutMs = coercePositiveInt(
    fileConfig.turnRequestTimeoutMs,
    turnFallback,
    25_000,
    "turnRequestTimeoutMs",
  );
  const recallTimeoutThreshold = coercePositiveInt(
    fileConfig.recallTimeoutThreshold,
    DEFAULT_CONFIG.recallTimeoutThreshold,
    1000,
    "recallTimeoutThreshold",
  );
  const recallTimeoutWindow = coercePositiveInt(
    fileConfig.recallTimeoutWindow,
    DEFAULT_CONFIG.recallTimeoutWindow,
    1000,
    "recallTimeoutWindow",
  );
  if (recallTimeoutThreshold > recallTimeoutWindow) {
    throw new Error(
      `Invalid recall timeout circuit breaker config: threshold (${recallTimeoutThreshold}) cannot exceed window (${recallTimeoutWindow})`,
    );
  }

  return {
    remnicDaemonUrl: daemonUrl,
    authToken,
    namespace,
    principal,
    recallMode: coerceRecallMode(fileConfig.recallMode),
    recallTopK: coercePositiveInt(fileConfig.recallTopK, DEFAULT_CONFIG.recallTopK, 50, "recallTopK"),
    recallBudgetChars: coercePositiveInt(fileConfig.recallBudgetChars, DEFAULT_CONFIG.recallBudgetChars, 64000, "recallBudgetChars"),
    recallEnabled: coerceBoolean(fileConfig.recallEnabled, DEFAULT_CONFIG.recallEnabled, "recallEnabled"),
    observeEnabled: coerceBoolean(fileConfig.observeEnabled, DEFAULT_CONFIG.observeEnabled, "observeEnabled"),
    observeSkipExtraction: coerceBoolean(fileConfig.observeSkipExtraction, DEFAULT_CONFIG.observeSkipExtraction, "observeSkipExtraction"),
    compactionEnabled: coerceBoolean(fileConfig.compactionEnabled, DEFAULT_CONFIG.compactionEnabled, "compactionEnabled"),
    mcpToolsEnabled: coerceBoolean(fileConfig.mcpToolsEnabled, DEFAULT_CONFIG.mcpToolsEnabled, "mcpToolsEnabled"),
    statusEnabled: coerceBoolean(fileConfig.statusEnabled, DEFAULT_CONFIG.statusEnabled, "statusEnabled"),
    requestTimeoutMs,
    startupRequestTimeoutMs: coercePositiveInt(
      fileConfig.startupRequestTimeoutMs,
      DEFAULT_CONFIG.startupRequestTimeoutMs,
      60_000,
      "startupRequestTimeoutMs",
    ),
    turnRequestTimeoutMs,
    firstTurnRecallBudgetMs: coerceNonNegativeInt(
      fileConfig.firstTurnRecallBudgetMs,
      DEFAULT_CONFIG.firstTurnRecallBudgetMs,
      25_000,
      "firstTurnRecallBudgetMs",
    ),
    observeMaxBytes: coercePositiveInt(
      fileConfig.observeMaxBytes,
      DEFAULT_CONFIG.observeMaxBytes,
      8_388_608,
      "observeMaxBytes",
    ),
    observeMaxRetries: coerceNonNegativeInt(fileConfig.observeMaxRetries, DEFAULT_CONFIG.observeMaxRetries, 5, "observeMaxRetries"),
    observeOutboxPath: coerceOptionalString(fileConfig.observeOutboxPath, "observeOutboxPath"),
    observeOutboxMaxEntries: coercePositiveInt(
      fileConfig.observeOutboxMaxEntries,
      DEFAULT_CONFIG.observeOutboxMaxEntries ?? 5000,
      100_000,
      "observeOutboxMaxEntries",
    ),
    daemonCooldownMs: coercePositiveInt(fileConfig.daemonCooldownMs, DEFAULT_CONFIG.daemonCooldownMs, 60_000, "daemonCooldownMs"),
    recallTimeoutThreshold,
    recallTimeoutWindow,
  };
}
