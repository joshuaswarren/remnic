/**
 * Per-daemon-call abort ceiling during recall QMD enrichment (#3836 / check 232).
 */
import { withTimeoutSignal } from "../search/abort.js";
import type { SearchBackend, SearchQueryOptions } from "../search/port.js";

export function recallQmdFetchExecutionSignal(
  config: { recallQmdFetchDeadlineMs?: number },
  parent?: AbortSignal,
): AbortSignal | undefined {
  const cap = config.recallQmdFetchDeadlineMs ?? 2_000;
  if (cap <= 0) return parent;
  const bounded = Math.max(500, Math.min(10_000, Math.floor(cap)));
  if (parent === undefined) return AbortSignal.timeout(bounded);
  return withTimeoutSignal(parent, bounded);
}

export function resolveRecallQmdSupportedSearchOptions(
  qmd: SearchBackend,
  searchOptions?: SearchQueryOptions,
): SearchQueryOptions | undefined {
  const resolver = (
    qmd as {
      resolveSupportedSearchOptions?: (
        options?: SearchQueryOptions,
      ) => SearchQueryOptions | undefined;
    }
  ).resolveSupportedSearchOptions;
  if (typeof resolver === "function") return resolver.call(qmd, searchOptions);
  return searchOptions;
}
