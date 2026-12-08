/**
 * Minimal Fireflies.ai GraphQL API client (raw fetch, no SDK).
 *
 * API verified against https://docs.fireflies.ai/graphql-api/query/transcripts
 * and https://docs.fireflies.ai/fundamentals/authorization (fetched
 * 2026-07-21):
 *   - Endpoint: POST https://api.fireflies.ai/graphql
 *   - Auth: `Authorization: Bearer <api key>`
 *   - `transcripts(fromDate, toDate, limit, skip)` where fromDate/toDate are
 *     ISO-8601 date-time strings and `limit` maxes at 50.
 *   - Each transcript exposes `id`, `title`, `date` (epoch ms), `duration`
 *     (minutes), `summary { overview short_summary }`, `participants`, and
 *     `sentences { index speaker_name speaker_id text start_time end_time }`
 *     where start_time/end_time are second-offsets from the meeting start.
 *
 * GraphQL transport returns HTTP 200 with an `errors` array on query/auth
 * failure; those are surfaced as FirefliesApiError (a backend failure), never
 * as an empty result (AGENTS.md §22).
 */
import {
  ConnectorApiError,
  describeNetworkError,
  retryingFetch,
  stripTrailingSlashes,
} from "@remnic/core/http-retry";

export const FIREFLIES_DEFAULT_ENDPOINT = "https://api.fireflies.ai/graphql";

/** Hard API maximum for `limit` on the transcripts query. */
export const TRANSCRIPTS_MAX_PAGE_SIZE = 50;

const DEFAULT_TIMEOUT_MS = 30_000;

const TRANSCRIPTS_QUERY = `query RemnicTranscripts($fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int) {
  transcripts(fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip) {
    id
    title
    date
    duration
    participants
    summary { overview short_summary }
    speakers { id name }
    sentences { index speaker_name speaker_id text start_time end_time }
  }
}`;

const AUTH_PROBE_QUERY = `query RemnicFirefliesAuthProbe { transcripts(limit: 1) { id } }`;

export interface FirefliesSentence {
  index?: number;
  speaker_name?: string | null;
  speaker_id?: number | string | null;
  text?: string | null;
  start_time?: number | null;
  end_time?: number | null;
}

export interface FirefliesSummary {
  overview?: string | null;
  short_summary?: string | null;
}

export interface FirefliesSpeaker {
  id?: number | string | null;
  name?: string | null;
}

export interface FirefliesTranscript {
  id: string;
  title?: string | null;
  /** Meeting datetime — epoch milliseconds (Float) or an ISO string. */
  date?: number | string | null;
  /** Meeting duration in minutes (Fireflies reports minutes). */
  duration?: number | null;
  participants?: string[] | null;
  summary?: FirefliesSummary | null;
  speakers?: FirefliesSpeaker[] | null;
  sentences?: FirefliesSentence[] | null;
}

export interface TranscriptsPage {
  transcripts: FirefliesTranscript[];
  /** True when a full page came back (more may exist beyond this skip). */
  hadFullPage: boolean;
  /** Raw row count Fireflies returned at this offset (drives the skip cursor). */
  rawCount: number;
}

export interface FirefliesClientOptions {
  apiKey: string;
  /** Override the GraphQL endpoint (self-hosted / proxy setups). */
  baseUrl?: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout (ms). */
  timeoutMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class FirefliesApiError extends ConnectorApiError {
  constructor(
    message: string,
    status?: number,
    detail?: string,
  ) {
    super(message, status, detail);
    this.name = "FirefliesApiError";
  }
}

/** Narrow unknown JSON to a plain object so field reads are actually checked. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class FirefliesClient {
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;

  constructor(options: FirefliesClientOptions) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
      throw new FirefliesApiError(
        "Fireflies API key is missing. Set wearables.sources.fireflies.apiKey " +
          "or the REMNIC_FIREFLIES_API_KEY / FIREFLIES_API_KEY environment variable " +
          "(create a key under Settings → Developer settings in the Fireflies app).",
      );
    }
    this.apiKey = options.apiKey.trim();
    this.endpoint = stripTrailingSlashes(options.baseUrl ?? FIREFLIES_DEFAULT_ENDPOINT);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleep = options.sleep;
  }

  /** One page of transcripts created inside the [fromDate, toDate) window. */
  async listTranscripts(params: {
    fromDate: string;
    toDate: string;
    skip?: number;
    signal?: AbortSignal;
  }): Promise<TranscriptsPage> {
    const skip = Number.isInteger(params.skip) && (params.skip as number) > 0 ? (params.skip as number) : 0;
    const data = await this.graphql(
      TRANSCRIPTS_QUERY,
      { fromDate: params.fromDate, toDate: params.toDate, limit: TRANSCRIPTS_MAX_PAGE_SIZE, skip },
      params.signal,
    );
    const raw = isRecord(data) ? data.transcripts : undefined;
    if (!Array.isArray(raw)) {
      throw new FirefliesApiError(
        "Fireflies API returned an unexpected transcripts shape (missing data.transcripts array)",
      );
    }
    const transcripts = raw.filter(
      (entry): entry is FirefliesTranscript => isRecord(entry) && typeof entry.id === "string",
    );
    return { transcripts, hadFullPage: raw.length >= TRANSCRIPTS_MAX_PAGE_SIZE, rawCount: raw.length };
  }

  /** Cheap auth probe. */
  async verifyAuth(signal?: AbortSignal): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.graphql(AUTH_PROBE_QUERY, {}, signal);
      return { ok: true };
    } catch (err) {
      if (err instanceof FirefliesApiError && (err.status === 401 || err.status === 403)) {
        return {
          ok: false,
          detail:
            "Fireflies rejected the API key (401/403) — create a new key under Settings → Developer settings",
        };
      }
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  private async graphql(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await retryingFetch(this.endpoint, {
      init: {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
      },
      fetchImpl: this.fetchImpl,
      sleep: this.sleep,
      signal,
      timeoutMs: this.timeoutMs,
      networkError: (err, attempts) =>
        new FirefliesApiError(
          `Fireflies API request failed after ${attempts} attempts: ${describeNetworkError(err)}`,
        ),
      retryableError: (retryable) =>
        new FirefliesApiError(`Fireflies API responded ${retryable.status}`, retryable.status),
    });
    if (response.status === 401 || response.status === 403) {
      throw new FirefliesApiError(`Fireflies API responded ${response.status}`, response.status);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new FirefliesApiError("Fireflies API returned a non-JSON body");
    }
    // GraphQL returns 200 with an `errors` array on failure. That is a
    // backend failure, not an empty result (AGENTS.md §22): surface it so
    // an expired token never reads as a quiet day.
    const errors = isRecord(body) ? body.errors : undefined;
    if (Array.isArray(errors) && errors.length > 0) {
      throw graphqlError(errors[0]);
    }
    const data = isRecord(body) ? body.data : undefined;
    if (data === undefined || data === null) {
      throw new FirefliesApiError("Fireflies API returned no data and no errors");
    }
    return data;
  }
}

/** GraphQL error codes rendered to operators; any other code stays in `detail` only. A Set, not a
 *  Record: the lookup key is vendor data, and `"constructor"` must not match a prototype member. */
const KNOWN_GRAPHQL_CODES = new Set([
  "unauthenticated",
  "forbidden",
  "not_found",
  "bad_request",
  "too_many_requests",
  "internal_server_error",
]);

function graphqlError(first: unknown): FirefliesApiError {
  const record = isRecord(first) ? first : undefined;
  const message = record && typeof record.message === "string" ? record.message : "unknown GraphQL error";
  const extensions = record && isRecord(record.extensions) ? record.extensions : undefined;
  const code = extensions && typeof extensions.code === "string" ? extensions.code : undefined;
  const authLike =
    code === "unauthenticated" ||
    code === "forbidden" ||
    /unauthor|forbidden|invalid.*(token|api key)|expired/i.test(message);
  // The vendor's own message text stays in `detail` (never rendered to
  // operators) — the operator-facing message is authored here so foreign
  // response bodies never pass through the error surface (wFD review on
  // PR #3771).
  // `extensions.code` is vendor data too: only a known code is rendered, and
  // an unknown one is kept with the message in `detail`.
  const known = code !== undefined && KNOWN_GRAPHQL_CODES.has(code);
  return new FirefliesApiError(
    `Fireflies GraphQL error${code === undefined ? "" : known ? ` (${code})` : " (unknown code)"}`,
    authLike ? 401 : undefined,
    code === undefined || known ? message : `code ${code}: ${message}`,
  );
}
