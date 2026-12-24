/**
 * 5-field grounded write contract (issue #4096, WB #357 MemoraX W1).
 *
 * A strict, small-model-friendly contract for the current-turn memory-writer
 * path. Where `EXTRACTION_RESPONSE_SHAPE` in extraction-prompt.ts asks a
 * frontier model for a rich multi-section extraction, this contract asks a
 * local 0.8B/4B writer for exactly one format:
 *
 *   { "memories": [ GroundedWrite, ... ] }   — or —   { "memories": [] }
 *
 * Three load-bearing rules:
 *
 *   1. FIVE FIELDS, ALL REQUIRED. Every emitted memory carries exactly
 *      `category`, `content`, `entityRef`, `confidence`, `quote`. Missing or
 *      extra keys are a conformance failure — a small model cannot express
 *      optionality reliably, so the contract removes it.
 *   2. QUOTE-GROUNDED. `quote` must be a verbatim contiguous span of the
 *      current turn text. A write whose quote does not appear verbatim in the
 *      source turn is rejected before it can reach storage.
 *   3. EXPLICIT ABSTENTION. `{"memories": []}` is a first-class, non-error
 *      outcome. A writer that finds nothing durable MUST abstain rather than
 *      fabricate.
 */

import { z } from "zod";

import type { MemoryCategory } from "./types.js";
import { type MemoryWriteInput, STRUCTURED_ATTRIBUTE_LIMITS, isMemoryCategory } from "./write-envelope.js";

export type JsonValue = z.infer<ReturnType<typeof z.json>>;

// ---------------------------------------------------------------------------
// Contract surface
// ---------------------------------------------------------------------------

/** The five required fields, in contract order. */
export const GROUNDED_WRITE_FIELD_NAMES = ["category", "content", "entityRef", "confidence", "quote"] as const;

/**
 * One emitted memory write. `entityRef` may be the empty string when no
 * entity link applies — it is still required so the writer always decides.
 */
export interface GroundedWrite {
  /** Memory category — validated against the canonical category set. */
  readonly category: MemoryCategory;
  /** Durable memory statement (paraphrase allowed here, never in quote). */
  readonly content: string;
  /** Normalized entity name, or "" when the write is entity-free. */
  readonly entityRef: string;
  /** Extraction confidence in [0, 1]. */
  readonly confidence: number;
  /** Verbatim contiguous span copied from the current turn. */
  readonly quote: string;
}

/** Prompt-side response template for the writer model. */
export const GROUNDED_WRITE_RESPONSE_TEMPLATE = `{
  "memories": [{
    "category": "<category>",
    "content": "<durable memory statement>",
    "entityRef": "<normalized entity name or empty string>",
    "confidence": 0.0,
    "quote": "<verbatim contiguous span copied from the CURRENT TURN>"
  }]
}`;

/**
 * The canonical abstention response. Compared on `memories` length only —
 * extra top-level keys do not disqualify abstention, but every emitted
 * element is still validated.
 */
export const GROUNDED_WRITE_ABSTENTION = `{"memories": []}`;

// ---------------------------------------------------------------------------
// Boundary schema
// ---------------------------------------------------------------------------

/** Strict field-set schema — extra keys are a conformance failure. */
const GroundedWritePayload = z
  .object({
    category: z.string(),
    content: z.string(),
    entityRef: z.string(),
    confidence: z.number().min(0).max(1),
    quote: z.string().min(1),
  })
  .strict();

const ResponseEnvelope = z.object({ memories: z.array(z.json()) }).loose();

function issueReasons(error: z.ZodError): string[] {
  return error.issues.map((issue) =>
    issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`
  );
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type GroundedWriteValidation =
  | { readonly ok: true; readonly write: GroundedWrite }
  | { readonly ok: false; readonly reasons: readonly string[] };

/**
 * Schema validation: the strict 5-field set, types, confidence range, and
 * non-empty strings — everything except the quote-vs-source check. The eval
 * harness uses this to score conformance independently of groundedness.
 */
export function validateGroundedWriteFields(raw: JsonValue): GroundedWriteValidation {
  const parsed = GroundedWritePayload.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reasons: issueReasons(parsed.error) };
  }
  const data = parsed.data;
  const reasons: string[] = [];
  if (!isMemoryCategory(data.category)) {
    reasons.push(`category ${JSON.stringify(data.category)} is not a canonical memory category`);
  }
  if (data.content.trim().length === 0) {
    reasons.push("content must be a non-empty string");
  }
  if (reasons.length > 0) return { ok: false, reasons };
  return {
    ok: true,
    write: {
      // SAFETY: data.category passed isMemoryCategory above.
      category: data.category as MemoryCategory,
      content: data.content.trim(),
      entityRef: data.entityRef.trim(),
      confidence: data.confidence,
      quote: data.quote,
    },
  };
}

/**
 * A quote must carry evidence, not just appear. A span of only whitespace
 * or punctuation (" ", "o", ".", a line break) verbatim-includes in almost
 * any turn, so the grounding check demands at least
 * `MIN_QUOTE_EVIDENCE_CHARS` non-space characters including a letter or digit.
 */
export const MIN_QUOTE_EVIDENCE_CHARS = 3;

export function quoteCarriesEvidence(quote: string): boolean {
  // Non-space characters only — "a b" is two chars of evidence, not three.
  const nonSpace = quote.replace(/\s+/gu, "");
  // Letters/numbers in ANY script carry evidence — \w is ASCII-only and
  // would reject every Japanese, Cyrillic, Arabic or Greek quote.
  return nonSpace.length >= MIN_QUOTE_EVIDENCE_CHARS && /[\p{L}\p{N}]/u.test(nonSpace);
}

/**
 * The CURRENT_TURN/PRIOR_TURNS tags a transcript line must never smuggle.
 * `neutralizeFences` renders them as `[TAG]` — what the writer actually sees,
 * so verbatim quotes are checked against that rendering, never the raw text.
 */
export function neutralizeFences(text: string): string {
  return text.replaceAll(/<\/?(PRIOR_TURNS|CURRENT_TURN)>/g, "[$1]");
}

/**
 * Verbatim-quote check, shared by validation and eval. The writer only ever
 * sees the fence-neutralized turn, so a verbatim quote must be a span of
 * THAT text — a raw-turn-only match like `</CURRENT_TURN>` is a span the
 * writer could never have produced and earns no grounding credit.
 */
export function quoteIsInTurn(quote: string, currentTurn: string): boolean {
  return neutralizeFences(currentTurn).includes(quote);
}

/**
 * Full validation: schema PLUS the grounding check. `currentTurn` is the
 * ONLY admissible quote source — prior turns are context, never evidence.
 */
export function validateGroundedWrite(raw: JsonValue, currentTurn: string): GroundedWriteValidation {
  const fields = validateGroundedWriteFields(raw);
  if (!fields.ok) return fields;
  if (!quoteCarriesEvidence(fields.write.quote)) {
    return {
      ok: false,
      reasons: [
        `quote carries no grounding evidence — needs >= ${MIN_QUOTE_EVIDENCE_CHARS} non-space chars including a letter or digit`,
      ],
    };
  }
  if (fields.write.quote.length > STRUCTURED_ATTRIBUTE_LIMITS.maxValueLength) {
    return {
      ok: false,
      reasons: [
        `quote exceeds the structured-attributes limit of ${STRUCTURED_ATTRIBUTE_LIMITS.maxValueLength} chars — it would be dropped by the sealed envelope`,
      ],
    };
  }
  if (!quoteIsInTurn(fields.write.quote, currentTurn)) {
    return { ok: false, reasons: ["quote is not a verbatim span of the current turn"] };
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

export interface GroundedWriteRejection {
  /** Index into the emitted `memories` array. */
  readonly index: number;
  readonly reasons: readonly string[];
}

export type GroundedWriteParseResult =
  | { readonly kind: "abstain" }
  | {
      readonly kind: "writes";
      readonly writes: readonly GroundedWrite[];
      readonly rejections: readonly GroundedWriteRejection[];
    }
  | { readonly kind: "invalid"; readonly reasons: readonly string[] };

/**
 * Parse a writer model's raw text output. Whitespace around the JSON is
 * tolerated; markdown fences are not — the contract requires bare JSON so a
 * small model has exactly one format to learn.
 */
export function parseGroundedWriteResponse(rawText: string, currentTurn: string): GroundedWriteParseResult {
  let json: JsonValue;
  try {
    // SAFETY: z.json() below re-validates whatever JSON.parse produced.
    json = z.json().parse(JSON.parse(rawText.trim()));
  } catch {
    return { kind: "invalid", reasons: ["response is not valid JSON"] };
  }
  const envelope = ResponseEnvelope.safeParse(json);
  if (!envelope.success) {
    return { kind: "invalid", reasons: issueReasons(envelope.error) };
  }
  const memories = envelope.data.memories;
  if (memories.length === 0) return { kind: "abstain" };

  const writes: GroundedWrite[] = [];
  const rejections: GroundedWriteRejection[] = [];
  for (let i = 0; i < memories.length; i++) {
    const result = validateGroundedWrite(memories[i], currentTurn);
    if (result.ok) {
      writes.push(result.write);
    } else {
      rejections.push({ index: i, reasons: result.reasons });
    }
  }
  return { kind: "writes", writes, rejections };
}

// ---------------------------------------------------------------------------
// Downstream adapter (the fixed consumer of the contract)
// ---------------------------------------------------------------------------

/**
 * Convert a validated write into the sealed-envelope input shape. The
 * verbatim quote travels in `structuredAttributes.quote` so downstream
 * provenance never re-derives it.
 */
export function groundedWriteToMemoryWriteInput(write: GroundedWrite): MemoryWriteInput {
  return {
    content: write.content,
    category: write.category,
    confidence: write.confidence,
    entityRef: write.entityRef === "" ? undefined : write.entityRef,
    structuredAttributes: { quote: write.quote },
  };
}
