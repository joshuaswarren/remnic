import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LcmArchive } from "./archive.js";
import { ensureLcmStateDir, openLcmDatabase } from "./schema.js";

test("LcmArchive search second pass surfaces multi-hop rare terms", async () => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "engram-lcm-fts2pass-"));
  await ensureLcmStateDir(memoryDir);
  const db = openLcmDatabase(memoryDir);

  try {
    const archive = new LcmArchive(db);
    const sessionId = "session-fts";

    archive.appendMessage(sessionId, 0, "user", "Project Zeta uses hydrazine catalyst recipes.");
    archive.appendMessage(sessionId, 1, "assistant", "Noted the catalyst context for Zeta.");
    archive.appendMessage(sessionId, 2, "user", "Unrelated discussion about lunch menus.");
    archive.appendMessage(sessionId, 3, "assistant", "The hydrazine mix links Zeta to orbital insertion planning.");

    const hits = archive.search("Zeta", 5, sessionId);
    const contents = archive.searchWithContent("Zeta", 5, sessionId).map((h) => h.content);
    const joined = contents.join("\n");
    assert.ok(hits.length >= 2);
    assert.match(joined, /hydrazine|orbital/i);
  } finally {
    db.close();
    await rm(memoryDir, { recursive: true, force: true });
  }
});