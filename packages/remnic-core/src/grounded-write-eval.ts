/**
 * Cross-judge Pareto eval for the grounded write contract
 * (issue #4096, WB #357 MemoraX W1).
 *
 * Compares memory-writer candidates (e.g. an untuned 0.8B vs an SFT'd 4B) on
 * five axes and reports the Pareto frontier:
 *
 *   conformance           — emitted objects satisfy the 5-field schema
 *   groundedness          — quotes are verbatim spans of the current turn
 *   abstentionCalibration — emit/abstain decision matches gold labels
 *   judgedQuality         — mean cross-family judge score on accepted writes
 *   meanLatencyMs         — wall time per case (minimized)
 *
 * FIXED DOWNSTREAM: every candidate's output runs through the SAME
 * `parseGroundedWriteResponse` + downstream adapter before scoring, so a
 * candidate cannot buy a better frontier position with a laxer consumer.
 *
 * CROSS-FAMILY JUDGE: `judge.family` is recorded next to each candidate's
 * `family` in the report; same-family judge/writer pairs are flagged, never
 * silently trusted.
 *
 * Writer and judge are injected interfaces — the harness itself is pure and
 * unit-testable with deterministic fakes.
 */

import { z } from "zod";

import {
  type GroundedWrite,
  type JsonValue,
  groundedWriteToMemoryWriteInput,
  parseGroundedWriteResponse,
  quoteCarriesEvidence,
  quoteIsInTurn,
  validateGroundedWriteFields,
} from "./grounded-write-contract.js";
import type { MemoryWriteInput } from "./write-envelope.js";

export const EVAL_SCHEMA = "grounded-write-eval/1";

// ---------------------------------------------------------------------------
// Case + participant interfaces
// ---------------------------------------------------------------------------

const EmittedWrites = z.object({ memories: z.array(z.json()) }).loose();
const QuoteField = z.object({ quote: z.string() }).loose();

export interface WriteEvalCase {
  readonly id: string;
  readonly currentTurn: string;
  readonly priorTurns?: readonly string[];
  /** Gold decision when known: the correct behavior for this turn. */
  readonly gold?: "emit" | "abstain";
}

export interface WriterInput {
  readonly currentTurn: string;
  readonly priorTurns: readonly string[];
}

export interface WriterCandidate {
  readonly name: string;
  /** Model family, e.g. "qwen", "llama" — compared against judge.family. */
  readonly family?: string;
  /** Produce raw contract JSON for a turn. May throw — counted as invalid. */
  readonly write: (input: WriterInput) => string | Promise<string>;
}

export interface JudgeRequest {
  readonly caseId: string;
  readonly currentTurn: string;
  readonly write: GroundedWrite;
  /** The write after fixed-downstream normalization. */
  readonly memoryInput: MemoryWriteInput;
}

export interface JudgeScore {
  /** Quality in [0, 1] — how durable/faithful/useful the write is. */
  readonly quality: number;
  readonly note?: string;
}

export interface CrossFamilyJudge {
  readonly name: string;
  /** Model family of the judge — must differ from the writer's. */
  readonly family: string;
  readonly score: (request: JudgeRequest) => JudgeScore | Promise<JudgeScore>;
}

/** Fixed downstream normalization applied to every accepted write. */
export type DownstreamAdapter = (write: GroundedWrite) => MemoryWriteInput;

// ---------------------------------------------------------------------------
// Axes
// ---------------------------------------------------------------------------

export interface WriteEvalAxes {
  /** Fraction of attempted writes passing the 5-field schema (0–1, max). */
  readonly conformance: number;
  /** Fraction of attempted writes whose quote is verbatim in the turn (max). */
  readonly groundedness: number;
  /** Fraction of gold-labeled cases decided correctly (max; 1 if unlabeled). */
  readonly abstentionCalibration: number;
  /** Mean judge quality over downstream-accepted writes (0–1, max). */
  readonly judgedQuality: number;
  /** Mean wall ms per case (MINIMIZED). */
  readonly meanLatencyMs: number;
}

interface AxisSpec {
  readonly name: keyof WriteEvalAxes;
  readonly maximize: boolean;
}

const AXIS_SPECS: readonly AxisSpec[] = [
  { name: "conformance", maximize: true },
  { name: "groundedness", maximize: true },
  { name: "abstentionCalibration", maximize: true },
  { name: "judgedQuality", maximize: true },
  { name: "meanLatencyMs", maximize: false },
];

/**
 * a Pareto-dominates b iff a is no worse on every axis and strictly better
 * on at least one.
 */
export function dominates(a: WriteEvalAxes, b: WriteEvalAxes): boolean {
  let strictlyBetter = false;
  for (const { name, maximize } of AXIS_SPECS) {
    const av = a[name];
    const bv = b[name];
    if (maximize ? av < bv : av > bv) return false;
    if (av !== bv) strictlyBetter = true;
  }
  return strictlyBetter;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export interface CandidateEvalResult {
  readonly name: string;
  readonly family?: string;
  /** Judge and writer are from different model families. */
  readonly crossFamily: boolean;
  readonly axes: WriteEvalAxes;
  readonly cases: number;
  /** Emitted write objects attempted (excludes abstentions). */
  readonly attemptedWrites: number;
  readonly acceptedWrites: number;
  readonly abstained: number;
  /** Responses that were not parseable contract JSON. */
  readonly invalidResponses: number;
  /** Judge calls that threw or returned a score outside [0, 1] — the write
   * counts as accepted but unjudged; the run continues with partials. */
  readonly judgeErrors: number;
  readonly labeledCases: number;
}

export interface GroundedWriteEvalReport {
  readonly schema: typeof EVAL_SCHEMA;
  readonly judge: { readonly name: string; readonly family: string };
  readonly candidates: readonly CandidateEvalResult[];
  /** Names of candidates on the Pareto frontier. */
  readonly frontier: readonly string[];
}

export interface RunEvalOptions {
  readonly cases: readonly WriteEvalCase[];
  readonly candidates: readonly WriterCandidate[];
  readonly judge: CrossFamilyJudge;
  /** Fixed downstream normalization; defaults to the contract adapter. */
  readonly downstream?: DownstreamAdapter;
  /** Wall clock in ms — injectable so tests are deterministic. */
  readonly now?: () => number;
}

async function evaluateCandidate(
  candidate: WriterCandidate,
  cases: readonly WriteEvalCase[],
  judge: CrossFamilyJudge,
  downstream: DownstreamAdapter,
  now: () => number
): Promise<CandidateEvalResult> {
  let schemaOk = 0;
  let quoteOk = 0;
  let attempted = 0;
  let accepted = 0;
  let abstained = 0;
  let invalidResponses = 0;
  let labeled = 0;
  let labeledCorrect = 0;
  let qualitySum = 0;
  let judged = 0;
  let judgeErrors = 0;
  let latencySum = 0;

  for (const evalCase of cases) {
    const start = now();
    let rawText: string;
    try {
      rawText = await candidate.write({
        currentTurn: evalCase.currentTurn,
        priorTurns: evalCase.priorTurns ?? [],
      });
    } catch {
      rawText = "";
    }
    latencySum += now() - start;

    const parsed =
      rawText === ""
        ? { kind: "invalid" as const, reasons: ["writer threw or returned empty"] }
        : parseGroundedWriteResponse(rawText, evalCase.currentTurn);

    if (parsed.kind === "invalid") {
      invalidResponses++;
      attempted++; // one failed attempt consumes the case
      if (evalCase.gold !== undefined) labeled++;
      continue;
    }
    if (parsed.kind === "abstain") {
      abstained++;
      if (evalCase.gold !== undefined) {
        labeled++;
        if (evalCase.gold === "abstain") labeledCorrect++;
      }
      continue;
    }

    // Score each attempted write on both axes independently: conformance
    // ignores the quote-vs-source check; groundedness checks only the quote.
    // SAFETY: parsed.kind === "writes" proves rawText is this envelope.
    // trim() mirrors parseGroundedWriteResponse: a leading BOM or no-break
    // space makes bare JSON.parse throw and would crash the whole run.
    const emitted = EmittedWrites.parse(JSON.parse(rawText.trim())).memories;
    attempted += emitted.length;
    for (const rawWrite of emitted) {
      if (validateGroundedWriteFields(rawWrite).ok) schemaOk++;
      const extracted = QuoteField.safeParse(rawWrite);
      if (
        extracted.success &&
        quoteCarriesEvidence(extracted.data.quote) &&
        quoteIsInTurn(extracted.data.quote, evalCase.currentTurn)
      ) {
        quoteOk++;
      }
    }

    if (evalCase.gold !== undefined) {
      labeled++;
      if (evalCase.gold === "emit" && parsed.writes.length > 0) labeledCorrect++;
    }

    for (const write of parsed.writes) {
      const memoryInput = downstream(write);
      accepted++;
      let scored: JudgeScore;
      try {
        scored = await judge.score({
          caseId: evalCase.id,
          currentTurn: evalCase.currentTurn,
          write,
          memoryInput,
        });
      } catch {
        judgeErrors++;
        continue;
      }
      const quality = z.number().finite().min(0).max(1).safeParse(scored?.quality);
      if (!quality.success) {
        judgeErrors++;
        continue;
      }
      qualitySum += quality.data;
      judged++;
    }
  }

  return {
    name: candidate.name,
    family: candidate.family,
    crossFamily:
      candidate.family !== undefined && candidate.family.trim().toLowerCase() !== judge.family.trim().toLowerCase(),
    axes: {
      // A candidate that never attempts a write demonstrates no conformance or
      // grounding — scoring it 1 vacuously would let always-abstain writers win
      // the frontier on axes they never exercised (same rule as judgedQuality).
      conformance: attempted === 0 ? 0 : schemaOk / attempted,
      groundedness: attempted === 0 ? 0 : quoteOk / attempted,
      abstentionCalibration: labeled === 0 ? 1 : labeledCorrect / labeled,
      judgedQuality: judged === 0 ? 0 : qualitySum / judged,
      meanLatencyMs: cases.length === 0 ? 0 : latencySum / cases.length,
    },
    cases: cases.length,
    attemptedWrites: attempted,
    acceptedWrites: accepted,
    abstained,
    invalidResponses,
    judgeErrors,
    labeledCases: labeled,
  };
}

/**
 * Run the eval and compute the Pareto frontier across all candidates.
 */
export async function runGroundedWriteEval(options: RunEvalOptions): Promise<GroundedWriteEvalReport> {
  const downstream = options.downstream ?? groundedWriteToMemoryWriteInput;
  const now = options.now ?? (() => Date.now());
  const results: CandidateEvalResult[] = [];
  for (const candidate of options.candidates) {
    results.push(await evaluateCandidate(candidate, options.cases, options.judge, downstream, now));
  }
  const frontier = results.filter((a) => !results.some((b) => b !== a && dominates(b.axes, a.axes))).map((r) => r.name);
  return {
    schema: EVAL_SCHEMA,
    judge: { name: options.judge.name, family: options.judge.family },
    candidates: results,
    frontier,
  };
}
