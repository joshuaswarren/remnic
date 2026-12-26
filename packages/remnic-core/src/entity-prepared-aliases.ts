import { prepareAlias, type PreparedAlias } from "./entity-alias-score.js";
import type { EntityMentionIndex, EntityMentionIndexEntry } from "./entity-mention-index-state.js";

/**
 * Per-index normalized-alias table. Entity indexes are immutable for a
 * recall, yet every resolver loop re-ran `normalizeEntityText` + `tokenize`
 * on every alias for every query/recent-turn — O(entities × aliases ×
 * turns) of identical string work. Keyed on the index object itself, so a
 * rebuilt index re-prepares automatically and nothing can go stale.
 */
export interface PreparedEntityAliases {
  /** index.entities order preserved. */
  entries: Array<{ entry: EntityMentionIndexEntry; aliases: PreparedAlias[] }>;
  /** normalized alias -> canonical ids carrying it (the resolver's map). */
  canonicalIdsByAlias: Map<string, Set<string>>;
}

const preparedAliasesByIndex = new WeakMap<EntityMentionIndex, PreparedEntityAliases>();

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

export function preparedAliasesFor(index: EntityMentionIndex): PreparedEntityAliases {
  const cached = preparedAliasesByIndex.get(index);
  if (cached) return cached;
  const prepared: PreparedEntityAliases = { entries: [], canonicalIdsByAlias: new Map() };
  for (const entry of index.entities) {
    const aliases = uniqueStrings([entry.name, ...entry.aliases]).map(prepareAlias);
    prepared.entries.push({ entry, aliases });
    for (const { normalized } of aliases) {
      if (!normalized) continue;
      const canonicalIds = prepared.canonicalIdsByAlias.get(normalized) ?? new Set<string>();
      canonicalIds.add(entry.canonicalId);
      prepared.canonicalIdsByAlias.set(normalized, canonicalIds);
    }
  }
  preparedAliasesByIndex.set(index, prepared);
  return prepared;
}
