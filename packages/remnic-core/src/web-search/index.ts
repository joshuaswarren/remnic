/**
 * Web search: provider registry and the two places Remnic uses it, the
 * `web_search` tool and the enrichment pipeline. Exa is the default provider.
 */
import { log } from "../logger.js";
import { readEnvVar } from "../runtime/env.js";

import type { WebSearchConfig, WebSearchProviderId } from "./config.js";
import { createExaBackend } from "./exa.js";
import type { WebSearchBackend, WebSearchOptions, WebSearchResult } from "./types.js";

export { WEB_SEARCH_PROVIDERS, type WebSearchConfig, type WebSearchProviderId } from "./config.js";
export { createExaBackend } from "./exa.js";
export type { WebSearchBackend, WebSearchOptions, WebSearchResult } from "./types.js";

const BACKENDS = {
  exa: { envName: "EXA_API_KEY", create: createExaBackend },
} satisfies Record<WebSearchProviderId, { envName: string; create: (apiKey: string) => WebSearchBackend }>;

export type WebSearchResponse =
  | { status: "ok"; provider: string; results: WebSearchResult[] }
  | { status: "error"; provider: string; message: string }
  | { status: "disabled"; message: string };

let missingKeyLogged = false;

type ResolvedBackend = { backend: WebSearchBackend } | { disabled: string };

function resolveBackend(config: WebSearchConfig): ResolvedBackend {
  if (!config.enabled) return { disabled: "web search disabled: webSearch.enabled is false" };
  const { envName, create } = BACKENDS[config.provider];
  const apiKey = readEnvVar(envName)?.trim();
  if (apiKey) return { backend: create(apiKey) };
  const disabled = `web search disabled: set ${envName}`;
  if (!missingKeyLogged) {
    missingKeyLogged = true;
    log.info(disabled);
  }
  return { disabled };
}

/** Search the web. Disabled and failed searches are results, not exceptions. */
export async function runWebSearch(
  config: WebSearchConfig,
  input: { query: string } & Omit<WebSearchOptions, "timeoutMs">,
): Promise<WebSearchResponse> {
  const resolved = resolveBackend(config);
  if ("disabled" in resolved) return { status: "disabled", message: resolved.disabled };
  const { query, ...options } = input;
  const provider = resolved.backend.id;
  try {
    return { status: "ok", provider, results: await resolved.backend.search(query, options) };
  } catch (err) {
    return { status: "error", provider, message: err instanceof Error ? err.message : "web search failed" };
  }
}

/**
 * Enrichment is opt-in for web lookups: with the flag off the web backend is
 * pinned disabled so the pipeline keeps its (possibly local) fallback.
 */
export function enrichmentSnippetConfig(config: WebSearchConfig, flag: boolean): WebSearchConfig {
  return flag ? config : { ...config, enabled: false };
}

/**
 * Snippet source for the enrichment pipeline's `web-search` provider: the
 * configured web search when usable, otherwise the caller's fallback.
 */
export function createWebSearchSnippetFn<Fallback>(
  config: WebSearchConfig,
  fallback: Fallback,
): ((query: string) => Promise<{ snippet: string; url: string }[]>) | Fallback {
  const resolved = resolveBackend(config);
  if ("disabled" in resolved) return fallback;
  return async (query) => {
    const results = await resolved.backend.search(query);
    return results.map(({ snippet, url }) => ({ snippet, url }));
  };
}
