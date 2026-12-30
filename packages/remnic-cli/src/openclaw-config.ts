/**
 * OpenClaw config location and JSON reading helpers.
 *
 * Kept out of the CLI entrypoint so benchmark selection and OpenClaw management
 * commands share exactly one path-resolution and parse contract.
 */

import fs from "node:fs";
import path from "node:path";

import { expandTilde, resolveHomeDir } from "./path-utils.js";

export function resolveOpenclawStateDir(): string {
  const configuredStateDir = process.env.OPENCLAW_STATE_DIR?.trim();
  return configuredStateDir
    ? path.resolve(expandTilde(configuredStateDir))
    : path.join(resolveHomeDir(), ".openclaw");
}

// Primary env var takes precedence; legacy env var is checked as fallback.
// This matches the priority convention in readCompatEnv() (primary > legacy > default).
const DEFAULT_OPENCLAW_CONFIG_PATHS_FOR_DOCTOR = [
  process.env.OPENCLAW_CONFIG_PATH,
  process.env.OPENCLAW_ENGRAM_CONFIG_PATH,
  path.join(resolveOpenclawStateDir(), "openclaw.json"),
].filter((value): value is string => value !== undefined && value.length > 0);

export function resolveOpenclawConfigPath(cliPath?: string): string {
  if (cliPath) return path.resolve(expandTilde(cliPath));

  // Env-var paths are always honoured regardless of whether the file exists yet
  // (a first-time install needs to create the file at the configured location).
  // Only fall through to existence-probing when no env var is set.
  const envPath =
    process.env.OPENCLAW_CONFIG_PATH || process.env.OPENCLAW_ENGRAM_CONFIG_PATH;
  if (envPath) return path.resolve(expandTilde(envPath));

  // No env var: return the first existing default path, or the canonical default.
  for (const candidate of DEFAULT_OPENCLAW_CONFIG_PATHS_FOR_DOCTOR) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(resolveOpenclawStateDir(), "openclaw.json");
}

// JSON.parse output is untyped; this type guard IS the boundary decoder for
// the object shape every OpenClaw config reader expects.
// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type
function isOpenclawConfigObject(value: unknown): value is Record<string, unknown> {
  // SAFETY: the object/non-array check is exactly the JSON object shape this
  // parser accepts; nested fields are validated by their own consumers.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The returned document is JSON.parse output; callers narrow the fields they own.
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type
export function readOpenclawConfig(configPath: string): Record<string, unknown> {
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const parseMessage = err instanceof Error ? err.message : String(err);
    throw new Error(
      `OpenClaw config at ${configPath} contains invalid JSON — refusing to overwrite.\n` +
      `Fix the file manually, then re-run.\nParse error: ${parseMessage}`,
    );
  }
  if (!isOpenclawConfigObject(parsed)) {
    const jsonKind = Array.isArray(parsed) ? "array" : parsed === null ? "null" : "primitive";
    throw new Error(
      `OpenClaw config at ${configPath} is not a JSON object (got ${jsonKind}) — refusing to overwrite.`,
    );
  }
  return parsed;
}
