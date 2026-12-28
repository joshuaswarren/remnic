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

export type RecallQmdSearchOptionsHost = SearchBackend & {
  resolveSupportedSearchOptions?: (
    options?: SearchQueryOptions,
  ) => SearchQueryOptions | undefined;
};

export function resolveRecallQmdSupportedSearchOptions(
  qmd: RecallQmdSearchOptionsHost,
  searchOptions?: SearchQueryOptions,
): SearchQueryOptions | undefined {
  const resolve = qmd.resolveSupportedSearchOptions;
  if (resolve === undefined) return searchOptions;
  return resolve.call(qmd, searchOptions);
}
