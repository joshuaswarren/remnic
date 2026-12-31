/**
 * Config parsing for web search and the enrichment pipeline that consumes it,
 * kept out of the size-capped `config.ts`.
 */
import { coerceBool } from "../connectors/coerce.js";
import type { PluginConfig } from "../types.js";

/** Supported web search providers. The first entry is the default. */
export const WEB_SEARCH_PROVIDERS = ["exa"] as const;
export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDERS)[number];

export interface WebSearchConfig {
  enabled: boolean;
  provider: WebSearchProviderId;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parses raw operator config.
function parseWebSearchConfig(value: unknown): WebSearchConfig {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the config trust boundary.
  if (value !== undefined && (typeof value !== "object" || value === null || Array.isArray(value))) {
    throw new Error("webSearch must be an object");
  }
  // SAFETY: checked above to be absent or a non-array object.
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  const raw = (value ?? {}) as Record<string, unknown>;
  const provider = WEB_SEARCH_PROVIDERS.find((id) => id === (raw.provider ?? WEB_SEARCH_PROVIDERS[0]));
  if (!provider) throw new Error(`webSearch.provider must be one of: ${WEB_SEARCH_PROVIDERS.join(", ")}`);
  return { enabled: coerceBool(raw.enabled, "webSearch.enabled") ?? true, provider };
}

export function parseExternalLookupConfig(
  // Raw plugin config is arbitrary operator JSON, coerced key by key.
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  cfg: Record<string, unknown>,
): Pick<
  PluginConfig,
  "enrichmentEnabled" | "enrichmentAutoOnCreate" | "enrichmentMaxCandidatesPerEntity" | "webSearch"
> {
  return {
    webSearch: parseWebSearchConfig(cfg.webSearch),
    // External enrichment pipeline (issue #365)
    enrichmentEnabled: cfg.enrichmentEnabled === true,
    enrichmentAutoOnCreate: cfg.enrichmentAutoOnCreate === true,
    enrichmentMaxCandidatesPerEntity:
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- unchanged parsing, moved from config.ts.
      typeof cfg.enrichmentMaxCandidatesPerEntity === "number"
        ? Math.max(0, Math.floor(cfg.enrichmentMaxCandidatesPerEntity))
        : 20,
  };
}
