import {
  Agent,
  ProxyAgent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  type Dispatcher,
  type Response as UndiciResponse,
} from "undici";

import { log } from "./logger.js";

/**
 * Transport floor for the extraction route (wB1 root cause 2026-11-30):
 * extraction completions routinely run past undici's default 300s header
 * budget, and the generic `localLlmTimeoutMs` ceiling is sized for chat. The
 * extraction operation's dispatcher budgets and its abort budget are floored
 * at this value; the caller's own cancellation signal still ends the request
 * early.
 */
export const EXTRACTION_MIN_TRANSPORT_BUDGET_MS = 900_000;

/** The standard egress-proxy environment variables, in preference order. */
function proxyUriFromEnv(): string | undefined {
  return (
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    undefined
  );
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
  private proxyAgent: ProxyAgent | null = null;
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
   *   effect. This is the wB1 root cause fix — the managed proxyline
   *   dispatcher kept undici's 300s `headersTimeout`, so extraction
   *   completions slower than five minutes died.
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
  dispatcherFor(budgetMs: number): Agent | ProxyAgent | undefined {
    const normalized = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
    if (!isPlainPoolingAgent(getGlobalDispatcher()) && process.env.REMNIC_LOCAL_LLM_DIRECT !== "1") {
      const proxyUri = proxyUriFromEnv();
      if (proxyUri) {
        const key = `${proxyUri}|${normalized}`;
        if (this.proxyAgent && this.proxyKey === key) return this.proxyAgent;
        void this.proxyAgent?.close().catch(() => {
          /* pool teardown is best-effort */
        });
        this.proxyAgent = new ProxyAgent({
          uri: proxyUri,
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
    const dispatcher = this.dispatcherFor(request.budgetMs);
    if (dispatcher) init.dispatcher = dispatcher;
    try {
      return await fetch(request.url, init);
    } catch (err) {
      // node >= 26 rejects a cross-undici `dispatcher` in the init with
      // UND_ERR_INVALID_ARG; the bundled undici's fetch accepts the same
      // init on every supported Node, so the widened budget still rides.
      // SAFETY: undici's InvalidArgumentError extends Error and carries a NodeJS.ErrnoException-style code.
      if (!(err instanceof Error) || (err as NodeJS.ErrnoException).code !== "UND_ERR_INVALID_ARG") throw err;
      return await undiciFetch(request.url, init);
    }
  }
}
