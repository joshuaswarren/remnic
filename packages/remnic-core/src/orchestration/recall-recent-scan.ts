import { memoryMapKey } from "../recall-memory-map.js";
import type { MemoryFile, QmdSearchResult } from "../types.js";

export interface RecentScanCandidates {
  /** Newest first. The score falls from 1 with rank, so ranking boosts work as they do on search results. */
  results: QmdSearchResult[];
  /** The memories behind `results`, under the keys ranking looks up, so that it does not read them again. */
  memoryByPath: Map<string, MemoryFile>;
}

/** Turn memories that are already loaded into ranking candidates, for a recall that has no search index. */
export function recentScanCandidates(
  memories: readonly MemoryFile[],
  namespaceOf: (filePath: string) => string,
): RecentScanCandidates {
  // Parse each date once. Parsing in the comparator blocked the event loop for seconds on 150k memories.
  const newestFirst = memories
    .map((memory) => ({ memory, updated: Date.parse(memory.frontmatter.updated) }))
    .sort((a, b) => b.updated - a.updated);
  const memoryByPath = new Map<string, MemoryFile>();
  const results = newestFirst.map(({ memory }, index): QmdSearchResult => {
    const result = {
      docid: memory.frontmatter.id,
      path: memory.path,
      namespace: namespaceOf(memory.path),
      snippet: memory.content,
      score: 1 - index / newestFirst.length,
      origin: memory.frontmatter.origin,
    };
    if (memory.path) memoryByPath.set(memoryMapKey(result), memory);
    return result;
  });
  return { results, memoryByPath };
}
