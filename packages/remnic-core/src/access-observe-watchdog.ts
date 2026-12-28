import { resolveIdentityContinuityCapabilities } from "./capabilities.js";
import type { IdentityContinuityConfigProjection } from "./capabilities.js";
import type { StorageManager } from "./storage.js";
import type { BriefingResult } from "./types.js";
import { renderWatchdogMarkdownSection, runStandingWatchdogScan } from "./watchdog.js";

/**
 * Standing-obligation watchdog briefing augmentation (issue #14632): when the
 * continuity family is enabled, run the standing-rules scan and append an
 * overdue/stale section to the briefing markdown, attaching the raw report to
 * the briefing JSON. Gated with `identityContinuityEnabled` so a `false` toggle
 * performs zero watchdog IO; the eval is stat + bounded row-count reads only,
 * so neither the briefing nor recall paths pay for a disabled watchdog.
 */
export async function applyStandingWatchdogToBriefing(
  briefing: BriefingResult,
  config: IdentityContinuityConfigProjection,
  storage: StorageManager,
): Promise<BriefingResult> {
  if (!resolveIdentityContinuityCapabilities(config).identityContinuity) return briefing;
  const report = await runStandingWatchdogScan(storage);
  const section = renderWatchdogMarkdownSection(report);
  return {
    ...briefing,
    markdown: section ? `${briefing.markdown}\n\n${section}` : briefing.markdown,
    json: { ...briefing.json, watchdog: report },
  };
}
