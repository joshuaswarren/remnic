import { coerceBool, coerceNumber } from "./connectors/coerce.js";
import type { PluginConfig } from "./types.js";

/**
 * Parse the per-principal recall concurrency knobs from raw config.
 *
 * `recallMaxConcurrentPerPrincipal` accepts only finite integers >= 0 so `0`
 * means "unlimited" deliberately. A fractional typo like `0.5` must NOT floor to
 * `0` (which would silently disable the cap); it falls back to the default 24
 * (issue #3867: 4 serialized concurrent recalls for principals running
 * parallel agents; raise the cap, keep the knob).
 */
export function parseRecallConcurrencyConfig(
  cfg: Record<string, unknown>,
): Pick<PluginConfig, "recallMaxConcurrentPerPrincipal" | "recallSingleFlightEnabled"> {
  return {
    recallMaxConcurrentPerPrincipal: (() => {
      const n = coerceNumber(cfg.recallMaxConcurrentPerPrincipal);
      return n !== undefined && Number.isInteger(n) && n >= 0 ? n : 24;
    })(),
    recallSingleFlightEnabled: coerceBool(cfg.recallSingleFlightEnabled) ?? true,
  };
}
