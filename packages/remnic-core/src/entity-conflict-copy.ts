/**
 * What replication appends to the id of a file it could not merge: Syncthing's
 * `.sync-conflict-<date>-<time>-<device>`, or `.from-<host>`. A dot alone is
 * not enough, because a custom entity type may contain one.
 */
const CONFLICT_COPY_SUFFIX = /\.(?:sync-conflict-\d{8}-\d{6}|from-[^.])/u;

/**
 * The id of the entity that replication conflict copy `id` was made from, or
 * null when `id` is not a conflict copy. `mappings` is the migration's
 * legacy-to-canonical table: an original that was itself renamed is returned
 * under the id it has now.
 */
export function conflictCopyOriginalId(
  id: string,
  mappings: Readonly<Record<string, string>>,
): string | null {
  const suffixStart = id.search(CONFLICT_COPY_SUFFIX);
  if (suffixStart <= 0) return null;
  let originalId = id.slice(0, suffixStart);
  const seen = new Set<string>();
  while (Object.hasOwn(mappings, originalId) && !seen.has(originalId)) {
    seen.add(originalId);
    originalId = mappings[originalId]!;
  }
  return originalId;
}
