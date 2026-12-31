/**
 * Provider-neutral web search contract. Add a provider by implementing
 * {@link WebSearchBackend} and registering it in `./index.ts`.
 */
export interface WebSearchResult {
  url: string;
  title: string;
  snippet: string;
  publishedDate?: string;
  author?: string;
}

export interface WebSearchOptions {
  limit?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WebSearchBackend {
  readonly id: string;
  search(query: string, options?: WebSearchOptions): Promise<WebSearchResult[]>;
}
