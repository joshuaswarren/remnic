/**
 * Dedicated extraction lane config. Parsed as a delegated sibling parser
 * (called from `parseLocalLlmConfig`) so the ratchet-ceilinged config and
 * types modules carry no new lines, and so the config-contract extractor and
 * the release-discipline gate see the keys in parser code.
 *
 * Off by default: with `localLlmExtractionLaneEnabled` false the other three
 * keys are inert and every local LLM request keeps the one shared route.
 */

import { z } from "zod";

/** Permits of the extraction lane's own concurrency limiter when the lane is on. */
export const DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY = 2;

/**
 * Every key is optional on the type: `parseConfig` always fills the two with
 * defaults, and a hand-built config without them means "lane off".
 */
export interface ExtractionLaneConfig {
  /**
   * Send the `extraction` operation through its own local LLM client, with
   * its own request queue, concurrency permits and backend health state,
   * instead of the client shared with summaries and consolidation.
   */
  localLlmExtractionLaneEnabled?: boolean;
  /** Base URL of the lane's endpoint. Unset: the lane uses `localLlmUrl`. */
  localLlmExtractionUrl?: string;
  /** Model the lane requests. Unset: the lane uses `localLlmModel`. */
  localLlmExtractionModel?: string;
  /** Concurrent extraction requests the lane sends at once. 0 = unlimited. Default 2. */
  localLlmExtractionMaxConcurrency?: number;
}

/**
 * Raw config surface handed to this delegated parser. Fields are explicitly
 * unknown: this interface is the parsing boundary for the keys it names.
 */
interface RawConfig {
  localLlmExtractionLaneEnabled?: unknown;
  localLlmExtractionUrl?: unknown;
  localLlmExtractionModel?: unknown;
  localLlmExtractionMaxConcurrency?: unknown;
}

/** A string, or nothing: null and undefined both mean "not set". */
const optionalTextSchema = z.string().nullish();
const maxConcurrencySchema = z.number().int().min(0).nullish();

/** Blank text means "not set" too, so an emptied field falls back to the shared route. */
function optionalText(parsed: z.ZodSafeParseResult<string | null | undefined>, key: string): string | undefined {
  if (!parsed.success) throw new Error(`${key} must be a string`);
  const trimmed = parsed.data?.trim();
  return trimmed ? trimmed : undefined;
}

function laneUrlFrom(cfg: RawConfig): string | undefined {
  const url = optionalText(optionalTextSchema.safeParse(cfg.localLlmExtractionUrl), "localLlmExtractionUrl");
  if (url === undefined) return undefined;
  const protocol = URL.canParse(url) ? new URL(url).protocol : "";
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(`localLlmExtractionUrl must be an absolute http:// or https:// URL; got ${JSON.stringify(url)}`);
  }
  return url;
}

function laneMaxConcurrencyFrom(cfg: RawConfig): number {
  const parsed = maxConcurrencySchema.safeParse(cfg.localLlmExtractionMaxConcurrency);
  if (!parsed.success) {
    throw new Error(
      `localLlmExtractionMaxConcurrency must be an integer of 0 (unlimited) or more; got ${JSON.stringify(cfg.localLlmExtractionMaxConcurrency)}`,
    );
  }
  return parsed.data ?? DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY;
}

export function parseExtractionLaneConfig(cfg: RawConfig): ExtractionLaneConfig {
  return {
    localLlmExtractionLaneEnabled: cfg.localLlmExtractionLaneEnabled === true,
    localLlmExtractionUrl: laneUrlFrom(cfg),
    localLlmExtractionModel: optionalText(
      optionalTextSchema.safeParse(cfg.localLlmExtractionModel),
      "localLlmExtractionModel",
    ),
    localLlmExtractionMaxConcurrency: laneMaxConcurrencyFrom(cfg),
  };
}
