import assert from "node:assert/strict";
import test from "node:test";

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

function openArchive(options?: Parameters<typeof openBetterSqlite3>[1]) {
  const db = openBetterSqlite3(":memory:", options);
  applyLcmSchema(db);
  return { db, archive: new LcmArchive(db) };
}

function countPrepares(db: BetterSqlite3Database): Map<string, number> {
  const counts = new Map<string, number>();
  const prepare = db.prepare.bind(db);
  // SAFETY: records the SQL and forwards it unchanged, so the prepared statement keeps its type.
  db.prepare = ((sql: string) => {
    counts.set(sql, (counts.get(sql) ?? 0) + 1);
    return prepare(sql);
  }) as typeof db.prepare;
  return counts;
}

test("appendMessages prepares its insert statements once per batch, not once per message", () => {
  const { db, archive } = openArchive();
  const counts = countPrepares(db);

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
  assert.ok((counts.get(INSERT_MESSAGE_PART_SQL) ?? 0) <= 1);
});

test("appendMessages uses a savepoint only for a caller-owned transaction, never per row", (t) => {
  let savepoints = 0;
  const { db, archive } = openArchive({
    verbose(sql) {
      if (String(sql).startsWith("SAVEPOINT ")) savepoints++;
    },
  });
  t.after(() => { db.close(); });
  const messages = Array.from({ length: 16 }, (_, i) => ({
    turnIndex: i,
    role: "assistant",
    content: `indexed turn ${i}`,
    parts: [{ kind: "text" as const, payload: { i } }],
  }));

  archive.appendMessages("plain", messages, { messagePartsEnabled: false });
  assert.equal(savepoints, 0);
  db.transaction(() => archive.appendMessages("parts", messages)).immediate();
  assert.equal(savepoints, 1);

  const rows = db.prepare(`
    SELECT m.session_id, m.turn_index, p.payload
    FROM lcm_messages_fts f JOIN lcm_messages m ON m.id = f.rowid
    LEFT JOIN lcm_message_parts p ON p.message_id = m.id
    WHERE lcm_messages_fts MATCH 'indexed' ORDER BY m.id
  `).all();
  assert.deepEqual(rows, ["plain", "parts"].flatMap((session_id) =>
    messages.map(({ turnIndex: i }) => ({
      session_id, turn_index: i, payload: session_id === "plain" ? null : JSON.stringify({ i }),
    })),
  ));
});

for (const kind of ["single", "batch"]) {
  test(`a failed ${kind} append rolls back messages, FTS hits and parts without aborting the caller`, (t) => {
    const { db, archive } = openArchive();
    t.after(() => { db.close(); });
    db.exec(`
      CREATE TRIGGER reject_second_part BEFORE INSERT ON lcm_message_parts
      WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(ABORT, 'rejected part'); END
    `);
    const part = { kind: "text" as const, payload: { text: "marker" } };
    const rejected = {
      turnIndex: 2, role: "assistant", content: "marker rejected", parts: [part, part],
    };
    db.transaction(() => {
      archive.appendMessage("s", 0, "user", "marker before");
      assert.throws(() => {
        if (kind === "single") {
          archive.appendMessage("s", 2, rejected.role, rejected.content, undefined, rejected.parts);
        } else {
          archive.appendMessages("s", [
            { turnIndex: 1, role: "user", content: "marker discarded", parts: [part] },
            rejected,
          ]);
        }
      }, /rejected part/);
      archive.appendMessage("s", 1, "assistant", "marker after", undefined, [part]);
    }).immediate();

    const kept = archive.getMessages("s", 0, 2);
    assert.deepEqual(kept.map((row) => row.content), ["marker before", "marker after"]);
    const hits = db.prepare("SELECT rowid FROM lcm_messages_fts WHERE lcm_messages_fts MATCH 'marker' ORDER BY rowid");
    assert.deepEqual(hits.pluck().all(), kept.map((row) => row.id));
    assert.deepEqual(db.prepare("SELECT message_id FROM lcm_message_parts").pluck().all(), [kept[1]!.id]);
  });
}

test("appendMessages prepares the part insert once across many parted messages", () => {
  const { db, archive } = openArchive();
  const counts = countPrepares(db);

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

test("insertNode and setParent prepare once across a compaction pass", () => {
  const db = openBetterSqlite3(":memory:");
  applyLcmSchema(db);
  const dag = new LcmDag(db);
  const counts = countPrepares(db);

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

  // Without MATCH, external-content FTS5 reads the message table instead of the index.
  const hits = db.prepare("SELECT rowid FROM lcm_messages_fts WHERE lcm_messages_fts MATCH 'body' ORDER BY rowid");
  assert.deepEqual(hits.pluck().all(), rows.map((row) => row.id));
});
