import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LcmArchive } from "./archive.js";
import {
  FTS_BM25_TWO_PASS_SEED_HITS,
  mergeTwoPassRankedResults,
} from "./fts-bm25-two-pass.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { applyLcmSchema, ensureLcmStateDir, openLcmDatabase } from "./schema.js";

const SESSION = "session-fts";
const EXPANSION_ONLY_TURN = 3;
const EXPANSION_ONLY_CONTENT =
  "The hydrazine mix enables orbital insertion planning.";

type FirstPassRow = {
  id: number;
  turn_index: number;
  session_id: string;
  rank: number;
  content: string;
};

function firstPassOnlyRows(
  db: ReturnType<typeof openLcmDatabase>,
  query: string,
  sessionId: string,
  limit: number,
): FirstPassRow[] {
  const sql = `
    SELECT m.id, m.turn_index, m.content, m.session_id, rank
    FROM lcm_messages_fts f
    JOIN lcm_messages m ON m.id = f.rowid
    WHERE lcm_messages_fts MATCH ?
      AND m.session_id = ?
    ORDER BY rank
    LIMIT ?
  `;
  // SAFETY: better-sqlite3 rows map positionally to the SELECT column order,
  // which the FirstPassRow field list mirrors one-to-one.
  return db.prepare(sql).all(query, sessionId, limit) as FirstPassRow[];
}

function passTwoDisabledTurns(firstPass: readonly FirstPassRow[], limit: number): number[] {
  return mergeTwoPassRankedResults(
    firstPass.map((r) => ({
      session_id: r.session_id,
      turn_index: r.turn_index,
      rank: r.rank,
    })),
    [],
    limit,
  ).map((r) => r.turn_index);
}

test("LcmArchive search second pass surfaces multi-hop rare terms", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-fts2pass-"));
  await ensureLcmStateDir(memoryDir);
  const db = openLcmDatabase(memoryDir);

  try {
    const archive = new LcmArchive(db);

    archive.appendMessage(SESSION, 0, "user", "Project Zeta uses hydrazine catalyst recipes.");
    archive.appendMessage(SESSION, 1, "assistant", "Noted the catalyst context for Zeta.");
    archive.appendMessage(SESSION, 2, "user", "Unrelated discussion about lunch menus.");
    archive.appendMessage(SESSION, EXPANSION_ONLY_TURN, "assistant", EXPANSION_ONLY_CONTENT);
    // Shares only the expansion terms and must not leak into the second pass.
    archive.appendMessage(`${SESSION}-other`, 99, "user", "hydrazine orbital insertion");

    const ftsQuery = "Zeta";
    const firstPass = firstPassOnlyRows(db, ftsQuery, SESSION, FTS_BM25_TWO_PASS_SEED_HITS);
    const disabledTurns = passTwoDisabledTurns(firstPass, 5);
    assert.ok(
      !disabledTurns.includes(EXPANSION_ONLY_TURN),
      "pass-2 disabled: search must miss expansion-only turn",
    );

    const hits = archive.search("Zeta", 5, SESSION);
    assert.ok(hits.every((h) => h.session_id === SESSION));
    assert.ok(
      hits.some((h) => h.turn_index === EXPANSION_ONLY_TURN),
      "search must include turn_index 3 from second pass",
    );
    assert.ok(
      !passTwoDisabledTurns(firstPass, 5).includes(EXPANSION_ONLY_TURN),
      "search turn_index 3 absent when pass-2 expansion disabled",
    );

    const withContent = archive.searchWithContent("Zeta", 5, SESSION);
    assert.ok(withContent.every((h) => h.session_id === SESSION));
    const expansionRow = withContent.find((h) => h.turn_index === EXPANSION_ONLY_TURN);
    assert.ok(
      !disabledTurns.includes(EXPANSION_ONLY_TURN),
      "pass-2 disabled: searchWithContent must miss expansion-only turn",
    );
    assert.ok(expansionRow, "searchWithContent must include turn_index 3 from second pass");
    assert.equal(
      expansionRow.content,
      EXPANSION_ONLY_CONTENT,
      "searchWithContent must return exact expansion-only body for turn 3",
    );

    const disabledContentTurns = passTwoDisabledTurns(firstPass, 5);
    assert.ok(
      !disabledContentTurns.includes(EXPANSION_ONLY_TURN),
      "searchWithContent turn_index 3 absent when pass-2 expansion disabled",
    );
  } finally {
    db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});

test("exact-session top hits preserve SQLite rank, tie cutoff, and payloads", (t) => {
  const db = openBetterSqlite3(":memory:");
  t.after(() => db.close());
  applyLcmSchema(db);
  const archive = new LcmArchive(db);
  const session = "session_%";
  const limit = 5;

  // Identical bodies tie in FTS rank. Insert out of turn order, with duplicate
  // turns: the SQL cutoff is by rowid, then recall orders the survivors by turn.
  for (const [i, turn] of [90, 73, 73, 61, 12, 3, 0].entries()) {
    archive.appendMessage(session, turn, i % 2 ? "assistant" : "user", "status");
    archive.appendMessage("session-other", i, "user", "status status status");
  }
  archive.appendMessage(session, 42, "assistant", "status status");

  // SAFETY: the SELECT projects each FirstPassRow field plus role and snippet.
  const rows = db.prepare(`
    SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank,
           snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) AS snippet
    FROM lcm_messages_fts f
    JOIN lcm_messages m ON m.id = f.rowid
    WHERE lcm_messages_fts MATCH ? AND m.session_id = ?
    ORDER BY rank
    LIMIT ?
  `).all('"status"', session, limit) as Array<FirstPassRow & { role: string; snippet: string }>;
  assert.equal(rows.length, limit);
  assert.ok(rows.every((row) => row.turn_index >= 42), "later rows with smaller turns lose at the tie cutoff");
  const expected = rows.sort((a, b) => a.rank - b.rank || a.turn_index - b.turn_index);

  // Pass a competing prefix too: an exact session takes precedence.
  assert.deepEqual(
    archive.search("status", limit, session, "session-other"),
    expected.map(({ turn_index, role, snippet, session_id, rank }) => ({
      turn_index, role, snippet, session_id, score: -rank,
    })),
  );
  assert.deepEqual(
    archive.searchWithContent("status", limit, session, 1000, "session-other"),
    expected.map(({ id, turn_index, role, content, session_id, rank }) => ({
      id, turn_index, role, content, session_id, score: -rank,
    })),
  );
  assert.deepEqual(archive.search("status", limit, "missing-session"), []);
  assert.deepEqual(archive.searchWithContent("status", limit, "missing-session"), []);
});

test("prefix top hits preserve both BM25 passes, snippets and tie cutoff across long sessions", (t) => {
  const db = openBetterSqlite3(":memory:");
  t.after(() => db.close());
  applyLcmSchema(db);
  const archive = new LcmArchive(db);
  const prefix = "chat_%\\";
  const limit = 6;
  const turns = Array.from({ length: 4096 }, (_, i) => ({
    turnIndex: 4096 - i,
    role: "user",
    content: "status the",
  }));
  archive.appendMessages("chat_elsewhere\\a", turns);
  archive.appendMessages(`${prefix}a`, turns);
  archive.appendMessage(`${prefix}b`, 7, "assistant", "status status status comet");
  archive.appendMessage(`${prefix}b`, 7, "user", "comet");
  archive.appendMessage("chat-%\\b", 0, "user", "comet comet");

  // Original rank-ordered FTS cursor, with the literal prefix escaped independently.
  const reference = db.prepare<[string, string, number], FirstPassRow & { role: string; snippet: string }>(`
    SELECT m.id, m.turn_index, m.role, m.content, m.session_id, rank,
           snippet(lcm_messages_fts, 0, '>>>', '<<<', '...', 48) AS snippet
    FROM lcm_messages_fts f
    JOIN lcm_messages m ON m.id = f.rowid
    WHERE lcm_messages_fts MATCH ? AND m.session_id LIKE ? ESCAPE '\\'
    ORDER BY rank LIMIT ?
  `);
  const pattern = "chat\\_\\%\\\\%";
  const expected = mergeTwoPassRankedResults(
    reference.all('"status"', pattern, limit), reference.all('"comet"', pattern, limit), limit,
  );
  assert.deepEqual(expected.map((r) => r.turn_index), [7, 7, 4092, 4093, 4094, 4095]);
  assert.deepEqual(
    archive.search("status", limit, undefined, prefix),
    expected.map(({ turn_index, role, snippet, session_id, rank }) => ({
      turn_index, role, snippet, session_id, score: -rank,
    })),
  );
  assert.deepEqual(
    archive.searchWithContent("status", limit, undefined, 1000, prefix),
    expected.map(({ id, turn_index, role, content, session_id, rank }) => ({
      id, turn_index, role, content, session_id, score: -rank,
    })),
  );
});