/**
 * Open-question lifecycle.
 *
 * `StorageManager.writeQuestion` only ever adds files to `questions/`, and
 * nothing ever retired them, so a long-lived store accumulates tens of
 * thousands of open questions that no surface can usefully show. This module
 * keeps the active set small without deleting anything:
 *
 *  - a question answered by a newly persisted fact is marked resolved;
 *  - a question past its age limit, beyond the open cap, or a near-duplicate
 *    of a better one moves to `questions/archive/` (cold history).
 *
 * Archived files stay readable on disk. `readQuestions` lists only the
 * top-level `*.md` files, so the archive never reaches recall or the tools.
 * Planning is pure (`planQuestionLifecycle`); `sweepQuestions` applies a plan.
 */

import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { QuestionLifecycleConfig } from "./questions-lifecycle-config.js";

/** The fields ranking needs; recall hands over rows without a file path. */
export interface RankableQuestion {
  id: string;
  question: string;
  priority: number;
  created: string;
  resolved?: boolean;
}

export interface LifecycleQuestion extends RankableQuestion {
  context: string;
  resolved: boolean;
  filePath: string;
}

export type QuestionDisposition = "answered" | "expired" | "overflow" | "duplicate";

export interface QuestionLifecyclePlan {
  /** Questions retired this sweep, with the reason; each moves to cold history. */
  retire: Array<{ question: LifecycleQuestion; reason: QuestionDisposition }>;
  /** Open questions that stay in the active set, best first. */
  keep: LifecycleQuestion[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DUPLICATE_JACCARD = 0.8;
const ANSWER_COVERAGE = 0.8;
const MIN_ANSWER_TOKENS = 4;

const STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "were", "with", "that", "this", "what", "when", "where", "which", "who",
  "whom", "whose", "why", "how", "does", "did", "has", "have", "had", "can", "could", "would", "should", "will",
  "about", "from", "into", "than", "then", "there", "their", "they", "them", "your", "you", "its", "not", "but",
  "any", "all", "out", "off", "over", "some", "such", "been", "being", "more", "most", "also", "just", "only",
]);

export function questionTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/u)) {
    if (raw.length >= 3 && !STOPWORDS.has(raw)) out.add(raw);
  }
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function createdMs(question: RankableQuestion): number {
  const ms = Date.parse(question.created);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Best first: priority, then newest, then id (total order). */
function compareQuestions(left: RankableQuestion, right: RankableQuestion): number {
  return right.priority - left.priority || createdMs(right) - createdMs(left) || left.id.localeCompare(right.id);
}

function isOpen(question: RankableQuestion): boolean {
  return !question.resolved && question.question.trim().length > 0;
}

/**
 * Open questions that a fact in `factTexts` answers. A fact answers a question
 * only when it contains at least 80% of the question's distinctive words, and
 * the question has at least four of them; looser overlap is not an answer.
 * Ids in `excludeIds` (questions written from the same extraction) are never
 * answered by the facts that produced them.
 */
export function findAnsweredQuestions(
  open: readonly LifecycleQuestion[],
  factTexts: readonly string[],
  excludeIds: ReadonlySet<string> = new Set(),
): Set<string> {
  const factTokens = factTexts.map(questionTokens);
  const answered = new Set<string>();
  for (const question of open) {
    if (!isOpen(question) || excludeIds.has(question.id)) continue;
    const wanted = questionTokens(question.question);
    if (wanted.size < MIN_ANSWER_TOKENS) continue;
    for (const tokens of factTokens) {
      let hit = 0;
      for (const token of wanted) if (tokens.has(token)) hit += 1;
      if (hit / wanted.size >= ANSWER_COVERAGE) {
        answered.add(question.id);
        break;
      }
    }
  }
  return answered;
}

interface DuplicateSplit<T> {
  keep: T[];
  duplicates: T[];
  /** Sorted remainder never examined once `keep` filled — not tokenized, not compared. */
  overflow: T[];
}

/** Splits open questions into `keep` (best first, no near-duplicates), `duplicates`, and `overflow`. */
function collapseDuplicates<T extends RankableQuestion>(open: readonly T[], keepLimit?: number): DuplicateSplit<T> {
  const keep: T[] = [];
  const keptTokens: Array<Set<string>> = [];
  const duplicates: T[] = [];
  const overflow: T[] = [];
  for (const question of [...open].sort(compareQuestions)) {
    if (keepLimit !== undefined && keep.length >= keepLimit) {
      overflow.push(question);
      continue;
    }
    const tokens = questionTokens(question.question);
    if (keptTokens.some((other) => jaccard(tokens, other) >= DUPLICATE_JACCARD)) {
      duplicates.push(question);
    } else {
      keep.push(question);
      keptTokens.push(tokens);
    }
  }
  return { keep, duplicates, overflow };
}

/** Top `limit` genuinely open questions: unresolved, non-blank, near-duplicates collapsed. */
export function rankOpenQuestions<T extends RankableQuestion>(questions: readonly T[], limit: number): T[] {
  if (limit <= 0) return [];
  return collapseDuplicates(questions.filter(isOpen), limit).keep;
}

export function planQuestionLifecycle(
  questions: readonly LifecycleQuestion[],
  options: {
    now: number;
    maxOpen: number;
    maxAgeDays: number;
    answered?: ReadonlySet<string>;
  },
): QuestionLifecyclePlan {
  const retire: QuestionLifecyclePlan["retire"] = [];
  const stillOpen: LifecycleQuestion[] = [];
  for (const question of questions) {
    if (!isOpen(question)) continue;
    if (options.answered?.has(question.id)) retire.push({ question, reason: "answered" });
    else stillOpen.push(question);
  }

  const fresh: LifecycleQuestion[] = [];
  const cutoff = options.maxAgeDays > 0 ? options.now - options.maxAgeDays * DAY_MS : Number.NEGATIVE_INFINITY;
  for (const question of stillOpen) {
    if (createdMs(question) < cutoff) retire.push({ question, reason: "expired" });
    else fresh.push(question);
  }

  const { keep, duplicates, overflow } = collapseDuplicates(fresh, options.maxOpen > 0 ? options.maxOpen : undefined);
  for (const question of duplicates) retire.push({ question, reason: "duplicate" });
  for (const question of overflow) retire.push({ question, reason: "overflow" });
  return { retire, keep };
}

export interface QuestionSweepResult {
  open: number;
  retired: number;
  byReason: Record<QuestionDisposition, number>;
  dryRun: boolean;
}

export interface QuestionStore {
  readQuestions(opts?: { unresolvedOnly?: boolean }): Promise<LifecycleQuestion[]>;
  invalidateQuestionsCache(): void;
  /**
   * Write-through for archive: called after a file is moved to
   * `questions/archive/` so the in-memory open-questions index drops the
   * record without a directory re-scan. `dirMtimeMs` is the post-move
   * stat-verified questions/ dir mtime so the index's external-write
   * fence absorbs this process's own bump. Optional: stores without an
   * index keep the existing invalidateQuestionsCache() behavior.
   */
  removeQuestionFromIndex?(filePath: string, dirMtimeMs?: number): void;
  /**
   * Secure-file IO used for the archive move when the store provides it
   * (e.g. StorageManager): the source decrypts under its own path-bound AAD
   * and the annotated plaintext re-encrypts under the archive path's AAD, so
   * archived questions stay readable on encrypted stores. A raw byte copy
   * would carry an AAD binding a path the file no longer sits at and would
   * never decrypt again. Stores without these use raw file IO.
   */
  readStorageSecureFile?(filePath: string): Promise<string>;
  writeStorageSecureFile?(filePath: string, content: string): Promise<void>;
}

function annotateQuestionForArchive(raw: string, reason: QuestionDisposition, at: string): string {
  let text = raw;
  if (reason === "answered") text = text.replace(/^resolved: false$/mu, "resolved: true");
  const lines = [`archivedAt: ${JSON.stringify(at)}`, `archiveReason: ${JSON.stringify(reason)}`];
  const close = text.indexOf("\n---\n\n");
  if (close === -1) return text;
  return `${text.slice(0, close)}\n${lines.join("\n")}${text.slice(close)}`;
}

async function moveToArchive(
  store: QuestionStore,
  question: LifecycleQuestion,
  reason: QuestionDisposition,
  at: string,
): Promise<boolean> {
  const dir = path.dirname(question.filePath);
  const archiveDir = path.join(dir, "archive");
  const secureRead = store.readStorageSecureFile?.bind(store);
  const secureWrite = store.writeStorageSecureFile?.bind(store);
  const secure = secureRead !== undefined && secureWrite !== undefined;
  let raw: string;
  try {
    raw = secure ? await secureRead(question.filePath) : await readFile(question.filePath, "utf-8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return false;
    throw err;
  }
  const target = path.join(archiveDir, path.basename(question.filePath));
  const annotated = annotateQuestionForArchive(raw, reason, at);
  if (secure) {
    // writeMaybeEncryptedFile mkdirs the destination dir itself and binds the
    // AAD to the archive path — the archived file stays decryptable.
    await secureWrite(target, annotated);
  } else {
    await mkdir(archiveDir, { recursive: true });
    await writeFile(target, annotated, "utf-8");
  }
  await unlink(question.filePath);
  return true;
}

/**
 * Applies the lifecycle to one store. `factTexts` are the facts the caller just
 * persisted (omit for a plain age/cap sweep); `excludeIds` are questions that
 * the same extraction wrote. `maxRetire` bounds the work of one call so a large
 * backlog drains over several calls instead of stalling one.
 */
export async function sweepQuestions(
  store: QuestionStore,
  config: Pick<QuestionLifecycleConfig, "maxOpen" | "maxAgeDays">,
  options: {
    now?: number;
    dryRun?: boolean;
    factTexts?: readonly string[];
    excludeIds?: ReadonlySet<string>;
    maxRetire?: number;
  } = {},
): Promise<QuestionSweepResult> {
  const now = options.now ?? Date.now();
  const open = await store.readQuestions({ unresolvedOnly: true });
  const answered = findAnsweredQuestions(open, options.factTexts ?? [], options.excludeIds);
  const plan = planQuestionLifecycle(open, { now, maxOpen: config.maxOpen, maxAgeDays: config.maxAgeDays, answered });
  const byReason = { answered: 0, expired: 0, overflow: 0, duplicate: 0 } satisfies Record<QuestionDisposition, number>;
  const at = new Date(now).toISOString();
  const batch = options.maxRetire === undefined ? plan.retire : plan.retire.slice(0, options.maxRetire);
  let retired = 0;
  for (const { question, reason } of batch) {
    if (!options.dryRun && !(await moveToArchive(store, question, reason, at))) continue;
    if (!options.dryRun) {
      // Post-move stat verifies the dir-mtime bump the index fence absorbs.
      const movedDirStat = await stat(path.dirname(question.filePath)).catch(() => null);
      store.removeQuestionFromIndex?.(question.filePath, movedDirStat?.mtimeMs);
    }
    byReason[reason] += 1;
    retired += 1;
  }
  if (!options.dryRun && retired > 0) store.invalidateQuestionsCache();
  return { open: plan.keep.length + plan.retire.length - retired, retired, byReason, dryRun: options.dryRun === true };
}
