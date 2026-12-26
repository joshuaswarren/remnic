import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  INSERT_MESSAGE_FTS_SQL,
  INSERT_MESSAGE_PART_SQL,
  INSERT_MESSAGE_SQL,
  LcmArchive,
} from "./archive.js";
import { LcmDag } from "./dag.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { applyLcmSchema } from "./schema.js";

// Prepared-statement reuse for the LCM ingest and compaction write paths. A
// batch of N messages must compile its three insert statements once, not once
// per message; the same holds for summary-node writes.

function openArchive() {
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  return { db, archive: new LcmArchive(db) };
}

function countPrepares(t: TestContext, db: BetterSqlite3Database): Map<string, number> {
  const counts = new Map<string, number>();
  const proto: BetterSqlite3Database = Object.getPrototypeOf(db);
  const { prepare } = proto;
  t.mock.method(proto, "prepare", function (this: BetterSqlite3Database, sql: string) {
    counts.set(sql, (counts.get(sql) ?? 0) + 1);
    return prepare.call(this, sql);
  });
  return counts;
}

test("appendMessages prepares its insert statements once per batch, not once per message", (t) => {
  const { db, archive } = openArchive();
  const counts = countPrepares(t, db);

  archive.appendMessages(
    "s1",
    Array.from({ length: 50 }, (_, i) => ({
      turnIndex: i,
      role: "user",
      content: `message ${i}`,
    })),
  );

  assert.equal(counts.get(INSERT_MESSAGE_SQL), 1);
  assert.equal(counts.get(INSERT_MESSAGE_FTS_SQL), 1);
  // Plain messages parse to a rendered text part, so the part statement may
  // be prepared — at most once for the whole batch.
  assert.ok((counts.get(INSERT_MESSAGE_PART_SQL) ?? 0) <= 1);
});

test("appendMessages prepares the part insert once across many parted messages", (t) => {
  const { db, archive } = openArchive();
  const counts = countPrepares(t, db);

  archive.appendMessages(
    "s1",
    Array.from({ length: 20 }, (_, i) => ({
      turnIndex: i,
      role: "assistant",
      content: `reply ${i}`,
      parts: [
        { ordinal: 0, kind: "tool_call", payload: { n: i }, toolName: "Bash" },
        { ordinal: 1, kind: "text", payload: { text: `reply ${i}` } },
      ],
    })),
  );

  assert.equal(counts.get(INSERT_MESSAGE_SQL), 1);
  assert.equal(counts.get(INSERT_MESSAGE_FTS_SQL), 1);
  assert.equal(counts.get(INSERT_MESSAGE_PART_SQL), 1);
});

test("insertNode and setParent prepare once across a compaction pass", (t) => {
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  const dag = new LcmDag(db);
  const counts = countPrepares(t, db);

  const node = (id: string): Parameters<LcmDag["insertNode"]>[0] => ({
    id,
    session_id: "s1",
    depth: 0,
    parent_id: null,
    summary_text: `summary of ${id}`,
    token_count: 10,
    msg_start: 0,
    msg_end: 9,
    escalation: 0,
    fallback_reason: null,
  });
  dag.insertNode(node("n1"));
  dag.insertNode(node("n2"), ["n1"]);
  dag.insertNode(node("n3"), ["n1", "n2"]);

  let nodeInserts = 0;
  let ftsInserts = 0;
  let parentUpdates = 0;
  for (const [sql, count] of counts) {
    if (sql.includes("INSERT INTO lcm_summary_nodes")) nodeInserts += count;
    if (sql.includes("INSERT INTO lcm_summaries_fts")) ftsInserts += count;
    if (sql.includes("UPDATE lcm_summary_nodes SET parent_id")) parentUpdates += count;
  }
  assert.equal(nodeInserts, 1);
  assert.equal(ftsInserts, 1);
  assert.equal(parentUpdates, 1);
});

test("reused statements still write every row identically", () => {
  const { archive, db } = openArchive();
  const messages = Array.from({ length: 30 }, (_, i) => ({
    turnIndex: i,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `turn ${i} body`,
    metadata: { i },
  }));
  archive.appendMessages("s1", messages);

  const rows = archive.getMessages("s1", 0, 29);
  assert.equal(rows.length, 30);
  for (let i = 0; i < rows.length; i += 1) {
    assert.equal(rows[i]!.turn_index, i);
    assert.equal(rows[i]!.content, `turn ${i} body`);
    assert.equal(rows[i]!.metadata, JSON.stringify({ i }));
  }

  // The FTS rows landed once per message, keyed to the message rowid.
  // SAFETY: this query selects only the numeric COUNT(*) alias.
  const ftsCount = db
    .prepare("SELECT COUNT(*) AS n FROM lcm_messages_fts")
    .get() as { n: number };
  assert.equal(ftsCount.n, 30);
});
