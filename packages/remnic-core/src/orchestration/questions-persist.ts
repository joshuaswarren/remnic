/**
 * Persists the questions an extraction produced and, when
 * `questionLifecycle.enabled`, keeps the open set bounded. Extracted from
 * extraction-persist.ts (structural ceiling).
 */
import { log } from "../logger.js";
import { sweepQuestions, type QuestionStore } from "../questions-lifecycle.js";
import type { QuestionLifecycleConfig } from "../questions-lifecycle-config.js";

/** Most questions one extraction pass retires; the CLI sweeps the rest. */
export const MAX_RETIRE_PER_PASS = 500;

export interface PersistableQuestion {
  question: string;
  context?: string;
  priority: number;
}

export async function persistExtractedQuestions(input: {
  storage: QuestionStore & { writeQuestion(question: string, context: string, priority: number): Promise<string> };
  questions: readonly PersistableQuestion[];
  factTexts: readonly string[];
  lifecycle: QuestionLifecycleConfig;
  /** Returns true when the question text may be stored (injection screen). */
  allow: (text: string) => boolean;
  onWritten: (id: string) => void;
}): Promise<void> {
  const written = new Set<string>();
  for (const q of input.questions) {
    if (!input.allow(`${q.question}\n${q.context ?? ""}`)) continue;
    const id = await input.storage.writeQuestion(q.question, q.context ?? "", q.priority);
    if (id) {
      written.add(id);
      input.onWritten(id);
    }
  }
  if (!input.lifecycle.enabled) return;
  try {
    await sweepQuestions(input.storage, input.lifecycle, {
      factTexts: input.factTexts,
      excludeIds: written,
      maxRetire: MAX_RETIRE_PER_PASS,
    });
  } catch (err) {
    log.warn(`question lifecycle sweep failed (non-fatal): ${err}`);
  }
}
