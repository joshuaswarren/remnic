// Benchmark gate helpers shared by `remnic bench run --all`: boolean-like
// flag coercion and the default-off expansion gate.
// Extracted from the CLI entrypoint (issue #1995 line ratchet).

import fs from "node:fs";

import { resolveRemnicConfigRecord } from "@remnic/core";
import { resolveConfigPath } from "./config-path.js";

/**
 * Boolean-like config flag coercion for the --all expansion gate (mirrors
 * the bench-side remnicConfigFlagOn contract: absent/false-ish are off,
 * true/"true"/"1"/"yes"/"on"/1 are on, anything else is a named failure).
 */
// The record is JSON.parse output of the user's own remnic config; this
// function is the boundary that gives its flag values their contract.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function remnicConfigFlagOn(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (value === undefined || value === null) return false;
  if (value === true) return true;
  if (value === false) return false;
  // Numeric booleans: core's coerceBooleanLike accepts 1/0 (connectors/coerce.ts).
  if (value === 1) return true;
  if (value === 0) return false;
  if (Object.prototype.toString.call(value) === "[object String]") {
    const normalized = String(value).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  }
  throw new Error(
    `${key} must be a boolean when provided; received ${String(value)}.`,
  );
}

/**
 * Read the user's remnic config as the canonical core record (flat keys are
 * fallbacks; a nested remnic/engram block wins) so the gate normalizes the
 * selected file exactly like execution does.
 */
// The raw config document is parsed, not typed, until each consumer narrows
// its own keys; remnicConfigFlagOn is that narrowing for the gate flag.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function benchFlagGateRecord(cliPath?: string): Record<string, unknown> {
  const configPath = resolveConfigPath(cliPath);
  if (!fs.existsSync(configPath)) {
    if (cliPath) {
      throw new Error(`Remnic config file not found: ${configPath}`);
    }
    return {};
  }
  const raw = fs.readFileSync(configPath, "utf8");
  return resolveRemnicConfigRecord(JSON.parse(raw));
}

/**
 * Map every default-off gate flag among `entries` to its resolved boolean in
 * `record`. RunBenchmark callers on config-isolated profiles (baseline) pass
 * the result as `defaultOffFlags` so selection and execution agree.
 */
export function resolveDefaultOffFlagsFor(
  // The resolved record is JSON.parse output of the user's remnic config;
  // remnicConfigFlagOn above is the boundary that gives values their contract.
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  record: Record<string, unknown>,
  entries: ReadonlyArray<{ meta: { defaultOffFlag?: string } }>,
): Record<string, boolean> {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  const flags: Record<string, boolean> = {};
  for (const entry of entries) {
    const flag = entry.meta.defaultOffFlag;
    if (flag && !(flag in flags)) {
      flags[flag] = remnicConfigFlagOn(record, flag);
    }
  }
  return flags;
}

/**
 * Selection-time opt-in for execution: resolves the same config file the
 * gate reads (`--remnic-config` or discovery) and maps every registered
 * default-off flag to its boolean, for profiles that isolate execution from
 * the user config.
 */
export async function resolveDefaultOffFlags(
  cliPath: string | undefined,
  loadDefinitions: () => Promise<ReadonlyArray<{ meta: { defaultOffFlag?: string } }> | null | undefined>,
  runtimeProfile: string,
): Promise<Record<string, boolean> | undefined> {
  // Only config-isolated profiles (baseline builds a synthetic config) need
  // the explicit opt-in; other profiles read the flag from remnicConfig.
  if (runtimeProfile !== "baseline") return undefined;
  const definitions = await loadDefinitions();
  return definitions ? resolveDefaultOffFlagsFor(benchFlagGateRecord(cliPath), definitions) : {};
}

/**
 * Predicate for the --all expansion gate: keeps only entries whose
 * defaultOffFlag (if any) resolves true in the user's remnic config.
 * Default-off alpha gates: a definition that declares defaultOffFlag is
 * excluded from --all expansion unless its flag resolves true, so the
 * all-benchmark selection cannot sweep an opt-in family into a run.
 */
export function defaultOffFlagGate(
  // The resolved record is JSON.parse output of the user's remnic config;
  // remnicConfigFlagOn above is the boundary that gives values their contract.
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  configRecord: Record<string, unknown>,
): (entry: { meta: { defaultOffFlag?: string } }) => boolean {
  return (entry) =>
    !entry.meta.defaultOffFlag ||
    remnicConfigFlagOn(configRecord, entry.meta.defaultOffFlag);
}
