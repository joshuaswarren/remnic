/**
 * Strict `--port` parse for the serve commands: `parseInt` silently truncates
 * (`--port 43x` bound port 43!) and the old NaN check silently fell back to
 * the default (`--port abc` bound the default), either of which rewrites the
 * operator's flag into a different bind. Reject instead (checklist §1).
 */
// the commander flag bag is untyped; this parser IS the boundary decoder
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function parseBindPort(value: unknown, fallback: number, label = "port"): number {
  if (value === undefined || value === null || String(value).trim().length === 0) {
    return fallback;
  }
  const port = Number(String(value).trim());
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${label} must be an integer from 0 to 65535`);
  }
  return port;
}

/** Strict positive-integer flag parse, same refusal contract as parseBindPort. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function parsePositiveIntFlag(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null || String(value).trim().length === 0) {
    return fallback;
  }
  const parsed = Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function parseDashboardPort(value: unknown, fallback = 4319): number {
  return parseBindPort(value, fallback, "dashboard port");
}

