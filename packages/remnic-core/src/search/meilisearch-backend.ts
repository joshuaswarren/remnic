import { log } from "../logger.js";
import {
  reportSearchDegradation,
  resolveEnsureCollectionArgs,
  type SearchBackend,
  type SearchExecutionOptions,
  type SearchQueryOptions,
  type SearchResult,
} from "./port.js";
import { scanMemoryDir } from "./document-scanner.js";
import { isSearchAborted, throwIfSearchAborted } from "./abort.js";

export interface MeilisearchBackendOptions {
  host: string;
  apiKey?: string;
  collection: string;
  timeoutMs?: number;
  autoIndex?: boolean;
  memoryDir?: string;
}

/**
 * Meilisearch search backend — server-based SDK client.
 *
 * Requires a running Meilisearch instance. Uses the official `meilisearch` SDK.
 * When `autoIndex` is true, update() pushes docs from the local memory directory.
 */
export class MeilisearchBackend implements SearchBackend {
  private readonly host: string;
  private readonly apiKey?: string;
  private readonly collection: string;
  private readonly timeoutMs: number;
  private readonly autoIndex: boolean;
  private readonly memoryDir?: string;
  private available = false;
  private client: any = null;
  private meiliModule: any = null;

  constructor(opts: MeilisearchBackendOptions) {
    this.host = opts.host;
    this.apiKey = opts.apiKey;
    this.collection = opts.collection;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.autoIndex = opts.autoIndex ?? false;
    this.memoryDir = opts.memoryDir;
  }

  async probe(): Promise<boolean> {
    try {
      const client = await this.ensureClient();
      await client.health();
      this.available = true;
      return true;
    } catch (err) {
      log.debug(`MeilisearchBackend probe failed: ${err}`);
      this.available = false;
      return false;
    }
  }

  isAvailable(): boolean {
    return this.available;
  }

  markUnavailable(): void {
    this.available = false;
  }

  debugStatus(): string {
    return `backend=meilisearch available=${this.available} host=${this.host}`;
  }

  async search(
    query: string,
    collection?: string,
    maxResults?: number,
    _options?: SearchQueryOptions,
    execution?: SearchExecutionOptions,
  ): Promise<SearchResult[]> {
    if (isSearchAborted(execution)) return [];
    // Try hybrid first; fall back to plain FTS only if hybrid throws (e.g. no embedder configured)
    try {
      return await this.doSearch(query, maxResults ?? 10, { hybrid: { semanticRatio: 0.5, embedder: "default" } }, collection, true, execution);
    } catch {
      if (isSearchAborted(execution)) return [];
      return this.bm25Search(query, collection, maxResults, execution);
    }
  }

  async searchGlobal(query: string, maxResults?: number, execution?: SearchExecutionOptions): Promise<SearchResult[]> {
    const limit = maxResults ?? 10;
    if (!this.available) return [];

    try {
      throwIfSearchAborted(execution, "MeilisearchBackend global search aborted");
      const client = await this.ensureClient();
      const indexes = await client.getIndexes();
      throwIfSearchAborted(execution, "MeilisearchBackend global search aborted");
      const queries = (indexes.results ?? []).map((idx: any) => ({
        indexUid: idx.uid,
        q: query,
        limit,
        showRankingScore: true,
      }));
      if (queries.length === 0) return [];

      const multiResult = await client.multiSearch({ queries });
      throwIfSearchAborted(execution, "MeilisearchBackend global search aborted");
      const allResults: SearchResult[] = [];
      for (const result of multiResult.results ?? []) {
        allResults.push(...this.mapHits(result.hits ?? []));
      }
      allResults.sort((a, b) => b.score - a.score);
      return allResults.slice(0, limit);
    } catch (err) {
      log.debug(`MeilisearchBackend searchGlobal failed: ${err}`);
      return [];
    }
  }

  async bm25Search(query: string, collection?: string, maxResults?: number, execution?: SearchExecutionOptions): Promise<SearchResult[]> {
    return this.doSearch(query, maxResults ?? 10, undefined, collection, false, execution);
  }

  async vectorSearch(query: string, collection?: string, maxResults?: number, execution?: SearchExecutionOptions): Promise<SearchResult[]> {
    return this.doSearch(query, maxResults ?? 10, { hybrid: { semanticRatio: 1.0, embedder: "default" } }, collection, false, execution);
  }

  async hybridSearch(query: string, collection?: string, maxResults?: number, execution?: SearchExecutionOptions): Promise<SearchResult[]> {
    return this.doSearch(query, maxResults ?? 10, { hybrid: { semanticRatio: 0.5, embedder: "default" } }, collection, false, execution);
  }

  async update(execution?: SearchExecutionOptions): Promise<void> {
    await this.updateCollection(this.collection, execution);
  }

  async updateCollection(collection: string, execution?: SearchExecutionOptions): Promise<void> {
    if (!this.memoryDir) return;
    await this.updateCollectionFromDir(collection, this.memoryDir, execution);
  }

  async updateCollectionFromDir(collection: string, memoryDir: string, execution?: SearchExecutionOptions): Promise<void> {
    await this.refreshCollection(collection, memoryDir, execution);
  }

  async updateCompleted(execution?: SearchExecutionOptions): Promise<boolean> {
    // autoIndex is off by default: the Meilisearch server is managed outside Remnic and
    // nothing is pushed by configuration, so there is no re-index that could be left incomplete.
    if (!this.autoIndex) return true;
    if (!this.memoryDir) return false;
    return this.refreshCollection(this.collection, this.memoryDir, execution);
  }

  /** Brings the collection up to date; true only when it ran to completion (false: aborted, unavailable, skipped or failed). */
  private async refreshCollection(collection: string, memoryDir: string, execution?: SearchExecutionOptions): Promise<boolean> {
    if (!this.autoIndex) return false;
    if (!this.available) return false;
    if (isSearchAborted(execution)) return false;

    try {
      const ensured = await this.ensureCollection(memoryDir, collection, execution);
      if (ensured === "skipped" || ensured === "missing") return false;
      const client = await this.ensureClient();
      if (isSearchAborted(execution)) return false;
      const docs = await scanMemoryDir(memoryDir);
      if (isSearchAborted(execution)) return false;
      const index = client.index(collection);

      const meilDocs = docs.map((d) => ({
        id: d.docid,
        path: d.path,
        content: d.content,
        snippet: d.snippet,
      }));

      // Upsert current docs and wait for the task to complete
      if (isSearchAborted(execution)) return false;
      const addTask = await index.addDocuments(meilDocs, { primaryKey: "id" });
      // waitForTask resolves with a failed or canceled task and rejects only on timeout.
      const added = await client.waitForTask(addTask.taskUid, { timeOutMs: this.timeoutMs });
      if (added.status !== "succeeded") {
        log.debug(`MeilisearchBackend add task finished with status ${added.status}`);
        return false;
      }
      if (isSearchAborted(execution)) return false;

      // Remove docs that no longer exist on disk (paginated to handle large indexes)
      const currentIds = new Set(docs.map((d) => d.docid));
      try {
        const PAGE_SIZE = 1000;
        let offset = 0;
        let staleIds: string[] = [];
        let hasMore = true;
        while (hasMore) {
          if (isSearchAborted(execution)) return false;
          const page = await index.getDocuments({ limit: PAGE_SIZE, offset, fields: ["id"] });
          const results = page.results ?? [];
          for (const doc of results) {
            const id = doc.id as string;
            if (!currentIds.has(id)) staleIds.push(id);
          }
          offset += results.length;
          hasMore = results.length === PAGE_SIZE;
        }
        if (staleIds.length > 0) {
          if (isSearchAborted(execution)) return false;
          const delTask = await index.deleteDocuments(staleIds);
          // The deletion is part of completion: a stale document left searchable is not an
          // up-to-date index, and waitForTask resolves failed/canceled tasks without throwing.
          const deleted = await client.waitForTask(delTask.taskUid, { timeOutMs: this.timeoutMs });
          if (deleted.status !== "succeeded") {
            log.debug(`MeilisearchBackend stale-document deletion finished with status ${deleted.status}`);
            return false;
          }
        }
      } catch (err) {
        log.debug(`MeilisearchBackend stale-document deletion failed: ${err}`);
        return false;
      }
      return true;
    } catch (err) {
      log.debug(`MeilisearchBackend update failed: ${err}`);
      return false;
    }
  }

  async embed(): Promise<void> {
    // Meilisearch handles its own embedding when configured with an embedder
  }

  async embedCollection(collection: string): Promise<void> {
    // Meilisearch handles its own embedding when configured with an embedder
    // The collection parameter is accepted for interface compliance but Meilisearch
    // manages embeddings server-side per index (collection).
  }

  async ensureCollection(
    _memoryDir: string,
    collectionOrExecution?: string | SearchExecutionOptions,
    execution?: SearchExecutionOptions,
  ): Promise<"present" | "missing" | "unknown" | "skipped"> {
    const { collection, execution: effectiveExecution } = resolveEnsureCollectionArgs(
      collectionOrExecution,
      execution,
    );
    if (!this.available) return "skipped";
    if (isSearchAborted(effectiveExecution)) return "skipped";
    const targetCollection = collection ?? this.collection;
    try {
      const client = await this.ensureClient();
      if (isSearchAborted(effectiveExecution)) return "skipped";
      try {
        await client.getIndex(targetCollection);
        return "present";
      } catch (err) {
        if (!isMeilisearchIndexNotFoundError(err)) {
          log.debug(
            `MeilisearchBackend collection check unavailable for "${targetCollection}" (will not skip update): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return "unknown";
        }
        // Index doesn't exist — create it
        if (isSearchAborted(effectiveExecution)) return "skipped";
        const createTask = await client.createIndex(targetCollection, { primaryKey: "id" });
        if (isSearchAborted(effectiveExecution)) return "skipped";
        if (createTask?.taskUid !== undefined && createTask?.taskUid !== null) {
          await client.waitForTask(createTask.taskUid, { timeOutMs: this.timeoutMs });
        }
        return "present";
      }
    } catch (err) {
      log.debug(
        `MeilisearchBackend collection check failed for "${targetCollection}" (will not disable updates): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return "unknown";
    }
  }

  private async ensureClient(): Promise<any> {
    if (this.client) return this.client;
    if (!this.meiliModule) {
      this.meiliModule = await import("meilisearch");
    }
    const MeiliSearch = this.meiliModule.MeiliSearch ?? this.meiliModule.default?.MeiliSearch;
    this.client = new MeiliSearch({
      host: this.host,
      apiKey: this.apiKey,
      timeout: this.timeoutMs,
    });
    return this.client;
  }

  private async doSearch(
    query: string,
    limit: number,
    extra?: Record<string, unknown>,
    collection?: string,
    rethrow = false,
    execution?: SearchExecutionOptions,
  ): Promise<SearchResult[]> {
    if (!this.available) return [];
    if (isSearchAborted(execution)) return [];
    try {
      const client = await this.ensureClient();
      throwIfSearchAborted(execution, "MeilisearchBackend search aborted");
      const index = client.index(collection ?? this.collection);
      const result = await index.search(query, { limit, showRankingScore: true, ...extra });
      throwIfSearchAborted(execution, "MeilisearchBackend search aborted");
      return this.mapHits(result.hits ?? []);
    } catch (err) {
      log.debug(`MeilisearchBackend search failed: ${err}`);
      if (rethrow) throw err;
      if (!isSearchAborted(execution)) {
        reportSearchDegradation(execution, {
          backend: "meilisearch",
          code: "backend_error",
          detail: err instanceof Error ? err.name : typeof err,
        });
      }
      return [];
    }
  }

  private mapHits(hits: any[]): SearchResult[] {
    return hits.map((hit) => ({
      docid: hit.id ?? "",
      path: hit.path ?? "",
      snippet: hit._formatted?.content ?? hit.snippet ?? hit.content?.slice(0, 200) ?? "",
      score: hit._rankingScore ?? 0.5,
    }));
  }
}

function isMeilisearchIndexNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const record = err as Record<string, unknown>;
  const code = typeof record.code === "string" ? record.code.toLowerCase() : "";
  const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : undefined;
  const message = err instanceof Error
    ? err.message.toLowerCase()
    : typeof record.message === "string"
      ? record.message.toLowerCase()
      : "";

  return (
    code === "index_not_found"
    || type === "index_not_found"
    || status === 404
    || message.includes("index_not_found")
    || /index .*not found/.test(message)
    || /index .*does not exist/.test(message)
  );
}
