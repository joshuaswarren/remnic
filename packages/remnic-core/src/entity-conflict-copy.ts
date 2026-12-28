/**
 * What replication appends to the id of a file it could not merge: Syncthing's
 * `.sync-conflict-<date>-<time>-<device>`, or `.from-<host>`.
 */
const CONFLICT_COPY_SUFFIX = /\.(?:sync-conflict-\d{8}-\d{6}|from-[^.])/gu;

/**
 * The id that replication conflict copy `id` was made from, or null when `id`
 * is not a conflict copy.
 *
 * A custom entity type may itself contain `.from-`. `targetId` is the id the
 * migration would otherwise give the entity, and it starts with the same type,
 * so a match that both ids share belongs to the type and is not a suffix.
 */
function conflictCopyOriginalId(id: string, targetId: string): string | null {
  for (const match of id.matchAll(CONFLICT_COPY_SUFFIX)) {
    const throughMatch = id.slice(0, match.index + match[0].length);
    if (match.index > 0 && !targetId.startsWith(throughMatch)) return id.slice(0, match.index);
  }
  return null;
}

/**
 * The entity that conflict copy `id` was made from, under the id its file has
 * now. Null when `id` is not a conflict copy, or when no file is left.
 *
 * The journal is followed only while the file is missing. A rename that is
 * recorded but not made yet, and a park whose legacy file still exists, both
 * leave the original where it is.
 */
export async function findConflictCopyOriginal(
  id: string,
  targetId: string,
  journal: {
    readonly mappings: Readonly<Record<string, string>>;
    readonly blocked?: Readonly<Record<string, string>>;
  },
  entityExists: (id: string) => Promise<boolean>,
): Promise<string | null> {
  const seen = new Set<string>();
  let candidate = conflictCopyOriginalId(id, targetId);
  while (candidate !== null && !seen.has(candidate)) {
    if (await entityExists(candidate)) return candidate;
    seen.add(candidate);
    const moves = [journal.mappings, journal.blocked ?? {}].find((ids) => Object.hasOwn(ids, candidate!));
    candidate = moves?.[candidate] ?? null;
  }
  return null;
}
