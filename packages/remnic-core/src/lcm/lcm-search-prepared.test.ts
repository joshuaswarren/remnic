import assert from "node:assert/strict";
import test from "node:test";

import { LcmArchive } from "./archive.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { applyLcmSchema } from "./schema.js";

// Prepared-statement reuse for the LCM search and session-metadata read
// paths. A search compiles its snippet/content statement once per archive,
// not once per pass; the same holds for the bookkeeping queries the engine
// issues every turn.

function openArchive() {
  const db = openBetterSqlite3(":memory:");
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

function totalPrepares(counts: Map<string, number>): number {
  let total = 0;
  for (const n of counts.values()) total += n;
  return total;
}

function seedArchive(archive: LcmArchive): void {
  archive.appendMessages(
    "s1",
    Array.from({ length: 40 }, (_, i) => ({
      turnIndex: i,
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i % 7 === 0
          ? `hydrazine mix enables orbital insertion planning step ${i}`
          : `ordinary conversation turn ${i} about daily notes`,
    })),
  );
  archive.appendMessages(
    "s2",
    Array.from({ length: 20 }, (_, i) => ({
      turnIndex: i,
      role: "user",
      content: i % 5 === 0 ? `orbital insertion window analysis ${i}` : `unrelated note ${i}`,
    })),
  );
}

test("search reuses warmed scoped, unscoped, and seed-body statement shapes", (t) => {
  const { db, archive } = openArchive();
  t.after(() => { db.close(); });
  seedArchive(archive);

  function searchVariants(): void {
    assert.ok(archive.search("hydrazine", 10, "s1").length > 0);
    assert.ok(archive.search("hydrazine", 10).length > 0);
    assert.ok(archive.search("orbital insertion", 5, "s2").length > 0);
  }

  searchVariants(); // Warm every scope and IN-list arity used by the measured calls.
  const counts = countPrepares(db);
  for (let i = 0; i < 5; i += 1) searchVariants();
  assert.equal(totalPrepares(counts), 0);
});

test("searchWithContent reuses each warmed scope without recompiling for new binds", (t) => {
  const { db, archive } = openArchive();
  t.after(() => { db.close(); });
  seedArchive(archive);
  assert.ok(archive.searchWithContent("orbital", 10, "s1").length > 0);
  assert.ok(archive.searchWithContent("orbital", 10).length > 0);

  const counts = countPrepares(db);
  for (let i = 0; i < 5; i += 1) {
    assert.ok(archive.searchWithContent("orbital", 10, "s1").length > 0);
    assert.ok(archive.searchWithContent("orbital", 10).length > 0);
    // A different session, query and limit use the already-warmed scoped SQL.
    assert.ok(archive.searchWithContent("orbital insertion", 5, "s2").length > 0);
  }
  assert.equal(totalPrepares(counts), 0);
});

test("structured search keeps at most 32 SQL shapes and evicts the least recently used", (t) => {
  const { db, archive } = openArchive();
  t.after(() => { db.close(); });
  archive.appendMessage("s1", 0, "user", "updated file0.ts", undefined, [
    { kind: "file_write", filePath: "file0.ts", payload: {} },
  ]);
  assert.equal(archive.getMessageCount("s1"), 1);

  const structuredQueries: { query: string; sessionId?: string }[] = [];
  for (let n = 1; n <= 12; n += 1) {
    const files = Array.from({ length: n }, (_, i) => `file${i}.ts`).join(" ");
    for (const query of [files, `tool execute ${files}`]) {
      structuredQueries.push({ query }, { query, sessionId: "s1" });
    }
  }

  function search({ query, sessionId }: { query: string; sessionId?: string }): void {
    assert.equal(archive.searchStructuredParts(query, 10, sessionId)[0]?.file_path, "file0.ts");
  }

  const counts = countPrepares(db);
  const [hot, cold] = structuredQueries;
  const newcomer = structuredQueries[32];
  assert.ok(hot && cold && newcomer);
  for (const request of structuredQueries.slice(0, 32)) search(request);
  assert.equal(counts.size, 32, "the workload warmed 32 distinct SQL texts");

  counts.clear();
  search(hot); // The oldest inserted statement is now the most recently used.
  search(newcomer);
  assert.equal(totalPrepares(counts), 1);

  counts.clear();
  search(hot);
  assert.equal(archive.getMessageCount("s1"), 1, "structured churn leaves the fixed cache alone");
  assert.equal(totalPrepares(counts), 0, "a cache hit refreshes recency");
  search(cold);
  assert.equal(totalPrepares(counts), 1, "the next oldest shape was evicted at the cap");
});

test("structured recall preserves ranking, ties, payloads, and session boundaries", (t) => {
  const { db, archive } = openArchive();
  t.after(() => { db.close(); });
  const insert = db.prepare(`
    INSERT INTO lcm_message_parts
      (message_id, ordinal, kind, payload, tool_name, file_path, created_at)
    VALUES (?, ?, 'tool_result', ?, 'Bash', ?, '2026-01-01')
  `);
  const exact = archive.appendMessage("a", 0, "assistant", "Exact file", 1);
  const first = archive.appendMessage("a", 4, "user", "First at turn four", 1);
  const second = archive.appendMessage("a", 4, "assistant", "Second at turn four", 1);
  const other = archive.appendMessage("b", 9, "assistant", "Another session", 1);
  insert.run(second, 0, "second", "vendor/src/a_b.ts");
  insert.run(exact, 0, "exact", "src/a_b.ts");
  insert.run(first, 1, "next part", "vendor/src/a_b.ts");
  insert.run(first, 0, "first part", "vendor/src/a_b.ts");
  insert.run(other, 0, "other", "src/a_b.ts");
  insert.run(second, 2, "tool only", null);
  insert.run(first, 2, "underscore is literal", "src/axb.ts");

  const fileQuery = "src/a_b.ts";
  const scoped = archive.searchStructuredParts(fileQuery, 3, "a");
  assert.deepEqual(
    scoped.map(({ message_id, score, payload, content, role, session_id }) =>
      [message_id, score, payload, content, role, session_id]),
    [
      [exact, 3, "exact", "Exact file", "assistant", "a"],
      [first, 2, "first part", "First at turn four", "user", "a"],
      [second, 2, "second", "Second at turn four", "assistant", "a"],
    ],
  );
  assert.deepEqual(
    archive.searchStructuredParts(fileQuery, 20).map(({ payload }) => payload),
    ["other", "exact", "second", "first part", "next part"],
  );
  assert.deepEqual(
    archive.searchStructuredParts(`tool Bash ${fileQuery}`, 20, "a")
      .map(({ payload, score }) => [payload, score]),
    [["exact", 3], ["first part", 2], ["second", 2], ["next part", 2],
      ["underscore is literal", 2], ["tool only", 1]],
  );
  assert.deepEqual(archive.searchStructuredParts(fileQuery, 0, "a"), []);
  assert.deepEqual(archive.searchStructuredParts(fileQuery, 3, "missing"), []);
});

test("session metadata reads prepare once per archive", () => {
  const { db, archive } = openArchive();
  seedArchive(archive);
  archive.getMaxTurnIndex("s1");
  archive.countUnsummarizedMessages("s1");
  archive.getUnsummarizedMessages("s1", 10);
  archive.getMessages("s1", 0, 5);
  archive.getMessageCount("s1");
  archive.getTotalMessageCount();

  const counts = countPrepares(db);
  for (let i = 0; i < 5; i += 1) {
    archive.getMaxTurnIndex("s1");
    archive.countUnsummarizedMessages("s1");
    archive.getUnsummarizedMessages("s1", 10);
    archive.getMessages("s1", 0, 5);
    archive.getMessageCount("s1");
    archive.getTotalMessageCount();
  }
  assert.equal(totalPrepares(counts), 0);
});

test("statement reuse keeps search results identical across repeated and mixed-scope calls", () => {
  const { archive } = openArchive();
  seedArchive(archive);

  const first = archive.search("hydrazine", 10, "s1");
  assert.ok(first.length > 0);
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(archive.search("hydrazine", 10, "s1"), first);
  }
  // Interleaving other scopes on the same prepared statements must not leak binds.
  assert.deepEqual(archive.search("hydrazine", 10, "s1"), first);
  archive.search("orbital", 10, "s2");
  archive.searchWithContent("unrelated", 5);
  assert.deepEqual(archive.search("hydrazine", 10, "s1"), first);

  // Session scoping still filters: s1 hydrazine hits never carry s2's session id.
  assert.ok(first.every((r) => r.session_id === "s1"));
});

test("second-pass expansion still surfaces hits with reused statements", () => {
  const { archive } = openArchive();
  archive.appendMessages(
    "s1",
    [
      { turnIndex: 0, role: "user", content: "hydrazine mix enables orbital insertion" },
      { turnIndex: 1, role: "assistant", content: "orbital insertion planning notes" },
      { turnIndex: 2, role: "user", content: "insertion planning with a hydrazine mix" },
      { turnIndex: 3, role: "assistant", content: "planning steps for the insertion" },
      { turnIndex: 4, role: "user", content: "hydrazine insertion mix confirmed" },
      { turnIndex: 5, role: "assistant", content: "unrelated daily note" },
    ],
  );

  const seeded = archive.search("hydrazine", 10, "s1");
  const again = archive.search("hydrazine", 10, "s1");
  assert.deepEqual(again, seeded);
  // The two-pass path ran: hydrazine hits are present and ranked deterministically.
  assert.ok(seeded.length >= 3);
});

test("getUnsummarizedMessages respects limits under statement reuse", () => {
  const { archive } = openArchive();
  seedArchive(archive);
  assert.equal(archive.getUnsummarizedMessages("s1", 10).length, 10);
  assert.equal(archive.getUnsummarizedMessages("s1").length, 40);
  assert.equal(archive.getUnsummarizedMessages("s2").length, 20);
  assert.equal(archive.getUnsummarizedMessages("missing-session").length, 0);
});
