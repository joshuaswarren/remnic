// Benchmark gate helpers shared by `remnic bench run --all`: boolean-like
// flag coercion and the default-off expansion gate.
// Extracted from the CLI entrypoint (issue #1995 line ratchet).

import fs from "node:fs";

import { resolveRemnicConfigRecord } from "@remnic/core";
import { resolveConfigPath } from "./config-path.js";

/**
 * Boolean-like config flag coercion for the --all expansion gate (mirrors
 * the bench-side remnicConfigFlagOn contract: absent/false-ish are off,
 * true/"true"/"1"/"yes"/"on" are on, anything else is a named failure).
 */
// The record is JSON.parse output of the user's own remnic config; this
// function is the boundary that gives its flag values their contract.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function remnicConfigFlagOn(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (value === undefined || value === null) return false;
  if (value === true) return true;
  if (value === false) return false;
  if (Object.prototype.toString.call(value) === "[object String]") {
    const normalized = String(value).trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  }
  throw new Error(
    `${key} must be a boolean when provided; received ${String(value)}.`,
  );
}

// The raw config document is parsed, not typed, until each consumer narrows
// its own keys; remnicConfigFlagOn is that narrowing for the gate flag.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function readRawRemnicConfigRecord(): Record<string, unknown> {
  const configPath = resolveConfigPath();
  const raw = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, "utf8"))
    : {};
  return resolveRemnicConfigRecord(raw);
}

/**
 * Predicate for the --all expansion gate: keeps only entries whose
 * defaultOffFlag (if any) resolves true in the user's remnic config.
 * Default-off alpha gates: a definition that declares defaultOffFlag is
 * excluded from --all expansion unless its flag resolves true, so the
 * all-benchmark selection cannot sweep an opt-in family into a run.
 */
export function defaultOffFlagGate(): (entry: { meta: { defaultOffFlag?: string } }) => boolean {
  const configRecord = readRawRemnicConfigRecord();
  return (entry) =>
    !entry.meta.defaultOffFlag ||
    remnicConfigFlagOn(configRecord, entry.meta.defaultOffFlag);
}
