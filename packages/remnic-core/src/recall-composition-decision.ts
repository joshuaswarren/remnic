/**
 * Recall composition decision (#2972 layer 2).
 *
 * Extracted from recall-internal so that file stays under its ratchet
 * ceiling. Classifies injected memory context as complete / degraded /
 * missing, builds the compact (first-line) form from section buckets,
 * and turns outer-recall failures into the missing-note instead of "".
 */

import type { RecallCompositionObserver, RenderedRecallMemories } from "./recall-rendered-memories.js";
import { isAbortError } from "./abort-error.js";
import {
  boundRecallContextComposition,
  composeMissingMemoryContext,
  composeRecallContext,
  RECALL_CONTEXT_SEPARATOR,
  type RecallContextComposition,
} from "./recall-context-composition.js";
import {
  describeSearchDegradations,
  fatalSearchDegradations,
  type SearchDegradation,
} from "./search/port.js";

export type RecallCompositionChunk = string | { readonly content: string };

export interface DecideRecallContextCompositionInput {
  context: string;
  compactContext?: string;
  footer?: string;
  maxChars: number;
  /** Mid-recall backend degradations (#3082). Absent on the healthy path. */
  backendDegradations?: readonly SearchDegradation[];
  /**
   * When false, `{ backend: "qmd", code: "backend_unavailable" }` is the
   * QMD-disabled/noop skip marker, not an outage. Other backends still count.
   * Default true so unit tests that pass degradations stay honest.
   */
  qmdExpected?: boolean;
}

export interface DecidedRecallContextComposition {
  composition: RecallContextComposition;
  context: string;
  truncated: boolean;
}

function firstLine(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";
  const newline = trimmed.indexOf("\n");
  return newline === -1 ? trimmed : trimmed.slice(0, newline).trimEnd();
}

function chunkContent(chunk: RecallCompositionChunk): string {
  return typeof chunk === "string" ? chunk : chunk.content;
}

/**
 * Shallow form of every section chunk: the first line of each entry,
 * so a budget miss prefers breadth-complete-but-shallow over a clipped
 * tail. Empty chunks contribute nothing.
 */
export function compactRecallContextFromBuckets(
  buckets: Iterable<readonly [unknown, readonly RecallCompositionChunk[]]>,
): string {
  const sections: string[] = [];
  for (const [, chunks] of buckets) {
    const lines: string[] = [];
    for (const chunk of chunks) {
      const line = firstLine(chunkContent(chunk));
      if (line.length > 0) lines.push(line);
    }
    if (lines.length > 0) sections.push(lines.join("\n"));
  }
  return sections.join(RECALL_CONTEXT_SEPARATOR);
}

export function decideRecallContextComposition(
  input: DecideRecallContextCompositionInput,
): DecidedRecallContextComposition {
  const observed = input.backendDegradations ?? [];
  const qmdExpected = input.qmdExpected !== false;
  const fatal = fatalSearchDegradations(observed).filter(
    (d) => qmdExpected || d.backend !== "qmd" || d.code !== "backend_unavailable",
  );
  if (fatal.length > 0 && input.context.trim().length === 0) {
    const missing = composeMissingMemoryContext({
      detail: describeSearchDegradations(fatal),
    });
    const composition = input.footer
      ? { ...missing, footer: input.footer }
      : missing;
    return {
      composition,
      context: composeRecallContext(composition),
      truncated: false,
    };
  }
  const bounded = boundRecallContextComposition({
    context: input.context,
    footer: input.footer,
    maxChars: input.maxChars,
    compactContext: input.compactContext,
  });
  if (fatal.length === 0) {
    return {
      composition: bounded,
      context: composeRecallContext(bounded),
      truncated:
        bounded.degradation?.reason === "budget-clipped" ||
        bounded.degradation?.reason === "budget-compacted",
    };
  }
  const composition = {
    ...bounded,
    degradation: {
      state: "degraded" as const,
      reason: "backend-unavailable" as const,
      detail: describeSearchDegradations(fatal),
      ...(bounded.degradation?.budget ? { budget: bounded.degradation.budget } : {}),
    },
  };
  return {
    composition,
    context: composeRecallContext(composition),
    truncated:
      bounded.degradation?.reason === "budget-clipped" ||
      bounded.degradation?.reason === "budget-compacted",
  };
}

export function notifyContextComposition(
  onContextComposition: RecallCompositionObserver | undefined,
  composition: RecallContextComposition,
  onError: (err: unknown) => void,
  renderedMemories?: RenderedRecallMemories,
): void {
  if (!onContextComposition) return;
  try {
    const result = onContextComposition(composition, renderedMemories);
    if (result && typeof result.then === "function") {
      void Promise.resolve(result).catch(onError);
    }
  } catch (err) {
    onError(err);
  }
}

/**
 * Outer-recall failure: abort stays silent (empty string). Timeout and
 * other errors become the missing-note so a failed query is never
 * indistinguishable from "no matches".
 */
export function recallFailureComposition(err: unknown): RecallContextComposition | null {
  if (isAbortError(err)) return null;
  const detail =
    err instanceof Error && err.message === "recall timeout"
      ? "timeout"
      : "recall_failed";
  return composeMissingMemoryContext({ detail });
}
