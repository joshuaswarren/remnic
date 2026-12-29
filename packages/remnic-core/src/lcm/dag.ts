import type Database from "better-sqlite3";
import { log } from "../logger.js";

export interface SummaryNode {
  id: string;
  session_id: string;
  depth: number;
  parent_id: string | null;
  summary_text: string;
  token_count: number;
  msg_start: number;
  msg_end: number;
  escalation: number;
  fallback_reason: string | null;
  created_at: string;
}

export type SummaryRange = Pick<SummaryNode, "id" | "depth" | "msg_start" | "msg_end">;
type HistorySummary = SummaryRange & Pick<SummaryNode, "summary_text">;

/**
 * Parentless nodes at one depth. `idx_lcm_summary_session` is (session_id, depth) and cannot see `parent_id`,
 * so the old plan read the full row (summary text included) of EVERY node at that depth to find the few
 * orphans, as cold random reads on the event loop. `idx_lcm_summary_orphans` is a partial index over exactly
 * the orphans, in `msg_start` order, so this reads only the rows it returns.
 */
export const ORPHAN_NODES_SQL =
  "SELECT * FROM lcm_summary_nodes WHERE session_id = ? AND depth = ? AND parent_id IS NULL ORDER BY msg_start";

/**
 * Summary-node write statements are prepared once per LcmDag and reused for
 * every insert/setParent call. Before this change each summary node compiled
 * its node and FTS inserts again, so a compaction pass over hundreds of
 * batches recompiled the same SQL hundreds of times. Prepare counts are
 * pinned in lcm-append-prepared.test.ts.
 */
const INSERT_NODE_SQL = `
  INSERT INTO lcm_summary_nodes (id, session_id, depth, parent_id, summary_text, token_count, msg_start, msg_end, escalation, fallback_reason, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;
const INSERT_NODE_FTS_SQL = "INSERT INTO lcm_summaries_fts (rowid, summary_text) VALUES (?, ?)";
const SET_PARENT_SQL = "UPDATE lcm_summary_nodes SET parent_id = ? WHERE id = ?";

export class LcmDag {
  private stmtInsertNode?: Database.Statement<unknown[]>;
  private stmtInsertNodeFts?: Database.Statement<unknown[]>;
  private stmtSetParent?: Database.Statement<unknown[]>;
  private stmtHistoryRanges?: Database.Statement<[string], SummaryRange>;
  private stmtHistoryText?: Database.Statement<[string, string], HistorySummary>;

  constructor(private readonly db: Database.Database) {}

  /** Insert a summary node with its search row, and link `childIds` to it, in one transaction. */
  insertNode(node: Omit<SummaryNode, "created_at">, childIds: string[] = []): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      const { lastInsertRowid } = (this.stmtInsertNode ??= this.db.prepare(INSERT_NODE_SQL))
        .run(
          node.id,
          node.session_id,
          node.depth,
          node.parent_id,
          node.summary_text,
          node.token_count,
          node.msg_start,
          node.msg_end,
          node.escalation,
          node.fallback_reason ?? null,
          now,
        );
      (this.stmtInsertNodeFts ??= this.db.prepare(INSERT_NODE_FTS_SQL))
        .run(lastInsertRowid, node.summary_text);
      if (childIds.length > 0) this.setParent(childIds, node.id);
    })();
  }

  /** Publish a generated leaf only if its source rows still head the unsummarized tail. */
  insertLeafIfCurrent(node: Omit<SummaryNode, "created_at">, messageIds: readonly number[]): boolean {
    if (messageIds.length === 0) return false;
    // Generation awaits outside SQLite. Reserve the writer before checking
    // the prefix, and compare row IDs because a clear can reuse turn indices.
    return this.db.transaction(() => {
      // SAFETY: this query selects only the numeric message ID.
      const prefix = this.db.prepare(`
        SELECT id FROM lcm_messages
        WHERE session_id = ?
          AND turn_index > COALESCE((
            SELECT MAX(msg_end) FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0
          ), -1)
        ORDER BY turn_index, id LIMIT ?
      `).all(node.session_id, node.session_id, messageIds.length) as Array<{ id: number }>;
      if (prefix.length !== messageIds.length || prefix.some((row, i) => row.id !== messageIds[i])) {
        return false;
      }
      this.insertNode(node);
      return true;
    }).immediate();
  }

  /** Publish a generated roll-up only if none of its children disappeared or were claimed. */
  insertRollupIfCurrent(node: Omit<SummaryNode, "created_at">, childIds: string[]): boolean {
    if (childIds.length === 0) return false;
    return this.db.transaction(() => {
      const orphan = this.db.prepare(`
        SELECT 1 FROM lcm_summary_nodes
        WHERE id = ? AND session_id = ? AND depth = ? AND parent_id IS NULL
      `);
      if (childIds.some((id) => !orphan.get(id, node.session_id, node.depth - 1))) return false;
      this.insertNode(node, childIds);
      return true;
    }).immediate();
  }

  /** Get leaf nodes (depth=0) for a session without a parent yet, ordered by msg_start. */
  getOrphanNodesAtDepth(sessionId: string, depth: number): SummaryNode[] {
    // SAFETY: ORPHAN_NODES_SQL selects every lcm_summary_nodes column (`SELECT *`), which SummaryNode mirrors.
    return this.db.prepare(ORPHAN_NODES_SQL).all(sessionId, depth) as SummaryNode[];
  }

  /** Get all nodes at a given depth for a session. */
  getNodesAtDepth(sessionId: string, depth: number): SummaryNode[] {
    return this.db
      .prepare(
        "SELECT * FROM lcm_summary_nodes WHERE session_id = ? AND depth = ? ORDER BY msg_start",
      )
      .all(sessionId, depth) as SummaryNode[];
  }

  /** Get child nodes of a parent. */
  getChildren(parentId: string): SummaryNode[] {
    return this.db
      .prepare("SELECT * FROM lcm_summary_nodes WHERE parent_id = ? ORDER BY msg_start")
      .all(parentId) as SummaryNode[];
  }

  /** Get the deepest summary nodes covering a session (highest depth, broadest coverage). */
  getDeepestNodes(sessionId: string): SummaryNode[] {
    const maxDepth = this.db
      .prepare("SELECT MAX(depth) as max_depth FROM lcm_summary_nodes WHERE session_id = ?")
      .get(sessionId) as { max_depth: number | null } | undefined;

    if (!maxDepth?.max_depth && maxDepth?.max_depth !== 0) return [];

    return this.getNodesAtDepth(sessionId, maxDepth.max_depth);
  }

  /** Get the maximum depth for a session. */
  getMaxDepth(sessionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(depth) as max_depth FROM lcm_summary_nodes WHERE session_id = ?")
      .get(sessionId) as { max_depth: number | null } | undefined;
    return row?.max_depth ?? -1;
  }

  /** Get summary nodes that best cover a turn range, preferring higher depth. */
  getCoveringNodes(sessionId: string, fromTurn: number, toTurn: number): SummaryNode[] {
    return this.db
      .prepare(`
        SELECT * FROM lcm_summary_nodes
        WHERE session_id = ?
          AND msg_start <= ?
          AND msg_end >= ?
        ORDER BY depth DESC, msg_start
      `)
      .all(sessionId, toTurn, fromTurn) as SummaryNode[];
  }

  /** Get all nodes for a session, ordered by depth then range. */
  getAllNodes(sessionId: string): SummaryNode[] {
    return this.db
      .prepare(
        "SELECT * FROM lcm_summary_nodes WHERE session_id = ? ORDER BY depth, msg_start",
      )
      .all(sessionId) as SummaryNode[];
  }

  /** Select coverage on narrow rows, then fetch text only for the chosen ranges in the same snapshot. */
  getSelectedHistoryNodes(
    sessionId: string,
    select: (ranges: SummaryRange[]) => SummaryRange[],
  ): HistorySummary[] {
    return this.db.transaction(() => {
      const ranges = (this.stmtHistoryRanges ??= this.db.prepare<[string], SummaryRange>(`
        SELECT id, depth, msg_start, msg_end FROM lcm_summary_nodes
        WHERE session_id = ? ORDER BY depth, msg_start
      `)).all(sessionId);
      const ids = select(ranges).map(({ id }) => id);
      if (ids.length === 0) return [];

      return (this.stmtHistoryText ??= this.db.prepare<[string, string], HistorySummary>(`
        SELECT node.id, node.depth, node.msg_start, node.msg_end, node.summary_text
        FROM json_each(?) AS selected
        CROSS JOIN lcm_summary_nodes AS node ON node.id = selected.value
        WHERE node.session_id = ?
        ORDER BY selected.key
      `)).all(JSON.stringify(ids), sessionId);
    })();
  }

  /** Get total node count for a session. */
  getNodeCount(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM lcm_summary_nodes WHERE session_id = ?")
      .get(sessionId) as { cnt: number };
    return row.cnt;
  }

  /** Delete all summary and compaction state for one session. */
  deleteSession(sessionId: string): number {
    const txn = this.db.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM lcm_summaries_fts WHERE rowid IN (SELECT rowid FROM lcm_summary_nodes WHERE session_id = ?)",
        )
        .run(sessionId);
      this.db
        .prepare("DELETE FROM lcm_compaction_events WHERE session_id = ?")
        .run(sessionId);
      const result = this.db
        .prepare("DELETE FROM lcm_summary_nodes WHERE session_id = ?")
        .run(sessionId);
      return result.changes;
    });
    return txn();
  }

  /** Delete all summary and compaction state. */
  deleteAll(): number {
    const txn = this.db.transaction(() => {
      this.db.prepare("DELETE FROM lcm_summaries_fts").run();
      this.db.prepare("DELETE FROM lcm_compaction_events").run();
      const result = this.db.prepare("DELETE FROM lcm_summary_nodes").run();
      return result.changes;
    });
    return txn();
  }

  /** Set parent_id for a list of child node IDs. */
  setParent(childIds: string[], parentId: string): void {
    const stmt = (this.stmtSetParent ??= this.db.prepare(SET_PARENT_SQL));
    const txn = this.db.transaction(() => {
      for (const childId of childIds) {
        stmt.run(parentId, childId);
      }
    });
    txn();
  }

  /** Record a compaction event. */
  recordCompaction(
    sessionId: string,
    msgBefore: number,
    tokensBefore: number,
    tokensAfter: number,
  ): void {
    this.db
      .prepare(`
        INSERT INTO lcm_compaction_events (session_id, fired_at, msg_before, tokens_before, tokens_after)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(sessionId, new Date().toISOString(), msgBefore, tokensBefore, tokensAfter);
  }

  /** Prune summary nodes for old sessions. */
  pruneOldNodes(retentionDays: number): number {
    const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString();

    this.db
      .prepare(
        "DELETE FROM lcm_summaries_fts WHERE rowid IN (SELECT rowid FROM lcm_summary_nodes WHERE created_at < ?)",
      )
      .run(cutoff);

    const result = this.db
      .prepare("DELETE FROM lcm_summary_nodes WHERE created_at < ?")
      .run(cutoff);
    return result.changes;
  }
}
