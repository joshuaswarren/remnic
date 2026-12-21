/**
 * Leave-one-out counterfactual attribution (issue #15827).
 *
 * `remnic xray` attributes results that WERE returned; excerpt attribution
 * maps injected text back to its sources. Neither answers the question an
 * operator asks after a bad answer: which single injected memory caused
 * this? Inspired by onebadmemory/why.py's drop-each-memory pass, this
 * module re-scores the injected context once per memory with that memory
 * removed and reports which single removal most changes the outcome.
 *
 * Host-agnostic and strictly READ-ONLY: it persists nothing, indexes
 * nothing, and never mutates recall behaviour. The scorer is injected so
 * any host (bench adapter, orchestrator, eval harness) supplies its own
 * answer function — this module never reaches a model itself.
 *
 * Harm semantics: `scoreDelta = sans_i.score - baseline.score`, so a
 * POSITIVE delta means removing the memory improved the outcome — the
 * memory was hurting. When no numeric score exists, an answer change
 * alone marks the memory as causally implicated. A report with no
 * positive-harm entry carries `culpritMemoryIndex: null` — no single
 * memory is responsible, and we say so rather than naming a scapegoat.
 */

import { isRecord, optionalString } from "./store-contract.js";

/** What the injected scorer returns for one candidate memory list. */
export interface RecallLooOutcome {
  /** The answer produced for this memory list. */
  answer: string;
  /** Optional quality score; higher is better. Non-finite / absent → null. */
  score?: number | null;
  /** Optional aggregate logprob of the answer. Higher is better. */
  logprob?: number | null;
}

/**
 * Injected answer function. Called once with the full memory list
 * (baseline) and once per memory with that memory removed. Implementations
 * may be sync or async.
 */
export type RecallLooScorer = (
  memories: readonly string[],
) => RecallLooOutcome | Promise<RecallLooOutcome>;

/** Default cap on memories per pass: keeps scorer calls bounded at N+1. */
export const LOO_ATTRIBUTION_MAX_MEMORIES_DEFAULT = 64;

/** Weight added to harmScore when removal flips the answer. */
const ANSWER_CHANGE_WEIGHT = 1;

/** Per-memory verdict after its leave-one-out evaluation. */
export type RecallLooVerdict =
  | "culprit"
  | "harmful"
  | "neutral"
  | "helpful"
  | "error";

export interface RecallLooEntry {
  /** Index into the input memory list (stable across sorting). */
  memoryIndex: number;
  /** Single-line bounded preview of the memory text (<= 80 chars). */
  memoryPreview: string;
  /** True when removing the memory produced a different answer. */
  answerChanged: boolean;
  /**
   * sans_i.score - baseline.score, or null when either side lacks a
   * finite score. Positive = removal improved the outcome.
   */
  scoreDelta: number | null;
  /** sans_i.logprob - baseline.logprob, or null when unavailable. */
  logprobDelta: number | null;
  /**
   * Composite harm ranking: max(0, scoreDelta) + answer-change weight.
   * Higher = removing this memory moves the outcome further.
   */
  harmScore: number;
  verdict: RecallLooVerdict;
  /** Scorer failure message; only set when verdict is "error". */
  error?: string;
}

/** Normalized scorer output the report carries verbatim. */
export interface RecallLooBaseline {
  answer: string;
  score: number | null;
  logprob: number | null;
}

export interface RecallLooAttribution {
  /** Stable v1 tag so consumers can version-gate their parsers. */
  schemaVersion: "1";
  /** Total scorer calls issued: memories + 1 baseline. */
  evaluations: number;
  baseline: RecallLooBaseline;
  /**
   * Index of the single memory whose removal most improves the outcome,
   * or null when no removal moves the outcome positively. An honest null
   * means "no single memory is responsible".
   */
  culpritMemoryIndex: number | null;
  /** Entries sorted by harmScore desc, memoryIndex asc. */
  entries: RecallLooEntry[];
}

const PREVIEW_CHARS = 80;

function previewOf(memory: string): string {
  const singleLine = memory.replace(/\s+/g, " ").trim();
  return singleLine.length <= PREVIEW_CHARS
    ? singleLine
    : `${singleLine.slice(0, PREVIEW_CHARS - 1)}…`;
}

function finiteOrNull(value: number | null | undefined): number | null {
  const coalesced = value ?? NaN;
  return Number.isFinite(coalesced) ? coalesced : null;
}

function normalizeOutcome(outcome: RecallLooOutcome): RecallLooBaseline {
  if (!isRecord(outcome)) {
    throw new TypeError("scorer must return an outcome object");
  }
  return {
    answer: optionalString(outcome.answer) ?? "",
    score: finiteOrNull(outcome.score),
    logprob: finiteOrNull(outcome.logprob),
  };
}

/**
 * Run the leave-one-out attribution pass. Sequential scorer calls keep
 * ordering deterministic and rate-limit friendly.
 */
export async function runRecallLooAttribution(input: {
  memories: readonly string[];
  scorer: RecallLooScorer;
  /** Bound on scorer calls; defaults to LOO_ATTRIBUTION_MAX_MEMORIES_DEFAULT. */
  maxMemories?: number;
}): Promise<RecallLooAttribution> {
  if (!isRecord(input)) {
    throw new TypeError("input must be an object");
  }
  const { memories, scorer } = input;
  if (
    !Array.isArray(memories) ||
    memories.length === 0 ||
    memories.some((memory) => optionalString(memory) === undefined)
  ) {
    throw new TypeError("memories must be a non-empty array of strings");
  }
  if (!(scorer instanceof Function)) {
    throw new TypeError("scorer must be a function");
  }
  const maxMemories =
    input.maxMemories === undefined
      ? LOO_ATTRIBUTION_MAX_MEMORIES_DEFAULT
      : input.maxMemories;
  if (!Number.isInteger(maxMemories) || maxMemories < 1) {
    throw new RangeError("maxMemories must be a positive integer");
  }
  if (memories.length > maxMemories) {
    throw new RangeError(
      `memories length ${memories.length} exceeds maxMemories ${maxMemories}`,
    );
  }

  const baseline = normalizeOutcome(await scorer(memories));

  const entries: RecallLooEntry[] = [];
  for (let index = 0; index < memories.length; index += 1) {
    const sans = memories.filter((_, drop) => drop !== index);
    try {
      const outcome = normalizeOutcome(await scorer(sans));
      const answerChanged = outcome.answer !== baseline.answer;
      const scoreDelta =
        outcome.score !== null && baseline.score !== null
          ? outcome.score - baseline.score
          : null;
      const logprobDelta =
        outcome.logprob !== null && baseline.logprob !== null
          ? outcome.logprob - baseline.logprob
          : null;
      const harmScore =
        Math.max(0, scoreDelta ?? 0) +
        (answerChanged ? ANSWER_CHANGE_WEIGHT : 0);
      let verdict: RecallLooVerdict = "neutral";
      if (answerChanged || (scoreDelta !== null && scoreDelta > 0)) {
        verdict = "harmful";
      } else if (scoreDelta !== null && scoreDelta < 0) {
        verdict = "helpful";
      }
      entries.push({
        memoryIndex: index,
        memoryPreview: previewOf(memories[index]),
        answerChanged,
        scoreDelta,
        logprobDelta,
        harmScore,
        verdict,
      });
    } catch (error) {
      entries.push({
        memoryIndex: index,
        memoryPreview: previewOf(memories[index]),
        answerChanged: false,
        scoreDelta: null,
        logprobDelta: null,
        harmScore: 0,
        verdict: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  entries.sort(
    (a, b) => b.harmScore - a.harmScore || a.memoryIndex - b.memoryIndex,
  );

  const top = entries[0];
  const culpritMemoryIndex =
    top && top.harmScore > 0 ? top.memoryIndex : null;
  if (culpritMemoryIndex !== null) {
    top.verdict = "culprit";
  }

  return {
    schemaVersion: "1",
    evaluations: memories.length + 1,
    baseline,
    culpritMemoryIndex,
    entries,
  };
}

/**
 * Clone an attribution report for snapshot carriage. Field-by-field so a
 * malformed report fails loudly rather than smuggling junk into a receipt.
 */
export function cloneLooAttribution(
  report: RecallLooAttribution,
): RecallLooAttribution {
  if (!isRecord(report)) {
    throw new TypeError("RecallLooAttribution must be an object");
  }
  return {
    schemaVersion: "1",
    evaluations: report.evaluations,
    baseline: { ...report.baseline },
    culpritMemoryIndex: report.culpritMemoryIndex,
    entries: report.entries.map((entry) => ({ ...entry })),
  };
}
