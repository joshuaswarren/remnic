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

test("search prepares its statements once per archive, not once per call", () => {
  const { db, archive } = openArchive();
  seedArchive(archive);

  // Warm the cache: the first call is allowed to prepare.
  archive.search("hydrazine", 10, "s1");

  const counts = countPrepares(db);
  for (let i = 0; i < 5; i += 1) {
    archive.search("hydrazine", 10, "s1");
    archive.search("hydrazine", 10);
    archive.search("orbital insertion", 5, "s2");
  }
  assert.equal(totalPrepares(counts), 0);
});

test("searchWithContent prepares once and shares the statement across scopes", () => {
  const { db, archive } = openArchive();
  seedArchive(archive);
  archive.searchWithContent("orbital", 10, "s1");

  const counts = countPrepares(db);
  for (let i = 0; i < 5; i += 1) {
    archive.searchWithContent("orbital", 10, "s1");
    archive.searchWithContent("orbital", 10);
    archive.searchWithContent("hydrazine", 5, "s2");
  }
  assert.equal(totalPrepares(counts), 0);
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
