import { z } from "zod";

import { extractJsonCandidates } from "./json-extract.js";

const PAYLOAD_KEYS = ["facts", "entities", "profileUpdates", "questions", "relationships", "identityReflection"];
const SAFE_NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
const JsonObject = z.record(z.string(), z.json());
const MAX_TOP_LEVEL_KEYS = 8;

export type JsonValue = z.infer<ReturnType<typeof z.json>>;

/**
 * A drifted reply's minimal fact shape: the two keys the parser needs to treat
 * the object as a fact, parsed at the boundary (anti-slop no-unknown-parameters).
 */
const FactLikeObject = z
  .object({ category: z.string(), content: z.string() })
  .loose();

function isFactLikeObject(value: JsonValue): value is JsonValue {
  return FactLikeObject.safeParse(value).success;
}

/**
 * Trained models drift on the envelope key name and occasionally drop the array
 * wrapper entirely. Known envelope aliases are renamed (`newFacts`/`extractedFacts`
 * -> `facts`), a top-level array of fact-like objects wraps as the facts array, and
 * a bare category/content object wraps into a one-fact payload, so a schema-drifted
 * reply still parses instead of being rejected wholesale. Anything that is not an
 * object, or that carries none of the recognized shapes, is returned unchanged and
 * stays unrecognized.
 */
export function unwrapExtractionResultPayload(parsed: JsonValue): JsonValue {
  // A top-level array of fact-like objects is the envelope with the object
  // wrapper dropped; wrap it before the key checks below.
  if (Array.isArray(parsed)) {
    const items = parsed.filter(isFactLikeObject);
    if (items.length > 0) return { facts: items };
    return parsed;
  }
  const object = JsonObject.safeParse(parsed);
  if (!object.success) return parsed;
  const data = { ...object.data };
  for (const alias of ["newFacts", "extractedFacts"]) {
    if (Array.isArray(data[alias]) && !Array.isArray(data.facts)) {
      data.facts = data[alias];
      delete data[alias];
      break;
    }
  }
  if (PAYLOAD_KEYS.some((key) => key in data)) return data;
  if (isFactLikeObject(parsed)) {
    return { facts: [parsed] };
  }
  return parsed;
}

/** What the reply scan decided: a usable result, or an unusable reply (nothing anywhere). */
export type ReplyScanOutcome<T> =
  | { kind: "result"; result: T }
  | { kind: "unusable"; partialFacts: number };

/** Merge several drifted candidates into one result, preserving every list field (tags included). */
function mergeDrifted<T extends {
  facts: unknown[];
  entities: unknown[];
  profileUpdates: unknown[];
  questions: unknown[];
}>(parts: T[]): T {
  const first = parts[0];
  const rest = parts.slice(1);
  if (rest.length === 0) return first;
  const merged = { ...first } as { [k: string]: unknown };
  for (const key of ["facts", "entities", "profileUpdates", "questions"] as const) {
    merged[key] = parts.flatMap((part) => part[key]);
  }
  return merged as T;
}

/**
 * Scan a local-LLM reply for a usable extraction result (moved verbatim from
 * ExtractionEngine.extractWithLocalLlm so the engine file keeps its line
 * ceiling; this module owns the reply-shape rules).
 *
 * Order of preference: a canonically-shaped candidate wins immediately; a
 * drifted candidate (recognised only through unwrap) is held as a fallback so
 * a truncated envelope's later complete facts still reach partial recovery;
 * partial recovery runs before the held fallback; nothing usable anywhere is
 * `unusable`, which the caller surfaces as LocalLlmRejectedError.
 */
export function scanReplyCandidates<
  T extends {
    facts: unknown[];
    entities: unknown[];
    profileUpdates: unknown[];
    questions: unknown[];
  },
>(
  content: string,
  io: {
    normalize: (unwrapped: JsonValue) => T;
    extractPartial: (content: string) => T;
    debug: (message: string) => void;
  },
): ReplyScanOutcome<T> {
  const drifted: T[] = [];
  for (const candidate of extractJsonCandidates(content)) {
    try {
      io.debug(`extractWithLocalLlm: attempting JSON parse, candidate length=${candidate.length}`);
      const parsed: JsonValue = JSON.parse(candidate);
      const rawRecognized = looksLikeExtractionResultPayload(parsed);
      const unwrapped = unwrapExtractionResultPayload(parsed);
      if (!looksLikeExtractionResultPayload(unwrapped)) {
        continue;
      }

      const result = io.normalize(unwrapped);

      // A drifted reply that normalises to nothing usable must not swallow
      // the unusable-reply fallback: only unwrap-manufactured recognition is
      // held to the non-empty standard. A canonically-shaped reply stays a
      // legitimate empty answer.
      if (
        !rawRecognized &&
        result.facts.length === 0 &&
        result.entities.length === 0 &&
        result.profileUpdates.length === 0 &&
        result.questions.length === 0
      ) {
        continue;
      }

      if (rawRecognized) {
        io.debug(
          `extractWithLocalLlm: successfully parsed response, facts=${result.facts.length}, entities=${result.entities.length}, profileUpdates=${result.profileUpdates.length}, questions=${result.questions.length}`,
        );
        return { kind: "result", result };
      }
      drifted.push(result);
      io.debug(
        `extractWithLocalLlm: holding drifted-reply candidate, facts=${result.facts.length}, entities=${result.entities.length}, drifted=${drifted.length}`,
      );
      continue;
    } catch {
      // keep trying candidates
    }
  }

  // Drifted candidates mean the reply parsed completely — they carry the full
  // fidelity (tags included), so they outrank partial recovery, which only
  // sees fragments. Partial runs when NO candidate parsed at all (truncated
  // reply with no balanced fragment).
  if (drifted.length > 0) {
    const merged = mergeDrifted(drifted);
    io.debug(
      `extractWithLocalLlm: returning merged drifted-reply result, facts=${merged.facts.length}, entities=${merged.entities.length}, profileUpdates=${merged.profileUpdates.length}, questions=${merged.questions.length}`,
    );
    return { kind: "result", result: merged };
  }
  // Try to extract partial facts from truncated JSON after all complete JSON
  // candidates fail to parse.
  io.debug("extractWithLocalLlm: JSON parse failed, attempting partial extraction...");
  const partial = io.extractPartial(content);
  if (partial.facts.length > 0 || partial.entities.length > 0) {
    io.debug(`extractWithLocalLlm: extracted ${partial.facts.length} partial facts from truncated JSON`);
    return { kind: "result", result: partial };
  }
  return { kind: "unusable", partialFacts: partial.facts.length };
}

/** True when a parsed JSON value is an object carrying at least one extraction-result key. */
export function looksLikeExtractionResultPayload(parsed: JsonValue): boolean {
  const object = JsonObject.safeParse(parsed);
  return object.success && PAYLOAD_KEYS.some((key) => key in object.data);
}

/**
 * Identifier-shaped top-level key names of a parsed object, in insertion order,
 * capped at MAX_TOP_LEVEL_KEYS. Keys failing the identifier shape (emails,
 * long strings, anything that could carry or point at content) are dropped, so
 * the array is safe to log by construction.
 */
function safeTopLevelKeys(parsed: JsonValue): string[] {
  const object = JsonObject.safeParse(parsed);
  const keys: string[] = [];
  if (!object.success) return keys;
  for (const key of Object.keys(object.data)) {
    if (keys.length === MAX_TOP_LEVEL_KEYS) break;
    if (SAFE_NAME.safeParse(key).success) keys.push(key);
  }
  return keys;
}

/**
 * What an unusable local-LLM extraction reply looked like, without any of its
 * content (the reply may hold user data). Every field is a count, a boolean, or
 * an identifier-shaped name (`finishReason`, JSON key names); anything else is omitted.
 */
export interface UnusableReplyDiagnostic {
  replyChars: number;
  finishReason: string | undefined;
  startsWithBrace: boolean;
  /** Candidates the extractor tried; the whole reply counts as one when non-empty. */
  jsonCandidates: number;
  parsedAnyJson: boolean;
  /** Candidates that parsed as JSON but carry no extraction-result key. */
  unrecognizedPayloads: number;
  /** From the first candidate that parsed. */
  topLevelKeys: string[];
  partialFacts: number;
  /** The effective output ceiling the reply was cut at (`contextSizes.maxOutputTokens`); a number, never content. */
  maxOutputTokens: number | undefined;
}

/** `content` is the trimmed reply; `finishReason` is whatever the client recorded (validated here). `maxOutputTokens` is the call's output ceiling. */
export function buildUnusableReplyDiagnostic(
  content: string,
  finishReason: string | undefined,
  partialFacts: number,
  maxOutputTokens?: number,
): UnusableReplyDiagnostic {
  const candidates = extractJsonCandidates(content);
  let parsedAnyJson = false;
  let unrecognizedPayloads = 0;
  let topLevelKeys: string[] = [];
  for (const candidate of candidates) {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsedAnyJson) topLevelKeys = safeTopLevelKeys(parsed);
    parsedAnyJson = true;
    if (!looksLikeExtractionResultPayload(parsed)) unrecognizedPayloads++;
  }
  const reason = SAFE_NAME.safeParse(finishReason);
  return {
    replyChars: content.length,
    finishReason: reason.success ? reason.data : undefined,
    startsWithBrace: content.startsWith("{"),
    jsonCandidates: candidates.length,
    parsedAnyJson,
    unrecognizedPayloads,
    topLevelKeys,
    partialFacts,
    maxOutputTokens:
      maxOutputTokens !== undefined && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
        ? Math.floor(maxOutputTokens)
        : undefined,
  };
}

/**
 * Render one greppable warn line from a diagnostic. Only reads fields already
 * reduced to counts, booleans, and validated names, so reply content cannot
 * reach the log through formatting.
 */
export function formatUnusableReplyDiagnostic(d: UnusableReplyDiagnostic): string {
  return [
    "extractWithLocalLlm: unusable local reply",
    `replyChars=${d.replyChars}`,
    `finishReason=${d.finishReason ?? "none"}`,
    `startsWithBrace=${d.startsWithBrace}`,
    `jsonCandidates=${d.jsonCandidates}`,
    `parsedAnyJson=${d.parsedAnyJson}`,
    `unrecognizedPayloads=${d.unrecognizedPayloads}`,
    `topLevelKeys=${d.topLevelKeys.join(",")}`,
    `partialFacts=${d.partialFacts}`,
    `maxOutputTokens=${d.maxOutputTokens ?? "none"}`,
  ].join(" ");
}
