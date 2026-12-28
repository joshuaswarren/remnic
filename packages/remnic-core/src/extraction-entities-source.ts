/**
 * The entity carry-forward handed to `ExtractionEngine.extract`: either a
 * ready list or a thunk that lists it on demand. Only the gateway/direct
 * prompt paths read it, so local-first callers pass a thunk and never pay
 * the entity-store listing on the hot path. Extracted to a sibling module
 * per the size-ratchet rule (issue #1995).
 */
export type ExistingEntitiesSource = string[] | (() => Promise<string[]>);

/** Thunk resolving at most once; array sources resolve to themselves. */
export function memoizeExistingEntities(
  source: ExistingEntitiesSource | undefined,
): () => Promise<string[]> {
  if (Array.isArray(source)) {
    return () => Promise.resolve(source);
  }
  let resolved: Promise<string[]> | undefined;
  return () => (resolved ??= source?.() ?? Promise.resolve([]));
}
