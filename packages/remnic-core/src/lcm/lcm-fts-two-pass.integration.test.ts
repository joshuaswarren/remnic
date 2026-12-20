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

function firstPassOnlyRows(
  db: ReturnType<typeof openLcmDatabase>,
  query: string,
  sessionId: string,
  limit: number,
): Array<{ id: number; turn_index: number; session_id: string; rank: number; content: string }> {
  const sql = `
    SELECT m.id, m.turn_index, m.content, m.session_id, rank
    FROM lcm_messages_fts f
    JOIN lcm_messages m ON m.id = f.rowid
    WHERE lcm_messages_fts MATCH ?
      AND m.session_id = ?
    ORDER BY rank
    LIMIT ?
  `;
  return db.prepare(sql).all(query, sessionId, limit) as Array<{
    id: number;
    turn_index: number;
    session_id: string;
    rank: number;
    content: string;
  }>;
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
    archive.appendMessage(
      SESSION,
      3,
      "assistant",
      "The hydrazine mix enables orbital insertion planning.",
    );

    const ftsQuery = "Zeta";
    const firstPass = firstPassOnlyRows(db, ftsQuery, SESSION, FTS_BM25_TWO_PASS_SEED_HITS);
    const firstPassTurns = mergeTwoPassRankedResults(firstPass, [], 5).map((r) => r.turn_index);
    assert.ok(
      !firstPassTurns.includes(3),
      "first pass must miss hydrazine/orbital row without Zeta",
    );

    const hits = archive.search("Zeta", 5, SESSION);
    const contents = archive.searchWithContent("Zeta", 5, SESSION).map((h) => h.content);
    const joined = contents.join("\n");

    assert.ok(hits.length >= 2);
    assert.match(joined, /hydrazine|orbital/i);
    assert.ok(
      contents.some((c) => /hydrazine|orbital/i.test(c)),
      "searchWithContent must surface second-pass neighbors",
    );
  } finally {
    db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});