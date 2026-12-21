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
import { ensureLcmStateDir, openLcmDatabase } from "./schema.js";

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

    const ftsQuery = "Zeta";
    const firstPass = firstPassOnlyRows(db, ftsQuery, SESSION, FTS_BM25_TWO_PASS_SEED_HITS);
    const disabledTurns = passTwoDisabledTurns(firstPass, 5);
    assert.ok(
      !disabledTurns.includes(EXPANSION_ONLY_TURN),
      "pass-2 disabled: search must miss expansion-only turn",
    );

    const hits = archive.search("Zeta", 5, SESSION);
    assert.ok(
      hits.some((h) => h.turn_index === EXPANSION_ONLY_TURN),
      "search must include turn_index 3 from second pass",
    );
    assert.ok(
      !passTwoDisabledTurns(firstPass, 5).includes(EXPANSION_ONLY_TURN),
      "search turn_index 3 absent when pass-2 expansion disabled",
    );

    const withContent = archive.searchWithContent("Zeta", 5, SESSION);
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