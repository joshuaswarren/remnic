import type { IncludedMemory } from "./included-memories.js";
import {
  RECALL_CONTEXT_SEPARATOR,
  type RecallContextComposition,
} from "./recall-context-composition.js";

export interface RenderedRecallMemory {
  reference: IncludedMemory | undefined;
  start: number;
  end: number;
}

export interface RenderedRecallMemories {
  sections: readonly string[];
  sectionIndex: number;
  rows: readonly RenderedRecallMemory[];
}

export type RecallCompositionObserver = (
  composition: RecallContextComposition,
  renderedMemories?: RenderedRecallMemories,
) => void | PromiseLike<void>;

export function recallMemoryKey({ id, path, namespace }: IncludedMemory): string {
  return JSON.stringify([namespace, path, id]);
}

/**
 * Filter the rows actually admitted by the section budget. The offsets come
 * from the renderer, so lines that resemble citations inside a memory body
 * cannot change which memory owns a row.
 */
export function filterRenderedRecallMemories(
  composition: RecallContextComposition,
  rendered: RenderedRecallMemories,
  admitted: ReadonlySet<string>,
  onlyMemories: boolean,
): RecallContextComposition {
  const { sections, sectionIndex, rows } = rendered;
  const section = sections[sectionIndex];
  const keep = ({ reference }: RenderedRecallMemory) =>
    reference !== undefined && admitted.has(recallMemoryKey(reference));

  if (onlyMemories) {
    const context = rows
      .filter(keep)
      .map(({ start, end }) => section.slice(start, end))
      .join("\n\n");
    return { ...composition, context };
  }
  if (rows.every(keep)) return composition;

  const original = sections.join(RECALL_CONTEXT_SEPARATOR).trimEnd();
  // Standing memory can prefix the budgeted sections. Compute the offset
  // from that exact suffix rather than looking for a heading or citation.
  // composition.context is trim()-normalized, so the suffix it carries is
  // the join's own trimmed end — a truncated last section appends
  // "...(trimmed)\n" and would otherwise fall out here unchanged.
  if (!composition.context.endsWith(original)) return composition;
  const parts: string[] = [];
  let cursor = 0;
  for (const row of rows) {
    const gap = section.slice(cursor, row.start).trim();
    if (gap) parts.push(gap);
    if (keep(row)) parts.push(section.slice(row.start, row.end));
    cursor = row.end;
  }
  const tail = section.slice(cursor).trim();
  if (tail) parts.push(tail);
  const retainedSections = [...sections];
  retainedSections.splice(sectionIndex, 1, parts.join("\n\n"));
  const prefix = composition.context.slice(0, composition.context.length - original.length);
  return { ...composition, context: prefix + retainedSections.filter(Boolean).join(RECALL_CONTEXT_SEPARATOR) };
}
