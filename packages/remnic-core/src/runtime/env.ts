import os from "node:os";

type EnvMap = Record<string, string | undefined>;

function getEnvMap(): EnvMap | undefined {
  const runtimeProcess = globalThis.process as { env?: EnvMap } | undefined;
  return runtimeProcess?.["env"];
}

function legacyEnvCandidates(name: string): string[] {
  if (name.startsWith("REMNIC_")) {
    return [name, `ENGRAM_${name.slice("REMNIC_".length)}`];
  }
  if (name.startsWith("ENGRAM_")) {
    return [`REMNIC_${name.slice("ENGRAM_".length)}`, name];
  }
  return [name];
}

export function readEnvVar(name: string): string | undefined {
  const env = getEnvMap();
  for (const candidate of legacyEnvCandidates(name)) {
    const value = env?.[candidate];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}
/**
 * Read an env var by its current name, falling back to a legacy name.
 *
 * Unlike `readEnvVar`, an explicitly-set empty string is returned as-is:
 * callers that must distinguish set-but-invalid from unset (server config
 * readiness, auth-token fallbacks) rely on `??`-only semantics.
 */
export function readCompatEnv(primary: string, legacy: string): string | undefined {
  const env = getEnvMap();
  return env?.[primary] ?? env?.[legacy];
}

export function resolveHomeDir(): string {
  // USERPROFILE covers Windows-style environments with no HOME (issue #3802:
  // without it, tests that delete HOME and set USERPROFILE resolved through
  // os.homedir() to the real user home and clobbered ~/.remnic/tokens.json).
  return readEnvVar("HOME") || readEnvVar("USERPROFILE") || os.homedir();
}

function cloneEnv(): NodeJS.ProcessEnv {
  return { ...(getEnvMap() ?? {}) };
}

export function mergeEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const merged = cloneEnv();
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") merged[key] = value;
    else delete merged[key];
  }
  return merged;
}
