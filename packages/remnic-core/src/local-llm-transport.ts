import {
  Agent,
  EnvHttpProxyAgent,
  MockAgent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  type Dispatcher,
  type Response as UndiciResponse,
} from "undici";

import { log } from "./logger.js";

/**
 * Transport floor for the extraction route (issue #2148 root cause):
 * extraction completions routinely run past undici's default 300s header
 * budget, and the generic `localLlmTimeoutMs` ceiling is sized for chat. The
 * extraction operation's dispatcher inactivity budgets are floored at this
 * value; the call's abort budget still follows the ceiling/operator bound and
 * the caller's own cancellation signal still ends the request early.
 */
export const EXTRACTION_MIN_TRANSPORT_BUDGET_MS = 900_000;

/**
 * Route-sized budgets: the generic ceiling is `min(ceiling, operator)`,
 * except the extraction route, whose dispatcher inactivity budgets are
 * floored at EXTRACTION_MIN_TRANSPORT_BUDGET_MS (extraction completions
 * routinely outlast chat-sized budgets; issue #2148 root cause). The abort
 * budget (effectiveTimeoutMs) is not floored.
 */
export interface RouteBudgets {
  effectiveTimeoutMs: number;
  transportBudgetMs: number;
}

export function routeBudgets(
  operation: string,
  ceilingMs: number,
  operatorMs?: number,
): RouteBudgets {
  const routeFloorMs =
    operation === "extraction" ? EXTRACTION_MIN_TRANSPORT_BUDGET_MS : 0;
  const operatorBudgetMs = operatorMs ?? ceilingMs;
  // The operator's budget (the signal's ceiling) bounds the call; the floor
  // widens only the transport's inactivity budgets, so a proxyline host's
  // 300s dispatcher cap cannot dead-letter a longer configured budget.
  const effectiveTimeoutMs = Math.min(ceilingMs, operatorBudgetMs);
  const transportBudgetMs = routeFloorMs
    ? Math.max(ceilingMs, routeFloorMs)
    : ceilingMs;
  return { effectiveTimeoutMs, transportBudgetMs };
}

/** The standard egress-proxy environment variables, undici's lowercase-first
 * read order (the `lower ?? upper` read inside EnvHttpProxyAgent). */
const HTTP_PROXY_KEYS = ["http_proxy", "HTTP_PROXY"] as const;
const HTTPS_PROXY_KEYS = ["https_proxy", "HTTPS_PROXY"] as const;
const NO_PROXY_KEYS = ["no_proxy", "NO_PROXY"] as const;
const PROXY_ENV_KEYS = [...HTTP_PROXY_KEYS, ...HTTPS_PROXY_KEYS] as const;

function envValue(keys: readonly string[]): string | undefined {
  // An empty variable must not hide a later one: HTTPS_PROXY="" means "unset",
  // not "the proxy is the empty string".
  for (const key of keys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * The egress-proxy environment after resolution: lowercase-first read order
 * with empty values treated as unset. The same resolved values are handed
 * to EnvHttpProxyAgent's overrides, so the gate and the pool can never
 * disagree about which proxy applies (undici's own read skips only unset
 * variables — an empty lowercase value would hide a set uppercase one).
 */
export interface ResolvedProxyEnv {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}

export function resolveProxyEnv(): ResolvedProxyEnv {
  return {
    httpProxy: envValue(HTTP_PROXY_KEYS),
    httpsProxy: envValue(HTTPS_PROXY_KEYS),
    noProxy: envValue(NO_PROXY_KEYS),
  };
}

function proxyUriFromEnv(): string | undefined {
  const { httpsProxy, httpProxy } = resolveProxyEnv();
  return httpsProxy ?? httpProxy;
}

/** undici's DEFAULT_PORTS for the schemes the local endpoint uses. */
function defaultPortFor(protocol: string): number {
  return protocol === "http:" ? 80 : protocol === "https:" ? 443 : 0;
}

/**
 * EnvHttpProxyAgent's `#shouldProxy` semantics, mirrored: true when `url`'s
 * host and port are exempt from the proxy environment via NO_PROXY/no_proxy.
 */
function noProxyBypasses(url: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  if (noProxy === "*") return true;
  let hostname: string;
  let port: number;
  try {
    const parsed = new URL(url);
    hostname = parsed.host.replace(/:\d*$/, "").toLowerCase();
    port = Number.parseInt(parsed.port, 10) || defaultPortFor(parsed.protocol);
  } catch {
    return false;
  }
  for (const entry of noProxy.split(/[,\s]/)) {
    if (!entry) continue;
    const hostPort = entry.match(/^(.+):(\d+)$/);
    const entryHost = (hostPort ? hostPort[1] : entry).toLowerCase();
    const entryPort = hostPort ? Number.parseInt(hostPort[2], 10) : 0;
    if (entryPort && entryPort !== port) continue;
    if (!/^[.*]/.test(entryHost)) {
      if (hostname === entryHost) return true;
    } else if (hostname.endsWith(entryHost.replace(/^\*/, ""))) {
      return true;
    }
  }
  return false;
}

/**
 * The per-request init shape the transport hands fetch: undici's RequestInit
 * (minus the body union this client never uses — chat bodies are strings)
 * plus the dispatcher the #2148 fix passes per request.
 */
export type TransportRequestInit = Omit<RequestInit, "body" | "dispatcher"> & {
  body?: string;
  dispatcher?: Dispatcher;
};

/**
 * True when `err` or its cause chain (node 26 wraps dispatch failures in
 * TypeError("fetch failed")) carries undici's UND_ERR_INVALID_ARG — the
 * runtime's rejection of a per-request dispatcher.
 */
export function isInvalidDispatcherArg(err: Error): boolean {
  let current: unknown = err;
  for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
    // SAFETY: undici codes ride NodeJS.ErrnoException-style `code` and `cause` members.
    const errno = current as NodeJS.ErrnoException;
    if (errno.code === "UND_ERR_INVALID_ARG") return true;
    current = errno.cause;
  }
  return false;
}

/**
 * Either wire response: the runtime's (global fetch) or undici's (the
 * dispatcher-carrying fallback for runtimes that reject per-request
 * dispatchers). Every consumer only reads ok/status/headers/text/json.
 */
export type ChatWireResponse = Response | UndiciResponse;

/**
 * Wire transport for local LLM chat completions.
 *
 * Split out of `local-llm.ts` so the client module keeps prompt and
 * response semantics while connection budgets live in one place.
 */

export interface ChatCompletionRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  /**
   * Ceiling for this endpoint, i.e. `localLlmTimeoutMs`. Sizes the
   * connection's inactivity budgets. Per-request budgets below the ceiling
   * stay enforced by `signal`.
   */
  budgetMs: number;
}

/**
 * Is this undici's stock pooling `Agent` — the transport we may widen?
 *
 * `instanceof` alone is not enough: Node's global fetch is backed by its
 * OWN bundled copy of undici, so the dispatcher parked on the well-known
 * global symbol is an `Agent` from a different copy than the one we import,
 * and cross-copy `instanceof` is false. Fall back to the constructor name,
 * which is stable across copies and still distinguishes `ProxyAgent` and
 * `MockAgent` from the stock pool.
 */
function isPlainPoolingAgent(dispatcher: unknown): boolean {
  if (dispatcher instanceof Agent) return true;
  if (!dispatcher || typeof dispatcher !== "object") return false;
  const ctor = (dispatcher as { constructor?: unknown }).constructor;
  if (!ctor || typeof ctor !== "function") return false;
  return ctor.name === "Agent";
}

/**
 * REMNIC_LOCAL_LLM_DIRECT=1 declares that the local endpoint is reached
 * directly. Availability probes use this shared plain pool in that mode so they
 * take the same route as chat requests; `undefined` keeps the global dispatcher.
 */
let directProbeAgent: Agent | null = null;
export function directProbeDispatcher(): Agent | undefined {
  if (process.env.REMNIC_LOCAL_LLM_DIRECT !== "1") return undefined;
  directProbeAgent ??= new Agent();
  return directProbeAgent;
}

/**
 * Connection pool whose header/body inactivity budgets track the configured
 * request budget.
 *
 * Node's global fetch runs on undici, which applies a default
 * `headersTimeout` and `bodyTimeout` of 300s. A non-streaming completion
 * sends its response headers only once generation finishes, so any
 * completion slower than 300s died with a bare `fetch failed` no matter how
 * high `localLlmTimeoutMs` was set — the configured budget was dead letter
 * past five minutes (issue #2148).
 *
 * One pool per client is enough: it is keyed on the ceiling and rebuilt when
 * that changes.
 */
export class ChatTransport {
  private agent: Agent | null = null;
  private agentBudgetMs: number | null = null;
  private warnedAboutCustomDispatcher = false;
  /** Chained proxy pool: the proxyline stays in the path with widened budgets. */
  private proxyAgent: EnvHttpProxyAgent | null = null;
  private proxyKey: string | null = null;

  /**
   * The widened pool, or `undefined` when the process installed its own
   * transport that we must not displace.
   *
   * A deployment can route the local endpoint through a process-wide
   * dispatcher — an agent runtime's managed proxy ("proxyline") or a custom
   * connect/TLS/DNS transport.
   *
   * - When the standard egress-proxy environment variables name the proxy,
   *   the transport chains its own `ProxyAgent` over that URI with the
   *   widened budgets: the proxyline stays in the path and the budgets take
   *   effect. This is the issue-#2148 root cause fix — the managed proxyline
   *   dispatcher kept undici's 300s `headersTimeout`, so extraction
   *   completions slower than five minutes died.
   * - A NO_PROXY/no_proxy exemption on the request host routes it direct,
   *   but a plain direct pool cannot reproduce a custom dispatcher's
   *   DNS/connect/TLS logic — the installed transport stays in place.
   * - With no proxy environment to mirror, the installed dispatcher is left
   *   alone and the 300s cap stands — only its owner knows how to rebuild
   *   it. The trade-off is logged once.
   * - `REMNIC_LOCAL_LLM_DIRECT=1` declares the local endpoint is reached
   *   directly even though a global dispatcher exists; the widened direct
   *   pool is used, bypassing the proxy.
   *
   * A `MockAgent` is excluded by the same check, so test transports keep
   * working.
   */
  dispatcherFor(budgetMs: number, url?: string): Agent | EnvHttpProxyAgent | undefined {
    const normalized = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
    const installed = getGlobalDispatcher();
    const custom = !isPlainPoolingAgent(installed);
    // A MockAgent is a test transport: it is left in place like any other
    // dispatcher the transport cannot mirror. The constructor-name check
    // covers a MockAgent from a different undici copy than the one we import
    // (same reason isPlainPoolingAgent checks ctor.name).
    const installedIsMock =
      custom && (installed instanceof MockAgent || installed.constructor.name === "MockAgent");
    if (custom && process.env.REMNIC_LOCAL_LLM_DIRECT !== "1") {
      const proxyEnv = installedIsMock ? undefined : resolveProxyEnv();
      const proxyUri = proxyEnv ? proxyEnv.httpsProxy ?? proxyEnv.httpProxy : undefined;
      if (proxyUri) {
        if (url && noProxyBypasses(url, proxyEnv?.noProxy)) {
          // The environment routes this host direct — but a fresh direct pool
          // cannot reproduce the installed transport's custom DNS/connect
          // logic, so it stays. The 300s trade-off is logged once.
          if (!this.warnedAboutCustomDispatcher) {
            this.warnedAboutCustomDispatcher = true;
            log.debug(
              "local LLM: NO_PROXY exempts the local endpoint from the proxy environment; " +
                "leaving the installed custom dispatcher in place. " +
                "localLlmTimeoutMs above that dispatcher's headersTimeout will not take effect.",
            );
          }
          return undefined;
        }
        // The chained agent's behavior tracks the whole proxy environment, so
        // the cache key must too: a changed HTTP_PROXY or NO_PROXY with a
        // steady HTTPS_PROXY must not hand back the stale pool.
        const key = [
          proxyUri,
          ...PROXY_ENV_KEYS.map((k) => process.env[k] ?? ""),
          ...NO_PROXY_KEYS.map((k) => process.env[k] ?? ""),
          normalized,
        ].join("|");
        if (this.proxyAgent && this.proxyKey === key) return this.proxyAgent;
        void this.proxyAgent?.close().catch(() => {
          /* pool teardown is best-effort */
        });
        // EnvHttpProxyAgent keeps NO_PROXY and per-protocol proxy selection;
        // the resolved values are passed as overrides so its raw env read can
        // never disagree with the gate's resolution (empty-lowercase skew).
        this.proxyAgent = new EnvHttpProxyAgent({
          httpProxy: proxyEnv?.httpProxy,
          httpsProxy: proxyEnv?.httpsProxy,
          noProxy: proxyEnv?.noProxy,
          headersTimeout: normalized,
          bodyTimeout: normalized,
        });
        this.proxyKey = key;
        return this.proxyAgent;
      }
      if (!this.warnedAboutCustomDispatcher) {
        this.warnedAboutCustomDispatcher = true;
        log.debug(
          "local LLM: a custom global dispatcher is installed and no proxy environment names it; leaving it in place. " +
            "localLlmTimeoutMs above that dispatcher's headersTimeout will not take effect.",
        );
      }
      return undefined;
    }
    if (this.agent && this.agentBudgetMs === normalized) return this.agent;
    void this.agent?.close().catch(() => {
      /* pool teardown is best-effort */
    });
    this.agent = new Agent({
      headersTimeout: normalized,
      bodyTimeout: normalized,
    });
    this.agentBudgetMs = normalized;
    return this.agent;
  }

  async post(request: ChatCompletionRequest): Promise<Response | UndiciResponse> {
    const init: TransportRequestInit = {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: request.signal,
    };
    const dispatcher = this.dispatcherFor(request.budgetMs, request.url);
    if (dispatcher) init.dispatcher = dispatcher;
    try {
      return await fetch(request.url, init);
    } catch (err) {
      // node >= 26 wraps dispatch failures in TypeError("fetch failed"),
      // so UND_ERR_INVALID_ARG can ride `err` or its cause chain; the
      // bundled undici's fetch accepts the same init on every supported
      // Node, so the widened budget still rides.
      if (!(err instanceof Error) || !isInvalidDispatcherArg(err)) throw err;
      return await undiciFetch(request.url, init);
    }
  }
}
