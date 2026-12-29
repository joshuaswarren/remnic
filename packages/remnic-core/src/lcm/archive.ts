import type Database from "better-sqlite3";
import {
  FTS_BM25_TWO_PASS_SEED_HITS,
  FTS_NON_WORD,
  buildSecondPassFtsQuery,
  extractRareNonQueryTermsFromHitBodies,
  mergeTwoPassRankedResults,
} from "./fts-bm25-two-pass.js";
import { log } from "../logger.js";
import {
  type LcmMessagePartInput,
  type MessagePartSourceFormat,
  parseMessageParts,
} from "../message-parts/index.js";
import { estimateTokenCount } from "../token-estimate.js";

export interface LcmMessage {
  id: number;
  session_id: string;
  turn_index: number;
  role: string;
  content: string;
  token_count: number;
  created_at: string;
  metadata: string | null;
}

export interface LcmSearchResult {
  turn_index: number;
  role: string;
  snippet: string;
  session_id: string;
  score: number;
}

export interface LcmSearchWithContentResult {
  id: number;
  turn_index: number;
  role: string;
  content: string;
  session_id: string;
  score: number;
}

export interface LcmStructuredRecallMatch {
  part_id: number;
  message_id: number;
  turn_index: number;
  role: string;
  content: string;
  session_id: string;
  kind: string;
  tool_name: string | null;
  file_path: string | null;
  payload: string;
  score: number;
}

/** Shared script-aware token estimate used by LCM accounting. */
export const estimateTokens = estimateTokenCount;

const PUBLIC_LCM_SEARCH_LIMIT = 100;

// ORDER BY the FTS5 rank column sorts every archive-wide match before the
// session filter. Score only in-session hits instead, using the same global
// BM25 statistics and rowid order for ties. Keep one MATCH cursor so SQLite
// doesn't restart the FTS query for each message in the session.
const SESSION_FTS_TOP_HITS = `
  FROM lcm_messages_fts f
  CROSS JOIN lcm_messages m ON m.id = f.rowid
  WHERE lcm_messages_fts MATCH ?
    AND m.session_id = ?
  ORDER BY rank, f.rowid
  LIMIT ?
`;

/**
 * The restart-resume walk visits every archived chat, one id at a time. It runs on the main thread at LCM init,
 * so each step has to be short: one seek finds the following id, one seek finds where its depth-0 summaries end,
 * and one bounded range read counts the turns past that end. All three use covering indexes. A single statement
 * over all chats read the whole message index instead: 187 s on a 25 GB archive with 10M messages, during which
 * the server answered nothing. Result sets are pinned against the original statement in lcm-scan-cost.test.ts.
 */
export const FIRST_SESSION_SQL = "SELECT MIN(session_id) AS session_id FROM lcm_messages";
export const FOLLOWING_SESSION_SQL = "SELECT MIN(session_id) AS session_id FROM lcm_messages WHERE session_id > ?";
/** Bound in order: session id, session id, limit. Counts at most `limit` turns. */
export const UNSUMMARIZED_TAIL_SQL = `
  SELECT COUNT(*) AS n FROM (
    SELECT 1 FROM lcm_messages
    WHERE session_id = ?
      AND turn_index > COALESCE((SELECT MAX(msg_end) FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0), -1)
    LIMIT ?
  )
`;

/**
 * Archive insert statements are prepared once per LcmArchive and reused for
 * every append. Before this change each appendMessage compiled the message
 * and FTS inserts again, so a 10k-message ingest ran 20k SQL compiles inside
 * its transaction. Prepare counts are pinned in lcm-append-prepared.test.ts.
 */
export const INSERT_MESSAGE_SQL = `
  INSERT INTO lcm_messages (session_id, turn_index, role, content, token_count, created_at, metadata)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;
export const INSERT_MESSAGE_FTS_SQL = "INSERT INTO lcm_messages_fts (rowid, content) VALUES (?, ?)";
export const INSERT_MESSAGE_PART_SQL = `
  INSERT INTO lcm_message_parts (message_id, ordinal, kind, payload, tool_name, file_path, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;

function normalizeSearchLimit(limit: number, fallback = 10, max = PUBLIC_LCM_SEARCH_LIMIT): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return fallback;
  const normalized = Math.floor(limit);
  if (normalized <= 0) return 0;
  return Math.min(max, normalized);
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

const STRUCTURED_SEARCH_CACHE_LIMIT = 32;

export class LcmArchive {
  private stmtInsertMessage?: Database.Statement<unknown[]>;
  private stmtInsertMessageFts?: Database.Statement<unknown[]>;
  private stmtInsertMessagePart?: Database.Statement<unknown[]>;
  private readonly stmtCache = new Map<string, Database.Statement<unknown[]>>();
  private readonly structuredSearchCache = new Map<string, Database.Statement<unknown[]>>();

  constructor(private readonly db: Database.Database) {}

  /**
   * Compile a statement once per archive, keyed by its SQL text, the same way
   * the insert path reuses its three statements. Every read below used to
   * prepare on every call: a search compiled its snippet/content statement
   * again per pass plus the seed-body lookup, and the session bookkeeping
   * queries re-compiled on every engine turn.
   */
  private prepared(sql: string): Database.Statement<unknown[]> {
    let stmt = this.stmtCache.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  /** Dynamic SQL shapes have their own LRU so churn cannot evict fixed queries. */
  private preparedStructuredSearch(sql: string): Database.Statement<unknown[]> {
    const cache = this.structuredSearchCache;
    const cached = cache.get(sql);
    if (cached !== undefined) {
      cache.delete(sql);
      cache.set(sql, cached);
      return cached;
    }

    const stmt = this.db.prepare(sql);
    if (cache.size >= STRUCTURED_SEARCH_CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(sql, stmt);
    return stmt;
  }

  /** Append a message to the archive. Returns the row id. */
  appendMessage(
    sessionId: string,
    turnIndex: number,
    role: string,
    content: string,
    metadata?: Record<string, unknown>,
    parts?: LcmMessagePartInput[],
  ): number {
    return this.db.transaction(() =>
      this.insertMessage(sessionId, turnIndex, role, content, metadata, parts),
    )();
  }

  // Both public append methods own the transaction. A savepoint per row would flush FTS5's pending terms.
  private insertMessage(
    sessionId: string,
    turnIndex: number,
    role: string,
    content: string,
    metadata?: Parameters<LcmArchive["appendMessage"]>[4],
    parts?: LcmMessagePartInput[],
  ): number {
    const tokenCount = estimateTokens(content);
    const now = new Date().toISOString();
    const metaJson = metadata ? JSON.stringify(metadata) : null;
    const stmt = (this.stmtInsertMessage ??= this.db.prepare(INSERT_MESSAGE_SQL));
    const result = stmt.run(sessionId, turnIndex, role, content, tokenCount, now, metaJson);
    const rowId = Number(result.lastInsertRowid);

    (this.stmtInsertMessageFts ??= this.db.prepare(INSERT_MESSAGE_FTS_SQL)).run(rowId, content);
    if (parts && parts.length > 0) {
      this.insertMessageParts(rowId, parts, now);
    }
    return rowId;
  }

  /** Append multiple messages in a single transaction. */
  appendMessages(
    sessionId: string,
    messages: Array<{
      turnIndex: number;
      role: string;
      content: string;
      metadata?: Record<string, unknown>;
      parts?: LcmMessagePartInput[];
      rawContent?: unknown;
      sourceFormat?: MessagePartSourceFormat;
    }>,
    options: { messagePartsEnabled?: boolean } = {},
  ): void {
    if (messages.length === 0) return;
    const captureMessageParts = options.messagePartsEnabled !== false;

    // better-sqlite3 uses a savepoint when the caller already holds a
    // transaction, so this batch stays atomic without releasing its lock.
    const txn = this.db.transaction(() => {
      for (const msg of messages) {
        const explicitParts =
          msg.parts && msg.parts.length > 0 ? msg.parts : undefined;
        const rawContent = msg.rawContent ?? msg.content;
        const parts =
          captureMessageParts
            ? explicitParts ??
              parseMessageParts(rawContent, {
                sourceFormat: msg.sourceFormat,
                renderedContent: msg.content,
              })
            : undefined;
        this.insertMessage(
          sessionId,
          msg.turnIndex,
          msg.role,
          msg.content,
          msg.metadata,
          parts,
        );
      }
    });
    txn();
  }

  insertMessageParts(
    messageId: number,
    parts: LcmMessagePartInput[],
    fallbackCreatedAt: string,
  ): void {
    if (parts.length === 0) return;
    const stmt = (this.stmtInsertMessagePart ??= this.db.prepare(INSERT_MESSAGE_PART_SQL));
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const rawPart = part as unknown as Record<string, unknown>;
      const toolName = part.toolName ?? asNullableString(rawPart.tool_name);
      const filePath = part.filePath ?? asNullableString(rawPart.file_path);
      const createdAt = part.createdAt ?? asNullableString(rawPart.created_at);
      stmt.run(
        messageId,
        part.ordinal ?? index,
        part.kind,
        JSON.stringify(part.payload ?? {}),
        toolName ?? null,
        filePath ?? null,
        createdAt ?? fallbackCreatedAt,
      );
    }
  }

  /** Get the highest turn_index for a session, or -1 if none. */
  getMaxTurnIndex(sessionId: string): number {
    // SAFETY: MAX over one session's rows returns one row whose `max_turn` is NULL when none match.
    const row = this.prepared(
      "SELECT MAX(turn_index) as max_turn FROM lcm_messages WHERE session_id = ?",
    ).get(sessionId) as { max_turn: number | null } | undefined;
    return row?.max_turn ?? -1;
  }

  /** Retrieve messages in a turn range (inclusive). */
  getMessages(sessionId: string, fromTurn: number, toTurn: number): LcmMessage[] {
    // SAFETY: SELECT * over lcm_messages reads back exactly the LcmMessage column set.
    return this.prepared(
      "SELECT * FROM lcm_messages WHERE session_id = ? AND turn_index >= ? AND turn_index <= ? ORDER BY turn_index",
    ).all(sessionId, fromTurn, toTurn) as LcmMessage[];
  }

  /** Highest turn index covered by a leaf summary (-1 when none exist). */
  private lastLeafSummaryEnd(sessionId: string): number {
    // SAFETY: the query returns exactly one aggregate column, `last_end`.
    const row = this.prepared(
      "SELECT MAX(msg_end) as last_end FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0",
    ).get(sessionId) as { last_end: number | null } | undefined;
    return row?.last_end ?? -1;
  }

  /** Retrieve unsummarized messages (after last leaf summary), optionally bounded. */
  getUnsummarizedMessages(sessionId: string, limit?: number): LcmMessage[] {
    const lastSummarized = this.lastLeafSummaryEnd(sessionId);
    if (limit !== undefined && limit <= 0) return [];

    const stmt = this.prepared(
      limit === undefined
        ? "SELECT * FROM lcm_messages WHERE session_id = ? AND turn_index > ? ORDER BY turn_index, id"
        : "SELECT * FROM lcm_messages WHERE session_id = ? AND turn_index > ? ORDER BY turn_index, id LIMIT ?",
    );
    // SAFETY: the statement selects the lcm_messages row shape.
    const rows = (
      limit === undefined ? stmt.all(sessionId, lastSummarized) : stmt.all(sessionId, lastSummarized, limit)
    ) as LcmMessage[];
    return rows;
  }

  /** Count archived turns that no leaf summary covers yet. */
  countUnsummarizedMessages(sessionId: string): number {
    const lastSummarized = this.lastLeafSummaryEnd(sessionId);
    // SAFETY: the query returns exactly one aggregate column, `n`.
    const row = this.prepared(
      "SELECT COUNT(*) as n FROM lcm_messages WHERE session_id = ? AND turn_index > ?",
    ).get(sessionId, lastSummarized) as { n: number };
    return row.n;
  }

  /**
   * Sessions whose durable archive still holds at least `minTurns`
   * unsummarized turns. Metadata only — used to resume outstanding summary
   * work after a restart.
   */
  listSessionsWithUnsummarizedTurns(minTurns: number): string[] {
    return [...this.walkUnsummarizedSessions(minTurns)].filter((sessionId) => sessionId !== null);
  }

  /**
   * The same sessions as a walk: one step per archived session, `null` for a session with too few turns.
   * No statement stays open between steps, so the caller may pause for as long as it likes.
   */
  *walkUnsummarizedSessions(minTurns: number): Generator<string | null, void, void> {
    // SQLite takes only whole numbers as LIMIT. A session has "at least 2.5" turns when it has 3.
    const needed = Math.ceil(minTurns);
    if (!Number.isSafeInteger(needed) || needed <= 0) return;
    const following = this.prepared(FOLLOWING_SESSION_SQL);
    const tail = this.prepared(UNSUMMARIZED_TAIL_SQL);
    // SAFETY: both statements return one row with a nullable `session_id` (MIN over no rows is NULL).
    let row = this.prepared(FIRST_SESSION_SQL).get() as { session_id: string | null };
    while (row.session_id !== null) {
      const sessionId = row.session_id;
      // SAFETY: COUNT(*) always returns one numeric row.
      const { n } = tail.get(sessionId, sessionId, needed) as { n: number };
      yield n >= needed ? sessionId : null;
      // SAFETY: MIN always returns one row, with NULL when no id follows.
      row = following.get(sessionId) as { session_id: string | null };
    }
  }

  /** Full-text search across all messages. */
  search(query: string, limit: number, sessionId?: string, sessionPrefix?: string): LcmSearchResult[] {
    try {
      const { match: ftsQuery, contentWords } = analyzeFtsQuery(query);
      if (!ftsQuery) return [];
      const cappedLimit = normalizeSearchLimit(limit);
      if (cappedLimit === 0) return [];

      const queryTermsLower = new Set(contentWords);
      const firstPassLimit = Math.min(
        PUBLIC_LCM_SEARCH_LIMIT,
        Math.max(cappedLimit, FTS_BM25_TWO_PASS_SEED_HITS),
      );
      const rows = this.queryFtsSnippetRows(ftsQuery, firstPassLimit, sessionId, sessionPrefix);
      const { rows: merged } = this.applyBm25SecondPass(
        rows,
        queryTermsLower,
        cappedLimit,
        sessionId,
        sessionPrefix,
        (expansionQuery, passLimit) => this.queryFtsSnippetRows(expansionQuery, passLimit, sessionId, sessionPrefix),
      );

      return merged.map((r) => ({
        turn_index: r.turn_index,
        role: r.role,
        snippet: r.snippet,
        session_id: r.session_id,
        score: -r.rank,
      }));
    } catch (err) {
      log.debug(`LCM FTS search error: ${err}`);
      return [];
    }
  }

  /**
   * Full-text search returning focused excerpts around matching terms.
   * Returns ~1000-char windows centered on query term matches.
   * Deduplicates by message id and returns results sorted by FTS rank.
   */
  searchWithContent(query: string, limit: number, sessionId?: string, excerptChars = 1000, sessionPrefix?: string): LcmSearchWithContentResult[] {
    try {
      const { match: ftsQuery, contentWords: queryWords } = analyzeFtsQuery(query);
      if (!ftsQuery) return [];
      const cappedLimit = normalizeSearchLimit(limit);
      if (cappedLimit === 0) return [];

      let sql: string;
      const params: unknown[] = [ftsQuery];

      if (sessionId) {
        sql = `
          SELECT m.id, m.turn_index, m.role, m.content, m.session_id, bm25(lcm_messages_fts) AS rank
          ${SESSION_FTS_TOP_HITS}
        `;
        params.push(sessionId, cappedLimit);
      } else if (sessionPrefix) {
        sql = `
          SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank
          FROM lcm_messages_fts f
          JOIN lcm_messages m ON m.id = f.rowid
          WHERE lcm_messages_fts MATCH ?
            AND m.session_id LIKE ? ESCAPE '\\'
          ORDER BY rank
          LIMIT ?
        `;
        params.push(`${escapeSqlLike(sessionPrefix)}%`, cappedLimit);
      } else {
        sql = `
          SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank
          FROM lcm_messages_fts f
          JOIN lcm_messages m ON m.id = f.rowid
          WHERE lcm_messages_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        `;
        params.push(cappedLimit);
      }

      const firstPassLimit = Math.min(
        PUBLIC_LCM_SEARCH_LIMIT,
        Math.max(cappedLimit, FTS_BM25_TWO_PASS_SEED_HITS),
      );
      params[params.length - 1] = firstPassLimit;
      // SAFETY: each SELECT branch above projects `id, turn_index, role, content, session_id, rank`.
      const rows = this.prepared(sql).all(...params) as Array<{
        id: number;
        turn_index: number;
        role: string;
        content: string;
        session_id: string;
        rank: number;
      }>;

      const queryTermsLower = new Set(queryWords);
      const { rows: merged, expansionTerms } = this.applyBm25SecondPass(
        rows,
        queryTermsLower,
        cappedLimit,
        sessionId,
        sessionPrefix,
        (expansionQuery, passLimit) => {
          const expansionParams = [expansionQuery, ...params.slice(1, -1), passLimit];
          // SAFETY: expansion reuses the first-pass SELECT shape on lcm_messages rows.
          return this.prepared(sql).all(...expansionParams) as typeof rows;
        },
      );

      const seen = new Set<number>();
      const results: LcmSearchWithContentResult[] = [];
      for (const r of merged) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        results.push({
          id: r.id,
          turn_index: r.turn_index,
          role: r.role,
          // Expansion-only hits may contain no original query word; window on
          // the expansion terms that actually matched the document instead.
          content: extractExcerpt(r.content, queryWords, excerptChars, expansionTerms),
          session_id: r.session_id,
          score: -r.rank,
        });
      }
      return results;
    } catch (err) {
      log.debug(`LCM FTS searchWithContent error: ${err}`);
      return [];
    }
  }

  private queryFtsSnippetRows(
    ftsQuery: string,
    limit: number,
    sessionId?: string,
    sessionPrefix?: string,
  ): FtsSnippetRow[] {
    let sql: string;
    const params: unknown[] = [ftsQuery];

    if (sessionId) {
      sql = `
          SELECT m.id, m.turn_index, m.role, snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) as snippet,
                 m.session_id, bm25(lcm_messages_fts) AS rank
          ${SESSION_FTS_TOP_HITS}
        `;
      params.push(sessionId, limit);
    } else if (sessionPrefix) {
      sql = `
          SELECT m.id, m.turn_index, m.role, snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) as snippet,
                 m.session_id, rank
          FROM lcm_messages_fts f
          JOIN lcm_messages m ON m.id = f.rowid
          WHERE lcm_messages_fts MATCH ?
            AND m.session_id LIKE ? ESCAPE '\\'
          ORDER BY rank
          LIMIT ?
        `;
      params.push(`${escapeSqlLike(sessionPrefix)}%`, limit);
    } else {
      sql = `
          SELECT m.id, m.turn_index, m.role, snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) as snippet,
                 m.session_id, rank
          FROM lcm_messages_fts f
          JOIN lcm_messages m ON m.id = f.rowid
          WHERE lcm_messages_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        `;
      params.push(limit);
    }

    // SAFETY: the statement selects the FTS snippet row shape declared in FtsSnippetRow.
    return this.prepared(sql).all(...params) as FtsSnippetRow[];
  }

  private fetchMessageBodiesByIds(ids: readonly number[]): string[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    // SAFETY: the statement selects only `id` and `content` from lcm_messages.
    const rows = this.prepared(`SELECT id, content FROM lcm_messages WHERE id IN (${placeholders})`)
      .all(...ids) as Array<{ id: number; content: string }>;
    const byId = new Map(rows.map((r) => [r.id, r.content] as const));
    return ids.map((id) => byId.get(id) ?? "");
  }

  private applyBm25SecondPass<T extends { id: number; turn_index: number; session_id: string; rank: number; content?: string }>(
    firstPass: readonly T[],
    queryTermsLower: ReadonlySet<string>,
    cappedLimit: number,
    _sessionId: string | undefined,
    _sessionPrefix: string | undefined,
    runExpansionQuery: (expansionQuery: string, limit: number) => T[],
  ) {
    if (firstPass.length === 0) return { rows: [], expansionTerms: [] };
    const seedRows = firstPass.slice(0, FTS_BM25_TWO_PASS_SEED_HITS);
    const bodies =
      seedRows[0]?.content !== undefined
        ? seedRows.map((r) => r.content ?? "")
        : this.fetchMessageBodiesByIds(seedRows.map((r) => r.id));
    const expansionTerms = extractRareNonQueryTermsFromHitBodies(
      bodies,
      queryTermsLower,
      STOPWORDS,
    );
    const expansionQuery = buildSecondPassFtsQuery(expansionTerms);
    if (!expansionQuery) {
      return { rows: mergeTwoPassRankedResults(firstPass, [], cappedLimit), expansionTerms };
    }
    const secondPass = runExpansionQuery(expansionQuery, cappedLimit);
    return { rows: mergeTwoPassRankedResults(firstPass, secondPass, cappedLimit), expansionTerms };
  }

  searchStructuredParts(
    query: string,
    limit: number,
    sessionId?: string,
  ): LcmStructuredRecallMatch[] {
    const cappedLimit = Math.max(0, Math.min(20, Math.floor(limit)));
    if (cappedLimit === 0) return [];

    const fileTerms = extractStructuredFileTerms(query);
    const toolTerms = extractStructuredToolTerms(query);
    if (fileTerms.length === 0 && toolTerms.length === 0) return [];

    const matchWhere: string[] = [];
    const whereParams: unknown[] = [];
    for (const term of fileTerms) {
      matchWhere.push("(p.file_path = ? OR p.file_path LIKE ? ESCAPE '\\')");
      whereParams.push(term, `%${escapeLike(term)}%`);
    }
    for (const term of toolTerms) {
      matchWhere.push("p.tool_name LIKE ? ESCAPE '\\'");
      whereParams.push(`%${escapeLike(term)}%`);
    }
    const where = [`(${matchWhere.join(" OR ")})`];
    if (sessionId) {
      where.push("m.session_id = ?");
      whereParams.push(sessionId);
    }
    const sqlParams = [...fileTerms, ...whereParams, cappedLimit];
    const order = `rank_score DESC, rank_turn DESC, rank_ordinal ASC, ${sessionId ? "rank_message_id ASC, " : ""}rank_part_id ASC`;

    // SAFETY: the SELECT aliases every projected column to the LcmStructuredRecallMatch field set.
    const rows = this.preparedStructuredSearch(`
      SELECT
        p.id AS part_id,
        p.message_id AS message_id,
        m.turn_index AS turn_index,
        m.role AS role,
        m.content AS content,
        m.session_id AS session_id,
        p.kind AS kind,
        p.tool_name AS tool_name,
        p.file_path AS file_path,
        p.payload AS payload,
        rank_score AS score
      FROM (
        SELECT p.id AS rank_part_id, p.message_id AS rank_message_id,
          m.turn_index AS rank_turn, p.ordinal AS rank_ordinal,
          CASE
            WHEN p.file_path IN (${fileTerms.map(() => "?").join(",") || "NULL"}) THEN 3
            WHEN p.file_path IS NOT NULL THEN 2
            WHEN p.tool_name IS NOT NULL THEN 1
            ELSE 0
          END AS rank_score
        FROM lcm_message_parts p
        JOIN lcm_messages m ON m.id = p.message_id
        WHERE ${where.join(" AND ")}
        ORDER BY ${order}
        LIMIT ?
      )
      JOIN lcm_message_parts p ON p.id = rank_part_id
      JOIN lcm_messages m ON m.id = rank_message_id
      ORDER BY ${order}
    `).all(...sqlParams) as LcmStructuredRecallMatch[];

    return rows;
  }

  /** Get total message count for a session. */
  getMessageCount(sessionId: string): number {
    // SAFETY: COUNT(*) always returns exactly one row carrying a numeric `cnt`.
    const row = this.prepared("SELECT COUNT(*) as cnt FROM lcm_messages WHERE session_id = ?")
      .get(sessionId) as { cnt: number };
    return row.cnt;
  }

  /** Get total message count across all sessions. */
  getTotalMessageCount(): number {
    // SAFETY: COUNT(*) over the whole table still returns a single numeric `cnt` row.
    const row = this.prepared("SELECT COUNT(*) as cnt FROM lcm_messages")
      .get() as { cnt: number };
    return row.cnt;
  }

  /** Delete all archived messages for one session. */
  deleteSession(sessionId: string): number {
    const txn = this.db.transaction(() => {
      this.prepared(
        "DELETE FROM lcm_messages_fts WHERE rowid IN (SELECT id FROM lcm_messages WHERE session_id = ?)",
      ).run(sessionId);
      this.prepared(
        "DELETE FROM lcm_message_parts WHERE message_id IN (SELECT id FROM lcm_messages WHERE session_id = ?)",
      ).run(sessionId);
      const result = this.prepared("DELETE FROM lcm_messages WHERE session_id = ?")
        .run(sessionId);
      return result.changes;
    });
    return txn();
  }

  /** Delete all archived messages. */
  deleteAll(): number {
    const txn = this.db.transaction(() => {
      this.prepared("DELETE FROM lcm_messages_fts").run();
      this.prepared("DELETE FROM lcm_message_parts").run();
      const result = this.prepared("DELETE FROM lcm_messages").run();
      return result.changes;
    });
    return txn();
  }

  /** Prune messages older than retentionDays. */
  pruneOldMessages(retentionDays: number): number {
    const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString();

    const txn = this.db.transaction(() => {
      // Delete from FTS and child tables first. Some handles may not have
      // foreign_keys enabled, so do not rely on ON DELETE CASCADE for parts.
      this.prepared(
        "DELETE FROM lcm_messages_fts WHERE rowid IN (SELECT id FROM lcm_messages WHERE created_at < ?)",
      ).run(cutoff);
      this.prepared(
        "DELETE FROM lcm_message_parts WHERE message_id IN (SELECT id FROM lcm_messages WHERE created_at < ?)",
      ).run(cutoff);

      const result = this.prepared("DELETE FROM lcm_messages WHERE created_at < ?")
        .run(cutoff);
      return result.changes;
    });
    return txn();
  }
}

/**
 * Extract a focused excerpt from content centered on query term matches.
 * Returns a window of ~excerptChars around the first matching term.
 * If content is shorter than excerptChars, returns the full content.
 */
function extractExcerpt(content: string, queryWords: string[], excerptChars: number, fallbackWords: string[] = []): string {
  if (content.length <= excerptChars) return content;

  // Find the earliest position of any query word in the content; expansion-only
  // hits match none of them, so fall back to the terms that produced the hit.
  const contentLower = content.toLowerCase();
  let bestPos = -1;
  for (const words of [queryWords, fallbackWords]) {
    for (const word of words) {
      const pos = contentLower.indexOf(word);
      if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
        bestPos = pos;
      }
    }
    if (bestPos !== -1) break;
  }

  // If no match found (shouldn't happen for FTS results), return start
  if (bestPos === -1) {
    return content.slice(0, excerptChars) + "...";
  }

  // Center the window around the match
  const halfWindow = Math.floor(excerptChars / 2);
  let start = Math.max(0, bestPos - halfWindow);
  let end = Math.min(content.length, start + excerptChars);

  // Adjust start if we hit the end
  if (end === content.length) {
    start = Math.max(0, end - excerptChars);
  }

  // Extend to sentence boundaries if possible
  if (start > 0) {
    const sentenceStart = content.lastIndexOf(". ", start);
    if (sentenceStart !== -1 && start - sentenceStart < 200) {
      start = sentenceStart + 2;
    }
  }
  if (end < content.length) {
    const sentenceEnd = content.indexOf(". ", end - 1);
    if (sentenceEnd !== -1 && sentenceEnd - end < 200) {
      end = sentenceEnd + 1;
    }
  }

  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";
  return prefix + content.slice(start, end) + suffix;
}

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "shall", "can", "to", "of", "in", "for",
  "on", "with", "at", "by", "from", "as", "into", "about", "between",
  "through", "during", "before", "after", "and", "but", "or", "nor",
  "not", "so", "if", "then", "than", "that", "this", "it", "its",
  "what", "which", "who", "whom", "how", "when", "where", "why",
  "all", "each", "every", "both", "few", "more", "most", "other",
  "some", "such", "no", "only", "own", "same", "just", "very",
  "my", "your", "his", "her", "our", "their", "me", "him", "us", "them",
  "i", "you", "he", "she", "we", "they",
]);

function extractStructuredFileTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const raw of splitQueryTerms(query)) {
    const cleaned = trimStructuredQueryTerm(raw);
    if (
      cleaned.includes("/") ||
      hasStructuredFileExtension(cleaned)
    ) {
      terms.add(cleaned);
      const basename = cleaned.split("/").pop();
      if (basename && basename !== cleaned) terms.add(basename);
    }
  }
  return [...terms].filter((term) => term.length > 1).slice(0, 12);
}

function splitQueryTerms(query: string): string[] {
  const terms: string[] = [];
  let term = "";
  for (const char of query.slice(0, 20_000)) {
    if (char === " " || char === "\n" || char === "\r" || char === "\t") {
      if (term.length > 0) terms.push(term);
      term = "";
      continue;
    }
    term += char;
    if (term.length > 512) {
      terms.push(term);
      term = "";
    }
  }
  if (term.length > 0) terms.push(term);
  return terms;
}

function trimStructuredQueryTerm(raw: string): string {
  const leading = new Set(["`", "'", "\"", "(", "[", "{"]);
  const trailing = new Set(["`", "'", "\"", ",", ".", "?", "!", ":", ";", ")", "]", "}"]);
  let start = 0;
  let end = raw.length;
  while (start < end && leading.has(raw[start]!)) start += 1;
  while (end > start && trailing.has(raw[end - 1]!)) end -= 1;
  return raw.slice(start, end);
}

function hasStructuredFileExtension(value: string): boolean {
  const slash = value.lastIndexOf("/");
  const basename = value.slice(slash + 1);
  const dot = basename.lastIndexOf(".");
  if (dot <= 0 || dot === basename.length - 1) return false;
  const ext = basename.slice(dot + 1);
  if (ext.length < 1 || ext.length > 12) return false;
  for (const char of ext) {
    const code = char.charCodeAt(0);
    const valid =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      char === "_" ||
      char === "+" ||
      char === "-";
    if (!valid) return false;
  }
  return true;
}

function extractStructuredToolTerms(query: string): string[] {
  const lower = query.toLowerCase();
  if (!/\b(tool|command|invocation|called|used|ran|read|write|patch|edit|grep|search)\b/.test(lower)) {
    return [];
  }
  return query
    .replace(/[^\w.-]/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 2 && !STOPWORDS.has(term.toLowerCase()))
    .slice(0, 8);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

type AnalyzedFtsQuery = {
  match: string;
  contentWords: string[];
};

/**
 * One tokenization pass over the raw query: the sanitized FTS5 MATCH
 * expression and the lowered content-word vocabulary derive from the same
 * split, so a search call no longer runs the non-word regex once per output.
 * Uses OR logic so partial matches rank higher than no matches; filters
 * stopwords to focus on content words, falling back to all words when the
 * query is nothing but stopwords.
 */
function analyzeFtsQuery(raw: string): AnalyzedFtsQuery {
  const words = raw
    .replace(FTS_NON_WORD, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
  const content = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  const match = (content.length === 0 ? words : content)
    .map((w) => `"${w}"`)
    .join(" OR ");
  return { match, contentWords: content.map((w) => w.toLowerCase()) };
}

type FtsSnippetRow = {
  id: number;
  turn_index: number;
  role: string;
  snippet: string;
  session_id: string;
  rank: number;
  content?: string;
};
