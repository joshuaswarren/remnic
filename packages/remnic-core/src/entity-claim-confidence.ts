import type { EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import { confidenceTier } from "./types.js";

export const ENTITY_ABSTENTION =
  "The stored memories about this entity are not reliable enough to state as fact. Say the answer is unknown.";

/**
 * Remove memory evidence in the `speculative` tier. When that was the entity's
 * only memory evidence, remove the claims in its entity file too: they come from
 * the same extractions but carry no confidence of their own.
 */
export function withReliableClaims(entry: EntityMentionIndexEntry): {
  entry: EntityMentionIndexEntry;
  abstained: boolean;
} {
  const isReliable = (_: unknown, index: number): boolean => {
    const confidence = entry.memorySnippetConfidences?.[index];
    return confidence === undefined || confidenceTier(confidence) !== "speculative";
  };
  const memorySnippets = entry.memorySnippets.filter(isReliable);
  if (memorySnippets.length === entry.memorySnippets.length) return { entry, abstained: false };
  const reliable = {
    ...entry,
    memorySnippets,
    memorySnippetOrigins: entry.memorySnippetOrigins?.filter(isReliable),
    memorySnippetConfidences: entry.memorySnippetConfidences?.filter(isReliable),
  };
  if (memorySnippets.length > 0) return { entry: reliable, abstained: false };
  return {
    entry: {
      ...reliable,
      summary: undefined,
      facts: [],
      timelineFacts: [],
      structuredSections: [],
      timeline: [],
      relationships: [],
      activity: [],
      factCount: 0,
    },
    abstained: true,
  };
}
