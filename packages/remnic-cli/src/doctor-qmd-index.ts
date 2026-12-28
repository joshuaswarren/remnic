import type { PluginConfig } from "@remnic/core";
import { summarizeQmdIndexHealth } from "@remnic/core/operator-doctor-qmd-index.js";
import type { DoctorCheck } from "./doctor-namespace-lint.js";

/**
 * Build the `remnic doctor` "QMD index" row (Joshua #15458/#15509): a
 * sessionless, READ-ONLY probe of the index sqlite — never mutates it —
 * timing a bounded FTS/vector leg and flagging freelist/dead-doc buildup
 * before recall crosses the 1 s budget. Returns undefined when the parsed
 * config is unavailable so a malformed config never aborts diagnostics.
 */
export async function buildQmdIndexCheck(
  config: PluginConfig | undefined,
): Promise<DoctorCheck | undefined> {
  if (config === undefined) return undefined;
  try {
    const check = await summarizeQmdIndexHealth({
      enabled: config.qmdEnabled === true,
      indexName: config.qmdIndexName,
    });
    return {
      name: "QMD index",
      ok: check.status !== "error",
      warn: check.status === "warn",
      detail: check.summary,
      remediation: check.remediation,
    };
  } catch {
    // Keep doctor non-failing; surface that the index could not be inspected.
    return {
      name: "QMD index",
      ok: false,
      warn: true,
      detail: "unable to inspect QMD index",
    };
  }
}
