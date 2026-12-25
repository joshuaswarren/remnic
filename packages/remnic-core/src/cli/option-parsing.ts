/**
 * Numeric CLI option parsing that refuses malformed input instead of
 * rewriting it.
 *
 * `Number.parseInt` truncates (`"3.5x"` -> 3) and yields NaN on garbage, and
 * a `Number.isFinite(x) ? x : fallback` seam silently serves the default when
 * the operator typo'd — the run then looks healthy while meaning something
 * the operator did not ask for. Negative counts flow through unchanged. The
 * helpers here reject all of those with a named usage error before any work
 * runs, matching the serve-command flag handling.
 */

/** Parse a positive whole-number option; `undefined` takes the fallback. */
// the commander option bag is untyped; this parser IS the boundary decoder
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function parseCountOption(raw: unknown, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  // only a string token can carry flag text; anything else is malformed input
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`${flag} must be a positive whole number, got ${String(raw)}`);
  }
  const value = Number.parseInt(text, 10);
  if (value < 1) {
    throw new Error(`${flag} must be at least 1, got ${String(raw)}`);
  }
  return value;
}

/** Parse a finite non-negative numeric option; `undefined` takes the fallback. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters
export function parseFiniteNonNegativeOption(raw: unknown, fallback: number, flag: string): number {
  if (raw === undefined) return fallback;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const text = typeof raw === "string" ? raw.trim() : "";
  // parseFloat truncates ("0.2x" -> 0.2); the whole token must be a float
  const value = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${flag} must be a finite non-negative number, got ${String(raw)}`);
  }
  return value;
}
