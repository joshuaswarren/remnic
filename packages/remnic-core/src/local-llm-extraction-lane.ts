/**
 * Dedicated extraction lane for the local LLM client.
 *
 * Memory extraction used to share everything with the other local LLM work
 * (summaries, consolidation, judges): one client request queue that runs one
 * background request at a time, one set of process-wide concurrency permits,
 * one endpoint and one model name. A single long or oversized request from
 * any of those callers therefore held extraction back, and a route that was
 * saturated or cooling down for them answered extraction with the same
 * rate-limit response.
 *
 * With `localLlmExtractionLaneEnabled`, the `extraction` operation runs on a
 * lane of its own:
 *
 * - a separate client, so its request queue, availability verdict, 400
 *   cooldown and backend circuit are not shared with other operations;
 * - a separate concurrency limiter, so extraction neither waits for nor
 *   takes the permits of the shared lane (backpressure stays inside the
 *   lane: at most `localLlmExtractionMaxConcurrency` extraction requests are
 *   in flight, the rest wait their turn);
 * - optionally a separate route: `localLlmExtractionUrl` and
 *   `localLlmExtractionModel` point the lane at capacity reserved for it.
 *
 * Rate-limit backoff was already scoped per endpoint and operation; with a
 * dedicated URL or model it is also scoped to the lane's own route.
 */

import { resolveLocalLlmCapabilities } from "./capabilities.js";
import { DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY } from "./config-extraction-lane.js";
import { log } from "./logger.js";
import type { PluginConfig } from "./types.js";

/**
 * The lane carries the memory extraction request itself, the same operation
 * the transport already sizes as "the extraction route". Judge and
 * faithfulness calls keep their own clients and model overrides.
 */
export function isExtractionLaneOperation(operation: string | undefined): boolean {
  return operation === "extraction";
}

/**
 * The config a lane client is built from. `localLlmLane` marks it: it names
 * the concurrency lane `localLlmMaxConcurrency` now sizes, and stops a lane
 * client from routing into a lane of its own. The marker is set only here —
 * it is not a `PluginConfig` key and is never read from user config.
 */
export type ExtractionLaneClientConfig = PluginConfig & { readonly localLlmLane: "extraction" };

/**
 * Config for the lane's client, or null when no lane applies: the lane is
 * off, or `config` already belongs to a lane client.
 */
export function resolveExtractionLaneClientConfig(config: PluginConfig): ExtractionLaneClientConfig | null {
  if (!resolveLocalLlmCapabilities(config).extractionLane || "localLlmLane" in config) return null;
  return {
    ...config,
    localLlmUrl: config.localLlmExtractionUrl ?? config.localLlmUrl,
    localLlmModel: config.localLlmExtractionModel ?? config.localLlmModel,
    localLlmMaxConcurrency: config.localLlmExtractionMaxConcurrency ?? DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY,
    localLlmLane: "extraction",
  };
}

/** The model an extraction request is sent to: prompt budgets must be sized for it. */
export function extractionModelFor(config: PluginConfig): string {
  // A lane client's own config already carries the lane model as `localLlmModel`.
  if (!resolveLocalLlmCapabilities(config).extractionLane || "localLlmLane" in config) return config.localLlmModel;
  return config.localLlmExtractionModel ?? config.localLlmModel;
}

interface LaneClient {
  disableThinking: boolean;
}

/**
 * Owns one client's lane client. Built on the first extraction request so a
 * client that never extracts (fast tier, calibration) creates nothing.
 */
export class ExtractionLaneRoute<Client extends LaneClient> {
  private client: Client | undefined;

  constructor(private readonly build: (laneConfig: ExtractionLaneClientConfig) => Client) {}

  /** The lane client for `operation`, or null when the request stays on the caller's own client. */
  clientFor(config: PluginConfig, operation: string | undefined, disableThinking: boolean): Client | null {
    if (!isExtractionLaneOperation(operation)) return null;
    const laneConfig = resolveExtractionLaneClientConfig(config);
    if (!laneConfig) return null;
    if (!this.client) {
      this.client = this.build(laneConfig);
      log.info(
        `local LLM extraction lane active: dedicatedUrl=${config.localLlmExtractionUrl !== undefined} ` +
          `model=${laneConfig.localLlmModel} maxConcurrency=${laneConfig.localLlmMaxConcurrency}`,
      );
    }
    // The owner's thinking switch is set after construction and may change.
    this.client.disableThinking = disableThinking;
    return this.client;
  }
}
