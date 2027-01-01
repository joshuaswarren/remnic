import { type AliasQuery, type PreparedAlias, prepareAlias } from "./entity-alias-score.js";
import type { EntityMentionIndex, EntityMentionIndexEntry } from "./entity-mention-index-state.js";

export interface PreparedEntityEntry {
  entry: EntityMentionIndexEntry;
  aliases: PreparedAlias[];
}

/**
 * Per-index normalized-alias table + token inverted index. Entity indexes are
 * immutable for a recall, yet every resolver loop re-ran `normalizeEntityText`
 * + `tokenize` on every alias for every query/recent-turn — O(entities ×
 * aliases × turns) of identical string work. Keyed on the index object itself,
 * so a rebuilt index re-prepares automatically and nothing can go stale.
 */
export interface PreparedEntityAliases {
  /** index.entities order preserved. */
  entries: PreparedEntityEntry[];
  /** normalized alias -> canonical ids carrying it (built lazily on first read). */
  readonly canonicalIdsByAlias: Map<string, Set<string>>;
  /** token -> ascending entry indices whose ASCII alias contains that token. */
  entryIndicesByToken: Map<string, number[]>;
  /** ascending entry indices with a non-ASCII or zero-token (1-char) alias. */
  alwaysCheckIndices: number[];
}

const preparedAliasesByIndex = new WeakMap<EntityMentionIndex, PreparedEntityAliases>();

function collectUniquePreparedAliases(name: string, extraAliases: readonly string[]): PreparedAlias[] {
  const seen = new Set<string>();
  const aliases: PreparedAlias[] = [];
  const trimmedName = name.trim();
  if (trimmedName.length > 0) {
    seen.add(trimmedName);
    aliases.push(prepareAlias(trimmedName));
  }
  for (let i = 0; i < extraAliases.length; i += 1) {
    const trimmed = extraAliases[i].trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    aliases.push(prepareAlias(trimmed));
  }
  return aliases;
}

export function buildPreparedEntityAliases(index: EntityMentionIndex): PreparedEntityAliases {
  const entries: PreparedEntityEntry[] = [];
  const entryIndicesByToken = new Map<string, number[]>();
  const alwaysCheckIndices: number[] = [];

  for (let entryIdx = 0; entryIdx < index.entities.length; entryIdx += 1) {
    const entry = index.entities[entryIdx];
    const aliases = collectUniquePreparedAliases(entry.name, entry.aliases);
    entries.push({ entry, aliases });
    let mustAlwaysCheck = false;
    for (let a = 0; a < aliases.length; a += 1) {
      const alias = aliases[a];
      if (!alias.normalized) continue;
      if (!alias.isAscii || alias.tokens.length === 0) {
        mustAlwaysCheck = true;
      } else {
        const tokens = alias.tokens;
        for (let t = 0; t < tokens.length; t += 1) {
          const token = tokens[t];
          let posting = entryIndicesByToken.get(token);
          if (!posting) {
            posting = [entryIdx];
            entryIndicesByToken.set(token, posting);
          } else if (posting[posting.length - 1] !== entryIdx) {
            posting.push(entryIdx);
          }
        }
      }
    }
    if (mustAlwaysCheck) {
      alwaysCheckIndices.push(entryIdx);
    }
  }

  let cachedCanonicalIds: Map<string, Set<string>> | undefined;
  return {
    entries,
    get canonicalIdsByAlias(): Map<string, Set<string>> {
      if (cachedCanonicalIds) return cachedCanonicalIds;
      const map = new Map<string, Set<string>>();
      for (let i = 0; i < entries.length; i += 1) {
        const { entry, aliases } = entries[i];
        for (let a = 0; a < aliases.length; a += 1) {
          const normalized = aliases[a].normalized;
          if (!normalized) continue;
          let canonicalIds = map.get(normalized);
          if (!canonicalIds) {
            canonicalIds = new Set<string>();
            map.set(normalized, canonicalIds);
          }
          canonicalIds.add(entry.canonicalId);
        }
      }
      cachedCanonicalIds = map;
      return map;
    },
    entryIndicesByToken,
    alwaysCheckIndices,
  };
}

export function preparedAliasesFor(index: EntityMentionIndex): PreparedEntityAliases {
  const cached = preparedAliasesByIndex.get(index);
  if (cached) return cached;
  const prepared = buildPreparedEntityAliases(index);
  preparedAliasesByIndex.set(index, prepared);
  return prepared;
}

/**
 * Narrow candidate entries for a normalized ASCII query to only those entries
 * that share at least one >=2-char token with the query (plus any non-ASCII or
 * single-character-alias entries), preserving exact ascending `index.entities`
 * order so tie-breaking is bit-identical to scanning `table.entries`.
 * Non-ASCII queries fall back to the full table to preserve CJK/Japanese/Korean
 * unspaced particle boundary matching.
 */
export function candidateEntriesForQuery(
  table: PreparedEntityAliases,
  query: AliasQuery
): readonly PreparedEntityEntry[] {
  if (!query.normalized) return [];
  if (!query.isAscii) return table.entries;
  const matched = new Set<number>();
  for (let i = 0; i < table.alwaysCheckIndices.length; i += 1) {
    matched.add(table.alwaysCheckIndices[i]);
  }
  for (const token of query.tokens) {
    const posting = table.entryIndicesByToken.get(token);
    if (!posting) continue;
    for (let i = 0; i < posting.length; i += 1) {
      matched.add(posting[i]);
    }
  }
  if (matched.size === 0) return [];
  if (matched.size === table.entries.length) return table.entries;
  const sorted = [...matched].sort((a, b) => a - b);
  return sorted.map((idx) => table.entries[idx]);
}
