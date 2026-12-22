import type { EntityMentionIndexEntry } from "./entity-mention-index-state.js";
import { confidenceTier } from "./types.js";

export const ENTITY_ABSTENTION =
  "The stored memories about this entity are not reliable enough to state as fact. Say the answer is unknown.";

export interface ReliableClaims {
  entry: EntityMentionIndexEntry;
  abstained: boolean;
}

/**
 * Remove memory evidence in the `speculative` tier. When that was the entity's
 * only memory evidence, remove the claims in its entity file too: they come from
 * the same extractions but carry no confidence of their own.
 */
export function withReliableClaims(entry: EntityMentionIndexEntry): ReliableClaims {
  const kept = [...entry.memorySnippets.keys()].filter((index) => {
    const confidence = entry.memorySnippetConfidences?.[index];
    return confidence === undefined || confidenceTier(confidence) !== "speculative";
  });
  if (kept.length === entry.memorySnippets.length) return { entry, abstained: false };
  const reliable: EntityMentionIndexEntry = {
    ...entry,
    memorySnippets: kept.map((index) => entry.memorySnippets[index]!),
    memorySnippetOrigins: kept.map((index) => entry.memorySnippetOrigins?.[index]),
    memorySnippetConfidences: undefined,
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
    factCount: 0,
  };
  return { entry: silenced, abstained: true };
}
