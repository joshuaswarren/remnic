/**
 * Strict numeric CLI option parsers for the cli/ command groups.
 *
 * `Number.parseInt`/`Number.parseFloat` accept leading garbage freely:
 * "0.9junk" parses to 0.9 and "abc" parses to NaN. Command handlers that
 * fed those results into `?? fallback` or `Number.isFinite(n) ? n : dflt`
 * therefore silently ran at defaults or wrote truncated values, and a NaN
 * reached the runXxx helper's own validator as a mid-run crash instead of
 * a usage error.
 *
 * These parsers require the WHOLE token to match (same regexes as
 * access-cli.ts's parseIntegerOption/parseFloatOption), reject non-finite
 * results, and throw a plain Error the caller turns into a clean
 * console.error + process.exitCode = 1.
 */

const INTEGER_OPTION_RE = /^[+-]?\d+$/;
const FLOAT_OPTION_RE = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:e[+-]?\d+)?$/i;

export function parseIntegerOption(
  // the commander option bag is untyped; this parser IS the boundary decoder
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  raw: unknown,
  flag: string,
  options: { min?: number } = {},
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!INTEGER_OPTION_RE.test(text)) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected an integer.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected a safe integer.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected an integer >= ${options.min}.`);
  }
  return value;
}

export function parseFloatOption(
  // the commander option bag is untyped; this parser IS the boundary decoder
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  raw: unknown,
  flag: string,
  options: { min?: number; max?: number } = {},
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!FLOAT_OPTION_RE.test(text)) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected a number.`);
  }
  const value = Number(text);
  // the regex cannot produce NaN, but 1e9999 overflows to Infinity
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected a finite number.`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected a number >= ${options.min}.`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new Error(`Invalid ${flag} '${String(raw)}'. Expected a number <= ${options.max}.`);
  }
  return value;
}
