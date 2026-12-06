import type { ExtractionFailureClass, ExtractionResult } from "./types.js";

/**
 * Read a numeric HTTP status off a thrown error without re-implementing the
 * shared transient classifier. Uses `in`/typeof narrowing (no inline casts).
 */
function httpStatusFromError(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  if ("status" in err && typeof err.status === "number" && Number.isFinite(err.status)) return err.status;
  if ("statusCode" in err && typeof err.statusCode === "number" && Number.isFinite(err.statusCode)) {
    return err.statusCode;
  }
  return undefined;
}

/**
 * Map a thrown extraction error to a coarse failure class for the retry/breaker
 * layer. Never throws.
 *
 * - 401/403 → `auth_config` (misconfigured provider, open the breaker).
 * - transient (429/5xx/network, per the shared `isTransientHttpError`) →
 *   `provider_retryable` (back off; a provider that comes back drains the window).
 * - a terminal status that refuses THIS input (400/413/422 — the same droppable
 *   set `localRejectionStatus` uses) → `provider_permanent`: a resend of the
 *   identical request can never succeed, so the fingerprint dead-letters after
 *   `extractionProviderPermanentMaxAttempts` instead of looping the drain forever.
 *   EXCEPTION: a 400 that refuses a request PARAMETER (`unsupported parameter:
 *   temperature`, `unknown field`, `…not supported with this model`) is the
 *   setup's problem — the identical request fails for every future window, so
 *   it is `auth_config` (retained), not the chunk's.
 * - any other terminal status (404/405/410/…) → `auth_config`: a missing route or
 *   model is the endpoint setup's problem, not the chunk's — innocent windows are
 *   never dropped for it.
 * - no status and not transient → `provider_retryable` (unknown failure; fail
 *   open toward retry rather than silently dead-lettering a buffered window).
 */
export function classifyExtractionThrownError(err: unknown): ExtractionFailureClass {
  try {
    const status = httpStatusFromError(err);
    if (status === 401 || status === 403) return "auth_config";
    // A recognized status resolves retryability directly: `isTransientHttpError`
    // cannot read every status property name (e.g. `statusCode`), so deferring to
    // it would mis-bucket terminal local statuses (404/405/410) as retryable.
    if (status !== undefined) {
      if (status === 400 && isParameterConfigRejection(err)) return "auth_config";
      if (status === 400 || status === 413 || status === 422) {
        // A permanent-looking refusal alongside a transient sibling attempt is
        // not conclusive proof the window is unextractable — retry under the
        // drain's own bound instead of dead-lettering (#3757).
        return err instanceof Object && "transientAttemptSeen" in err && err.transientAttemptSeen === true
          ? "provider_retryable"
          : "provider_permanent";
      }
      return status === 408 || status === 429 || status >= 500 ? "provider_retryable" : "auth_config";
    }
    return "provider_retryable";
  } catch {
    return "provider_retryable";
  }
}

/**
 * A refusal that classifies `provider_permanent` is inconclusive when a
 * transient attempt was seen elsewhere in the request chain (a timeout/5xx
 * primary before a 400 gateway refusal proves nothing about the window) —
 * downgrade it to `provider_retryable` so the drain's own bound applies
 * instead of the dead-letter cap (#3757).
 */
export function downgradePermanentOnTransientAttempt(cls: ExtractionFailureClass, transientAttemptSeen: boolean): ExtractionFailureClass {
  return transientAttemptSeen && cls === "provider_permanent" ? "provider_retryable" : cls;
}

/** Provider error codes that name a rejected request parameter rather than the payload. `http_4xx_parameter` is the fallback transport's own token. */
const PARAMETER_CONFIG_CODE =
  /^(?:unsupported_parameter|unsupported_value|unknown_parameter|invalid_parameter|parameter_not_supported|http_4xx_parameter)$/i;
/** Provider message shapes that blame the request shape/setup, not the content. `value` is deliberately not a subject — a content refusal like `unexpected value in messages[0].content` must stay an input refusal, not park the window as a config problem (#3757). */
const PARAMETER_CONFIG_MESSAGE =
  /(?:unsupported|unknown|unexpected|unrecognized) (?:parameter|param|field|option)\b|not supported (?:with|for|by) this model|additional propert(?:y|ies) (?:are )?not allowed/i;

/**
 * True when a provider 400 refuses the request's configuration — an unsupported
 * or unknown parameter/field (`temperature` on a model that forbids it, an
 * extra property the schema rejects) — rather than this input. Reads `code`,
 * `type`, `errorClass`, a nested `error.code`, and the message; never throws.
 * An ambiguous 400 stays an input refusal, so genuinely refused content still
 * dead-letters instead of parking the drain forever.
 */
export function isParameterConfigRejection(cause: unknown): boolean {
  try {
    if (!(cause instanceof Object)) return false;
    if ("code" in cause && PARAMETER_CONFIG_CODE.test(String(cause.code))) return true;
    if ("type" in cause && PARAMETER_CONFIG_CODE.test(String(cause.type))) return true;
    if ("errorClass" in cause && PARAMETER_CONFIG_CODE.test(String(cause.errorClass))) return true;
    const nested = "error" in cause && cause.error instanceof Object ? cause.error : undefined;
    if (nested && "code" in nested && PARAMETER_CONFIG_CODE.test(String(nested.code))) return true;
    const msg = "message" in cause ? String(cause.message) : undefined;
    return msg !== undefined && PARAMETER_CONFIG_MESSAGE.test(msg);
  } catch {
    return false;
  }
}

const CONTEXT_LIMIT_MESSAGE = /maximum context|context length|context window|request entity/i;
const SIZE_LIMIT_PHRASE = /too large|too long|exceed/i;
const INPUT_SUBJECT_TERM =
  /\b(?:input|prompt|request|payload|body|messages?|content|context|size|length|tokens?)\b/i;
const REQUEST_TOO_LARGE_EXCLUDE =
  /\b(?:max_tokens|max_completion_tokens|temperature|top_p|quota|rate limit|spending|billing)\b/i;

/**
 * True when a provider refused the request because the input is too big: HTTP
 * 413, or HTTP 400 whose message names a size or context limit (OpenAI-style
 * "maximum context length", "total text input size exceeds 8 MB"). "too large",
 * "too long" and "exceed" count only beside an input subject and never beside
 * an output, quota or sampling term (`max_tokens exceeds limit`,
 * `temperature is too large`, `quota exceeded` are different failures).
 * Resending the same atomic request can never succeed (#3531). Never throws.
 */

/** An Error or SDK error object; the HTTP status is sniffed off it when present. */
export interface HttpThrowable {
  readonly status?: number;
  readonly message?: string;
}

export function isRequestTooLargeError(err: HttpThrowable): boolean {
  try {
    const status = httpStatusFromError(err);
    if (status === 413) return true;
    if (status !== 400 || !(err instanceof Error)) return false;
    const message = err.message;
    if (CONTEXT_LIMIT_MESSAGE.test(message)) return true;
    if (REQUEST_TOO_LARGE_EXCLUDE.test(message)) return false;
    return SIZE_LIMIT_PHRASE.test(message) && INPUT_SUBJECT_TERM.test(message);
  } catch {
    return false;
  }
}

/**
 * Result when the provider refused the window as too large (#3531). Retryable
 * on purpose: the retained turns are never parked or dropped, and
 * `remnic buffer drain` can still extract them in budget-sized chunks.
 */
export function directInputTooLargeResult(): ExtractionResult {
  return {
    facts: [],
    profileUpdates: [],
    entities: [],
    questions: [],
    extractionFailure: "direct_input_too_large",
    extractionFailureClass: "provider_retryable",
  };
}

export function formatDirectInputTooLargeLog(chars: number): string {
  return (
    `extraction: direct client refused a ${chars}-char request as too large; an atomic flush is never ` +
    "split, so any turns the gateway fallback does not extract stay buffered for `remnic buffer drain`"
  );
}

/**
 * Map the gateway fallback's discriminated parse-failure reason to a coarse
 * extraction failure class. "no models configured" is an auth/config problem;
 * an HTTP/transport failure backs off; an unparseable-but-present response is a
 * genuine empty-parse.
 */
export function classifyFallbackParseFailure(
  reason: "no_models" | "empty" | "http_error" | "schema_rejection" | "timeout",
): ExtractionFailureClass {
  switch (reason) {
    case "no_models":
      return "auth_config";
    case "http_error":
    case "timeout":
      return "provider_retryable";
    case "empty":
    case "schema_rejection":
      return "parse_empty";
  }
}

/**
 * Operator-visible extraction parse-failure line. Keeps the historical
 * greppable prefix and appends the fields that used to live only at debug.
 */
export function formatExtractionParseFailureLog(input: {
  failureReason: string;
  attemptedModel?: string;
  httpStatus?: number;
  errorClass?: string;
  traceId: string;
}): string {
  const modelUsed =
    typeof input.attemptedModel === "string" && input.attemptedModel.length > 0
      ? input.attemptedModel
      : "unknown";
  const errorClass =
    typeof input.errorClass === "string" && input.errorClass.length > 0
      ? input.errorClass
      : "none";
  const httpStatus =
    typeof input.httpStatus === "number" && Number.isFinite(input.httpStatus)
      ? String(input.httpStatus)
      : "none";
  return [
    "extraction fallback returned no parsed output",
    `failureReason=${input.failureReason}`,
    `modelUsed=${modelUsed}`,
    `errorClass=${errorClass}`,
    `httpStatus=${httpStatus}`,
    `traceId=${input.traceId}`,
  ].join(" ");
}

/**
 * The local endpoint answered, and what it said rejects this input (unusable content, or a client error that is not
 * auth, timeout or rate limiting): the chunk's problem, not an outage. A `finish_reason=length` reply classifies as
 * `output_truncated` (#3521); every other rejection retries like an empty parse, and a trigger-drain
 * chunk that keeps drawing it is dropped after its recovery copy is saved.
 */
export class LocalLlmRejectedError extends Error {
  constructor(readonly httpStatus?: number, readonly finishReason?: string, readonly parameterRefusal?: boolean, readonly sawTransientAttempt?: boolean) {
    super(httpStatus === undefined ? "local LLM answered with unusable content" : `local LLM rejected the input (HTTP ${httpStatus})`);
    this.name = "LocalLlmRejectedError";
  }
}

/**
 * Map a local-endpoint rejection to its failure class: a reply cut off at the
 * output ceiling (`finish_reason=length`) is `output_truncated` — retries at
 * the same `maxOutputTokens` can never complete (#3521). Every other unusable
 * or refused reply stays `parse_empty`.
 */
export function classifyLocalLlmRejected(err: LocalLlmRejectedError): ExtractionFailureClass {
  if (err.finishReason === "length") return "output_truncated";
  // A 400 that refuses a request PARAMETER is the endpoint setup's problem, not
  // the chunk's — retain it parked instead of dead-lettering valid turns.
  if (err.parameterRefusal) return "auth_config";
  // A status-bearing rejection after a transient sibling attempt is inconclusive:
  // the window is not proven unextractable, so it stays retryable (#3757).
  if (err.sawTransientAttempt === true && err.httpStatus !== undefined) return "provider_retryable";
  // A status-bearing rejection refuses THIS input (400/413/422 — `localRejectionStatus`
  // already filtered the droppable set): dead-letter at the permanent cap instead
  // of parking at the parse_empty cap.
  // A statusless unusable reply is a different shape: the endpoint answered, so this is
  // not an outage to retry through, and a resend of the same prompt at the same output
  // ceiling cannot produce a parseable payload either. It gets its own class so the run
  // layer can dead-letter it at its own budget instead of parking it forever.
  return err.httpStatus !== undefined ? "provider_permanent" : "local_llm_parse_rejected";
}

/** What the local client recorded about a failed call (`failureDiag`). */
export interface LocalFailureDiag {
  lastError?: unknown;
  /** The completion's `finish_reason` as the client received it (validated before it is logged). */
  finishReason?: string;
  /** A transient attempt (timeout, network error, 408/429/5xx) was consumed inside the local retry loop before the final failure. */
  sawTransientAttempt?: boolean;
}

/** The HTTP status when the local endpoint answered and refuses this input (400, 413, 422); else undefined. A wrong model name or route (404, 405, 410), auth, timeout and rate limiting are the setup's problem, not the chunk's. */
export function localRejectionStatus(diag: LocalFailureDiag): number | undefined {
  const status = httpStatusFromError(diag.lastError);
  return status !== undefined && [400, 413, 422].includes(status) ? status : undefined;
}
