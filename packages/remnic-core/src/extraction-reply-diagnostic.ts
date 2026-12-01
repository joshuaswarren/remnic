import { z } from "zod";

import { extractJsonCandidates } from "./json-extract.js";

const PAYLOAD_KEYS = ["facts", "entities", "profileUpdates", "questions", "relationships", "identityReflection"];
const SAFE_NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
const JsonObject = z.record(z.string(), z.unknown());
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
  const data = { ...object.data } as Record<string, JsonValue>;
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
