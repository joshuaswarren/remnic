import type { EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import { isUnreliable } from "./memory-worth.js";

/** Conditional, because another section may still hold a usable answer. */
export const UNKNOWN_UNLESS_ANSWERED = "Unless other context here answers the question, say the answer is unknown.";
export const ENTITY_ABSTENTION =
  `The stored memories about this entity are not reliable enough to state as fact. ${UNKNOWN_UNLESS_ANSWERED}`;

export interface ReliableClaims {
  entry: EntityMentionIndexEntry;
  abstained: boolean;
}

/**
 * Remove memory evidence in the `speculative` tier. When that was the entity's
 * only memory evidence, remove its other claims too, so the entity never shows an
 * answer beside the abstention. Entity-file claims come from the same extractions
 * but carry no confidence. Native documents keep their own recall section.
 */
export function withReliableClaims(entry: EntityMentionIndexEntry): ReliableClaims {
  // A corpus filter that removed every linked memory leaves zero snippets —
  // the same abstention state as evidence that was all unreliable. Entities
  // that genuinely have no linked memories (flag unset) keep their claims.
  const evidenceFilteredAway = entry.memorySnippets.length === 0 && entry.linkedMemoryFilteredOut === true;
  const confidences = entry.memorySnippetConfidences;
  const kept = [...entry.memorySnippets.keys()].filter((index) => !isUnreliable(confidences?.[index]));
  if (kept.length === entry.memorySnippets.length && !evidenceFilteredAway) return { entry, abstained: false };
  const reliable: EntityMentionIndexEntry = {
    ...entry,
    memorySnippets: kept.map((index) => entry.memorySnippets[index]!),
    memorySnippetOrigins: kept.map((index) => entry.memorySnippetOrigins?.[index]),
    memorySnippetConfidences: confidences && kept.map((index) => confidences[index]!),
  };
  if (kept.length > 0) return { entry: reliable, abstained: false };
  const silenced: EntityMentionIndexEntry = {
    ...reliable,
    summary: undefined,
    facts: [],
    timelineFacts: [],
    structuredSections: [],
    timeline: [],
    relationships: [],
    activity: [],
    nativeChunks: [],
    factCount: 0,
  };
  return { entry: silenced, abstained: true };
}
