// Benchmark gate helpers shared by `remnic bench run --all`: boolean-like
// flag coercion and the default-off expansion gate.
// Extracted from the CLI entrypoint (issue #1995 line ratchet).

import fs from "node:fs";

import { resolveRemnicConfigRecord } from "@remnic/core";
import { resolveRemnicPluginEntry } from "@remnic/core/plugin-id.js";
import { resolveConfigPath } from "./config-path.js";
import { readOpenclawConfig } from "./openclaw-config.js";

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

// JSON.parse output is untyped; this type guard IS the boundary decoder for
// the plain-object shape before the config record is read.
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  // SAFETY: the object/non-array check is exactly the plain JSON object shape
  // this boundary accepts; no narrower domain contract is implied.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Extract the Remnic plugin config exactly like openclaw-chain execution. */
// raw is the parsed OpenClaw document; resolveRemnicPluginEntry is its boundary decoder.
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
export function remnicConfigRecordFromOpenclawConfig(raw: unknown): Record<string, unknown> {
  const config = resolveRemnicPluginEntry(raw)?.["config"];
  return isPlainRecord(config) ? { ...config } : {};
}

/** Read the OpenClaw plugin config used by the openclaw-chain execution profile. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function openclawBenchFlagGateRecord(configPath: string): Record<string, unknown> {
  return remnicConfigRecordFromOpenclawConfig(readOpenclawConfig(configPath));
}

/**
 * Map every default-off gate flag among `entries` to its resolved boolean in
 * `record`. RunBenchmark callers on config-isolated profiles pass the result
 * as `defaultOffFlags` so selection and execution agree.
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
 * gate reads (`--remnic-config` or discovery) and maps only the selected
 * benchmark's default-off flag, for profiles that isolate execution from
 * the user config.
 */
export function resolveDefaultOffFlags(
  cliPath: string | undefined,
  definition: { meta?: { defaultOffFlag?: string } },
  runtimeProfile: string,
): Record<string, boolean> | undefined {
  // Only config-isolated profiles need the explicit opt-in; other profiles
  // read the flag from the effective remnicConfig at execution time.
  if (runtimeProfile !== "baseline" && runtimeProfile !== "local-lab") return undefined;
  const flag = definition.meta?.defaultOffFlag;
  if (!flag) return undefined;
  return { [flag]: remnicConfigFlagOn(benchFlagGateRecord(cliPath), flag) };
}

export interface DefaultOffWorkItemSelection<TProfile extends string> {
  workItems: Array<{ benchmarkId: string; runtimeProfile: TProfile }>;
  profileErrors: Array<{ runtimeProfile: TProfile; message: string }>;
}

/**
 * Expand runnable package benchmarks into benchmark/profile work items using
 * the gate record for each execution profile. The result stays benchmark-major,
 * matching createBenchWorkItems ordering for explicit benchmark selections.
 */
export function selectDefaultOffWorkItems<TProfile extends string>(
  entries: ReadonlyArray<{ id: string; runnerAvailable?: boolean; meta: { defaultOffFlag?: string } }>,
  runtimeProfiles: readonly TProfile[],
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
  recordForProfile: (runtimeProfile: TProfile) => Record<string, unknown>,
): DefaultOffWorkItemSelection<TProfile> {
  const runnableEntries = entries.filter((entry) => entry.runnerAvailable);
  const flagsByProfile = new Map<TProfile, Record<string, boolean>>();
  const profileErrors: Array<{ runtimeProfile: TProfile; message: string }> = [];
  for (const runtimeProfile of runtimeProfiles) {
    try {
      flagsByProfile.set(
        runtimeProfile,
        resolveDefaultOffFlagsFor(recordForProfile(runtimeProfile), runnableEntries),
      );
    } catch (error) {
      profileErrors.push({
        runtimeProfile,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const selectableProfiles = runtimeProfiles.filter((runtimeProfile) => flagsByProfile.has(runtimeProfile));
  return {
    workItems: runnableEntries
      .flatMap((entry) => selectableProfiles
        .filter((runtimeProfile) => {
          const flag = entry.meta.defaultOffFlag;
          return !flag || flagsByProfile.get(runtimeProfile)?.[flag] === true;
        })
        .map((runtimeProfile) => ({ benchmarkId: entry.id, runtimeProfile }))),
    profileErrors,
  };
}
