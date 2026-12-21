/**
 * Multi-language recall-delta scorer for session-history backfill.
 *
 * A question set is a JSON array of `{ question, answer, language? }` entries
 * written in any language (English, Russian, Chinese, …). For every question
 * the caller runs one recall and returns the recalled text corpus; the
 * question counts as a hit when the expected answer appears in that corpus
 * after Unicode-normalized, case-folded, whitespace-tolerant matching.
 *
 * The score is recorded as a baseline before the backfill (`--baseline`) and
 * compared against the post-import score so the recall gain is measurable:
 * before/after hits, rate, and a per-language breakdown.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { z } from "zod";

import { RESERVED_PROTO_KEYS } from "../access-errors.js";
import type {
  BackfillQuestion,
  BackfillQuestionResult,
  BackfillRecallBaseline,
  BackfillRecallDeltaReport,
  BackfillRecallLanguageTally,
  BackfillRecallScore,
} from "./types.js";

const questionSchema = z.looseObject({
  question: z.string().trim().min(1),
  answer: z.string().trim().min(1),
  language: z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) => !RESERVED_PROTO_KEYS.includes(value),
      "language must not be a reserved prototype key (__proto__/constructor/prototype)",
    )
    .optional(),
});

const questionFileSchema = z.array(questionSchema);

export async function loadBackfillQuestions(filePath: string): Promise<BackfillQuestion[]> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `cannot read questions file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`questions file ${filePath} is not valid JSON`);
  }
  const parsed = questionFileSchema.safeParse(payload);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
      .join("; ");
    throw new Error(
      `questions file ${filePath} must be a JSON array of {question, answer, language?}: ${detail}`,
    );
  }
  return parsed.data;
}

const SCRIPT_LANGUAGE_PATTERNS: ReadonlyArray<{ language: string; pattern: RegExp }> = [
  { language: "ru", pattern: /[\u0400-\u04FF]/u },
  { language: "ja", pattern: /[\u3040-\u30FF]/u },
  { language: "zh", pattern: /[\u4E00-\u9FFF]/u },
  { language: "ko", pattern: /[\uAC00-\uD7AF]/u },
  { language: "ar", pattern: /[\u0600-\u06FF]/u },
  { language: "he", pattern: /[\u0590-\u05FF]/u },
];

/** Script-based language guess used when a question has no explicit `language`. */
export function inferQuestionLanguage(question: string): string {
  for (const { language, pattern } of SCRIPT_LANGUAGE_PATTERNS) {
    if (pattern.test(question)) return language;
  }
  return "en";
}

const CASE_FOLD_EXPANSIONS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /ß/g, replacement: "ss" },
  { pattern: /ς/g, replacement: "σ" },
  { pattern: /ϐ/g, replacement: "β" },
  { pattern: /ϑ/g, replacement: "θ" },
  { pattern: /ϕ/g, replacement: "φ" },
  { pattern: /ϖ/g, replacement: "π" },
  { pattern: /ϰ/g, replacement: "κ" },
  { pattern: /ϱ/g, replacement: "ρ" },
  { pattern: /ϵ/g, replacement: "ε" },
  { pattern: /ẛ/g, replacement: "ṡ" },
];

export function normalizeRecallText(text: string): string {
  // NFKC folds compatibility forms (full-width letters, ligatures) and
  // toLowerCase handles ordinary case; the expansions above add the Unicode
  // full-case-fold mappings toLowerCase omits (ß → ss, final sigma → σ, …).
  let folded = text.normalize("NFKC").toLowerCase();
  for (const { pattern, replacement } of CASE_FOLD_EXPANSIONS) {
    folded = folded.replace(pattern, replacement);
  }
  return folded.replace(/\s+/gu, " ").trim();
}

function answerInText(answer: string, corpus: string): boolean {
  const normalizedAnswer = normalizeRecallText(answer);
  if (normalizedAnswer.length === 0) return false;
  const normalizedCorpus = normalizeRecallText(corpus);
  if (normalizedCorpus.includes(normalizedAnswer)) return true;
  const compactAnswer = normalizedAnswer.replace(/\s+/gu, "");
  if (compactAnswer.length === 0) return false;
  return normalizedCorpus.replace(/\s+/gu, "").includes(compactAnswer);
}

/** Code-unit string order: deterministic across host locales and ICU versions. */
function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function hashBackfillQuestions(questions: readonly BackfillQuestion[]): string {
  const canonical = questions
    .map((question) => ({
      question: question.question,
      answer: question.answer,
      language: question.language ?? inferQuestionLanguage(question.question),
    }))
    .sort((left, right) => {
      const byQuestion = compareCodeUnits(left.question, right.question);
      if (byQuestion !== 0) return byQuestion;
      const byAnswer = compareCodeUnits(left.answer, right.answer);
      if (byAnswer !== 0) return byAnswer;
      return compareCodeUnits(left.language, right.language);
    });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

export type BackfillRecallTexts = (question: string) => Promise<readonly string[]>;

export async function scoreBackfillRecall(
  questions: readonly BackfillQuestion[],
  recall: BackfillRecallTexts,
): Promise<BackfillRecallScore> {
  const results: BackfillQuestionResult[] = [];
  // SAFETY: prototype-free map — a question language of `__proto__` gets an
  // ordinary entry instead of reaching Object.prototype.
  const byLanguage = Object.create(null) as Record<string, BackfillRecallLanguageTally>;
  let hits = 0;
  for (const question of questions) {
    const language = question.language ?? inferQuestionLanguage(question.question);
    const texts = await recall(question.question);
    const corpus = texts.join("\n");
    const hit = answerInText(question.answer, corpus);
    let matchedResultIndex: number | undefined;
    if (hit) {
      hits += 1;
      const index = texts.findIndex((text) => answerInText(question.answer, text));
      if (index >= 0) matchedResultIndex = index;
    }
    const result: BackfillQuestionResult = {
      question: question.question,
      answer: question.answer,
      language,
      hit,
    };
    if (matchedResultIndex !== undefined) result.matchedResultIndex = matchedResultIndex;
    results.push(result);
    const tally = byLanguage[language] ?? { hits: 0, total: 0 };
    tally.total += 1;
    if (hit) tally.hits += 1;
    byLanguage[language] = tally;
  }
  const total = questions.length;
  return {
    questionsHash: hashBackfillQuestions(questions),
    total,
    hits,
    rate: total === 0 ? 0 : hits / total,
    byLanguage,
    results,
  };
}

export function baselineFromScore(
  score: BackfillRecallScore,
  recordedAt: string,
): BackfillRecallBaseline {
  return {
    recordedAt,
    hits: score.hits,
    total: score.total,
    byLanguage: score.byLanguage,
  };
}

export function computeRecallDelta(
  questionsHash: string,
  baseline: BackfillRecallBaseline | undefined,
  current: BackfillRecallScore,
): BackfillRecallDeltaReport {
  const report: BackfillRecallDeltaReport = { questionsHash, current };
  if (baseline === undefined) return report;
  report.baseline = baseline;
  const beforeRate = baseline.total === 0 ? 0 : baseline.hits / baseline.total;
  report.delta = { hits: current.hits - baseline.hits, rate: current.rate - beforeRate };
  return report;
}
