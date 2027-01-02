import type { EmbeddingIndexFile } from "./embedding-index-storage.js";

type Hit = { id: string; path: string; score: number };

function highestFirst(a: Hit, b: Hit): number {
  return b.score - a.score;
}

/** Match normalized prefixes on either platform, but return the stored path unchanged. */
export function matchesEmbeddingPath(path: string, include: string | undefined, exclude: readonly string[]): boolean {
  if (include === undefined && exclude.length === 0) return true;
  let normalized = path.replace(/\\/g, "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (include !== undefined && !normalized.startsWith(include)) return false;
  for (const prefix of exclude) if (normalized.startsWith(prefix)) return false;
  return true;
}

/** Stable batches keep the earliest k hits on ties. No later tie can displace a retained hit. */
export function rankEmbeddingCandidates(
  entries: EmbeddingIndexFile["entries"],
  ids: readonly string[],
  scoreVector: (vector: readonly number[]) => number,
  limit: number,
  include?: string,
  exclude: readonly string[] = [],
): Hit[] {
  const k = Math.trunc(Math.max(1, limit));
  if (!k) return [];
  const hits: Hit[] = [];
  let cutoff = -Infinity;
  for (const id of ids) {
    const entry = entries[id];
    if (!matchesEmbeddingPath(entry.path, include, exclude)) continue;
    const score = scoreVector(entry.vector);
    if (!Number.isFinite(score) || score <= cutoff) continue;
    hits.push({ id, path: entry.path, score });
    if (hits.length === 2 * k) {
      hits.sort(highestFirst);
      hits.length = k;
      cutoff = hits[k - 1].score;
    }
  }
  hits.sort(highestFirst);
  if (hits.length > k) hits.length = k;
  return hits;
}
