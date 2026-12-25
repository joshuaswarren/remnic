/**
 * Temporal validity helpers (issue #680).
 *
 * `valid_at` / `invalid_at` are explicit ISO 8601 timestamps that mark when a
 * fact begins and ends being authoritative.  These helpers centralize the
 * read-time defaulting rules so every call site (recall filter, supersession
 * write, tests) agrees on the canonical semantics:
 *
 *   - `effectiveValidAt(fm)` — the moment this fact starts being true.
 *     Falls back to `created` when `valid_at` is absent so legacy memories
 *     written before #680 still participate in `as_of` filtering without
 *     a backfill migration.
 *   - `effectiveInvalidAt(fm)` — the moment this fact stops being true.
 *     Returns `undefined` when no `invalid_at` is set; supersession logic
 *     populates it on the older fact when a newer one replaces it.
 *   - `isValidAsOf(fm, asOfMs)` — true when the fact was authoritative at
 *     `asOfMs` (a numeric timestamp in ms).  Half-open interval semantics:
 *     `valid_at <= asOf < invalid_at`.  Strings are parsed via
 *     `Date.parse()` so timezone-suffixed ISO strings compare correctly
 *     (CLAUDE.md gotcha — never compare ISO strings lexicographically).
 *
 * Boundary case: when `invalid_at === asOf`, the fact is treated as NOT
 * valid (the upper bound is exclusive), which matches the supersession
 * model — at the instant a successor's `valid_at` fires, the predecessor
 * is no longer authoritative.
 */
import type { MemoryFrontmatter } from "./types.js";

export function effectiveValidAt(fm: Pick<MemoryFrontmatter, "valid_at" | "created">): string {
  // `created` is required on every memory (see types.ts), so the fallback
  // chain always terminates.  Trimming guards against whitespace-only
  // overrides written by legacy tooling.
  const explicit = fm.valid_at?.trim();
  if (explicit && explicit.length > 0) return explicit;
  return fm.created;
}

export function effectiveInvalidAt(
  fm: Pick<MemoryFrontmatter, "invalid_at" | "supersededAt" | "status">,
): string | undefined {
  const explicit = fm.invalid_at?.trim();
  if (explicit && explicit.length > 0) return explicit;
  // Cursor Medium rounds 1+2 on PR #713: legacy data written before
  // #680 has `status: superseded` and `supersededAt` populated, but
  // no `invalid_at`. With the new `as_of` filter bypassing the
  // supersession status check, those legacy predecessors would
  // otherwise be treated as "always valid" and surface alongside
  // their successors at every historical pin. Fall back to
  // `supersededAt` so the half-open `[valid_at, invalid_at)`
  // interval still terminates for legacy supersedes without
  // requiring a backfill migration.
  //
  // BOUNDARY APPROXIMATION: `supersededAt` is when the supersession
  // write fired, which may post-date the successor's true
  // `valid_at` (consolidation runs on its own cadence). So the
  // legacy predecessor stays visible from `valid_at` through
  // `supersededAt` rather than the tighter `valid_at` through
  // successor-`valid_at` window. We accept this intentionally: the
  // alternative — successor-aware coordination — would require
  // threading the successor through every call site, and "show the
  // legacy fact a bit too long" is a clear win over "drop legacy
  // facts entirely from `as_of`". New data (post-#680) writes
  // `invalid_at` directly and is unaffected.
  if (fm.status === "superseded") {
    const legacy = fm.supersededAt?.trim();
    if (legacy && legacy.length > 0) return legacy;
  }
  return undefined;
}

/**
 * Returns true when the fact was authoritative at `asOfMs` (parsed
 * milliseconds since epoch).  Half-open semantics: a fact is valid in
 * `[valid_at, invalid_at)`.
 *
 * If `valid_at` cannot be parsed, the fact is conservatively treated as
 * NOT valid at the requested point — we never silently default a corrupt
 * timestamp to "always true" because that would let bad data leak past
 * the historical filter (CLAUDE.md gotcha #34: distinguish empty from
 * malformed).
 */
export function isValidAsOf(
  fm: Pick<
    MemoryFrontmatter,
    | "valid_at"
    | "invalid_at"
    | "created"
    | "supersededAt"
    | "status"
    | "eventTimeSource"
  >,
  asOfMs: number,
): boolean {
  if (!Number.isFinite(asOfMs)) return true;
  // Open-start bi-temporal interval (#1578 r3): an extracted end-only bound
  // (eventTimeSource "extracted", no valid_at, has invalid_at) is true from
  // the indefinite past. Without this, effectiveValidAt falls back to
  // `created` and a historical as_of before ingestion hides a fact that was
  // actually true up until invalid_at (chatgpt-codex thread on
  // orchestrator.ts:15533). Gated on eventTimeSource so legacy memories
  // (no bi-temporal provenance) keep the created-anchor fallback.
  const explicitValidAt = fm.valid_at?.trim();
  if (
    (!explicitValidAt || explicitValidAt.length === 0) &&
    fm.eventTimeSource === "extracted"
  ) {
    const invalidAt = effectiveInvalidAt(fm);
    if (invalidAt !== undefined) {
      const invalidAtMs = Date.parse(invalidAt);
      if (Number.isFinite(invalidAtMs)) return invalidAtMs > asOfMs;
    }
  }
  const validAtMs = Date.parse(effectiveValidAt(fm));
  if (!Number.isFinite(validAtMs)) return false;
  if (validAtMs > asOfMs) return false;
  const invalidAt = effectiveInvalidAt(fm);
  if (invalidAt === undefined) return true;
  const invalidAtMs = Date.parse(invalidAt);
  // Unparseable invalid_at — conservatively keep the fact (we can read
  // valid_at, so we know the fact was at some point true; corrupt
  // invalid_at is not a reason to hide it).
  if (!Number.isFinite(invalidAtMs)) return true;
  // Half-open: at exactly invalid_at, the fact is no longer valid.
  return invalidAtMs > asOfMs;
}

/**
 * Bi-temporal injection filter (issue #1578).
 *
 * Returns `true` when the fact's event-time interval has already ended before
 * `nowMs` — i.e. it is no longer *true in the world* and should leave the
 * default injection candidate set (it remains findable by explicit search
 * and `as_of` queries, mirroring the lifecycle-filter escape-hatch principle
 * in AGENTS.md §16).  Gated by `temporalBiTemporal`; the escape hatch
 * `temporalExpiredInInjection` re-admits expired facts when a deployment
 * prefers the older always-inject behavior.
 *
 * Semantics: a fact is expired-now when `invalid_at` is present and
 * `invalid_at <= nowMs` (the exclusive upper bound has passed).  Absent
 * `invalid_at` means "still valid" — never expired.  This is the
 * status-orthogonal complement of `isValidAsOf` for the wall-clock instant:
 * an `active` memory can be validity-expired, and a `superseded` one can
 * still be validity-valid within its historical window (issue pitfall: the
 * filter is status-orthogonal).
 */
export function isValidityExpiredNow(
  fm: Pick<MemoryFrontmatter, "invalid_at">,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const invalidAt = fm.invalid_at?.trim();
  if (!invalidAt || invalidAt.length === 0) return false;
  const invalidAtMs = Date.parse(invalidAt);
  // Unparseable invalid_at — conservatively keep the fact (do not filter on
  // corrupt data; the as_of path already handles malformed bounds).
  if (!Number.isFinite(invalidAtMs)) return false;
  // Half-open interval end has passed: [valid_at, invalid_at) ended.
  return invalidAtMs <= nowMs;
}

// Strict ISO shape with an explicit offset: `Date.parse` silently normalizes
// calendar overflow (`2026-02-30` -> Mar 2) and resolves offset-free strings
// against the host timezone, both of which would pick an unintended rewind
// window (#3880 r2).
const AS_OF_ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Ingestion-rewind filter (`as_of_ts`).
 *
 * Returns `true` when the memory's `created` timestamp is at-or-before
 * `anchorMs` — the corpus view a checkpoint-replay eval must see: nothing
 * written after the frozen anchor may surface, regardless of its validity
 * interval. This complements `isValidAsOf`: a fact backdated with
 * `valid_at < anchor` but only written later would pass the historical pin
 * and must still be dropped here.
 *
 * Unparseable `created` drops the memory (conservative): a replay filter
 * that keeps records it cannot date would leak exactly what it exists to
 * exclude.
 */
export function isCreatedOnOrBefore(
  fm: Pick<MemoryFrontmatter, "created" | "createdSynthesized">,
  anchorMs: number,
): boolean {
  if (!Number.isFinite(anchorMs)) return true;
  // Undated stored record (parse synthesized "now") — unknowable relative to
  // the anchor, so it drops like any unparseable `created` (fail closed).
  if (fm.createdSynthesized === true) return false;
  const createdMs = Date.parse(fm.created);
  if (!Number.isFinite(createdMs)) return false;
  return createdMs <= anchorMs;
}

/** Temporal pins shared by recall filter bags: `asOfMs` is the #680 validity
 * instant; `asOfTsMs` is the as_of_ts creation-time rewind anchor. */
export interface TemporalRecallPins {
  asOfMs?: number;
  asOfTsMs?: number;
  /**
   * WB #377 / T-MEM transfer (PR-B1): when `true`, recall surfaces only
   * current-status records — superseded rows never enter the packet even
   * under `temporalSupersessionIncludeInRecall` audit mode or an active
   * #1952 state view. An `asOf` pin stays authoritative: at a pinned
   * instant the `[valid_at, invalid_at)` gate already defines currentness.
   */
  needCurrentOnly?: boolean;
}

/** Recall sections whose every row is checked against the `asOf` pin. */
const AS_OF_CHECKED_SECTIONS = new Set(["memories", "event-order", "verbatim-artifacts"]);

/**
 * Under an `asOf` pin, remove every section that is not on the checked list.
 * Profiles, entity hints, transcripts and summaries carry no validity interval,
 * so they describe the present and would leak it into a historical answer. An
 * allowlist keeps a section added later out until it checks the pin.
 */
export function dropSectionsUncheckedForAsOf(sectionBuckets: Map<string, unknown>): void {
  for (const sectionId of sectionBuckets.keys()) {
    if (!AS_OF_CHECKED_SECTIONS.has(sectionId)) sectionBuckets.delete(sectionId);
  }
}

/**
 * Drop-check used inside candidate loops: true when the rewind anchor is
 * active (finite) and the memory was created after it.  A missing or
 * non-finite anchor means "no rewind" — every candidate passes.
 */
export function createdAfterRewindAnchor(
  fm: Pick<MemoryFrontmatter, "created" | "createdSynthesized">,
  anchorMs: number | undefined,
): boolean {
  return (
    anchorMs !== undefined &&
    Number.isFinite(anchorMs) &&
    !isCreatedOnOrBefore(fm, anchorMs)
  );
}

/**
 * True when `raw` carries an ISO `YYYY-MM-DD` date prefix that names a day
 * the calendar does not have — `Date.parse` normalizes "2026-02-30" into
 * March 2 instead of rejecting it, so boundary checks must catch this. Only
 * the leading date component is inspected; non-ISO forms that still parse
 * (e.g. "2026-08-01 12:30 UTC") are untouched.
 */
export function hasImpossibleIsoCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return true;
  // Proleptic-Gregorian month lengths — Date.UTC maps years 0–99 onto 1900+y,
  // which would misjudge the leap rule for e.g. "0000-02-29" (year 0 is leap).
  const monthDays = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day < 1 || day > (monthDays[month - 1] ?? 0);
}

/**
 * Lenient in-pipeline form of `parseRewindTimestamp`: input surfaces reject
 * malformed values with structured errors, so an unparseable or absent value
 * here means "no rewind" rather than a throw (rule 51 two-layer contract).
 */
export function rewindAnchorMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || hasImpossibleIsoCalendarDate(raw)) return undefined;
  return ms;
}

/**
 * Parse and validate an `as_of_ts` rewind anchor supplied at an input
 * boundary (CLI flag, HTTP query param, MCP field).  Returns parsed
 * milliseconds on success; throws a `RangeError` with a helpful message
 * on malformed input — same contract as `parseAsOfTimestamp`, named for
 * the rewind knob (rule 51).
 */
export function parseRewindTimestamp(raw: string | null | undefined): number {
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    throw new RangeError(
      `as_of_ts must be a non-empty ISO 8601 timestamp string (got: ${JSON.stringify(raw) ?? "undefined"})`,
    );
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || hasImpossibleIsoCalendarDate(raw)) {
    throw new RangeError(
      `as_of_ts must be a parseable ISO 8601 timestamp (got: "${raw}")`,
    );
  }
  return ms;
}

/**
 * Parse and validate an `as_of` value supplied at an input boundary
 * (CLI flag, HTTP query param, MCP field).  Returns parsed milliseconds
 * on success; throws a `RangeError` with a helpful message on malformed
 * input.  CLAUDE.md rule 51 — never silently default invalid input.
 */
export function parseAsOfTimestamp(raw: unknown): number {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new RangeError(
      `as_of must be a non-empty ISO 8601 timestamp string (got: ${typeof raw === "string" ? `"${raw}"` : typeof raw})`,
    );
  }
  const trimmed = raw.trim();
  const m = AS_OF_ISO_INSTANT.exec(trimmed);
  if (!m) {
    throw new RangeError(
      `as_of must be an ISO 8601 date-time with an explicit timezone offset (e.g. 2026-07-01T00:00:00Z) (got: "${raw}")`,
    );
  }
  const y = Number(m[1]), mo = Number(m[2]), da = Number(m[3]);
  const h = Number(m[4]), mi = Number(m[5]), se = Number(m[6]);
  // Date.UTC normalizes overflow (Feb 30 -> Mar 2, :60 -> next minute); the
  // component round-trip catches what Date.parse silently accepts.
  const roundTrip = new Date(Date.UTC(y, mo - 1, da, h, mi, se));
  const ms = Date.parse(trimmed);
  const calendarValid =
    roundTrip.getUTCFullYear() === y &&
    roundTrip.getUTCMonth() === mo - 1 &&
    roundTrip.getUTCDate() === da &&
    roundTrip.getUTCHours() === h &&
    roundTrip.getUTCMinutes() === mi &&
    roundTrip.getUTCSeconds() === se;
  if (!Number.isFinite(ms) || !calendarValid) {
    throw new RangeError(
      `as_of must be a valid ISO 8601 calendar timestamp with no overflow (got: "${raw}")`,
    );
  }
  return ms;
}
