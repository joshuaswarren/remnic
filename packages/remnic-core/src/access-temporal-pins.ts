import { EngramAccessInputError } from "./access-errors.js";
import { hasImpossibleIsoCalendarDate } from "./temporal-validity.js";

/**
 * Shared boundary handling for the temporal recall pins `as_of` (issue #680)
 * and `as_of_ts` (ingestion rewind). Both accept an ISO 8601 timestamp either
 * as a request-body field or a query param; the body wins, and an explicitly
 * empty query value is rejected unless the body supplied a valid pin
 * (CLAUDE.md rule 51 — never silently default invalid input).
 */
export function resolveTemporalPin(
  queryRaw: string | null,
  bodyValue: string | null | undefined,
  label: string,
): string | undefined {
  const bodyHas =
    bodyValue !== undefined && bodyValue !== null && bodyValue.length > 0;
  if (!bodyHas && queryRaw !== null && queryRaw.length === 0) {
    throw new EngramAccessInputError(
      `${label} must be a non-empty timestamp (got empty value)`,
    );
  }
  return (
    bodyValue ??
    (queryRaw !== null && queryRaw.length > 0 ? queryRaw : undefined)
  );
}

/**
 * Validate a temporal pin field arriving on a typed request object (recall
 * surface, MCP tool input). `undefined`/`null` mean "no pin"; anything else
 * must be a parseable ISO 8601 string or the caller gets a structured 400.
 */
export function validateTemporalPinField(
  raw: string | null | undefined,
  field: string,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw.trim().length === 0) {
    throw new EngramAccessInputError(
      `${field} must be a non-empty ISO 8601 timestamp string`,
    );
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || hasImpossibleIsoCalendarDate(raw)) {
    throw new EngramAccessInputError(
      `${field} must be a parseable ISO 8601 timestamp (got: "${raw}")`,
    );
  }
  return raw;
}
