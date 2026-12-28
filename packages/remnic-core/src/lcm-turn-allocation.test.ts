import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import { LcmArchive } from "./lcm/archive.js";
import { LcmEngine } from "./lcm/engine.js";
import { openLcmDatabase } from "./lcm/schema.js";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";

const session = "chat:turn-allocation";

async function withArchive(
  run: (engine: LcmEngine, peerDb: BetterSqlite3Database) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-lcm-turn-"));
  const engine = new LcmEngine(parseConfig({
    memoryDir: dir,
    lcmEnabled: true,
    lcmLeafBatchSize: 16,
    messagePartsEnabled: false,
  }), async () => "fixture summary");
  try {
    await engine.ensureInitialized();
    const peerDb = openLcmDatabase(dir);
    try {
      await run(engine, peerDb);
      await engine.waitForObserveQueueIdle();
    } finally {
      peerDb.close();
    }
  } finally {
    engine.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const message = (content: string) => ({ role: "user", content });

function indexedMessages(archive: LcmArchive): Array<[number, string]> {
  return archive.getMessages(session, 0, 20).map((row) => [row.turn_index, row.content]);
}

test("LCM reserves a session's turn indices before another WAL writer can append", async (t) => {
  await withArchive(async (engine, peerDb) => {
    await engine.enqueueObserveMessages(session, [message("seed")]);
    peerDb.pragma("busy_timeout = 0");
    const peer = new LcmArchive(peerDb);
    const peerWrite = peerDb.transaction(() => {
      const start = peer.getMaxTurnIndex(session) + 1;
      peer.appendMessages(session, ["peer one", "peer two"].map((content, offset) => ({
        ...message(content),
        turnIndex: start + offset,
      })), { messagePartsEnabled: false });
    });

    const getMax = LcmArchive.prototype.getMaxTurnIndex;
    let attempted = false;
    let peerError: unknown;
    t.mock.method(LcmArchive.prototype, "getMaxTurnIndex", function (this: LcmArchive, sessionId: string) {
      const max = getMax.call(this, sessionId);
      // Interleave exactly after the first writer has read its turn index.
      if (this !== peer && sessionId === session && !attempted) {
        attempted = true;
        try {
          peerWrite.immediate();
        } catch (error) {
          peerError = error;
        }
      }
      return max;
    });

    await engine.enqueueObserveMessages(session, [message("first one"), message("first two")]);
    assert.equal(attempted, true);
    assert.ok(peerError instanceof Error && "code" in peerError);
    assert.equal(peerError.code, "SQLITE_BUSY");
    peerWrite.immediate();
    assert.deepEqual(indexedMessages(peer), [
      [0, "seed"], [1, "first one"], [2, "first two"], [3, "peer one"], [4, "peer two"],
    ]);
  });
});

test("LCM releases its write reservation and rolls back indexed rows on a failed append", async () => {
  await withArchive(async (engine, peerDb) => {
    const peer = new LcmArchive(peerDb);
    await engine.enqueueObserveMessages(session, [message("seed")]);
    peerDb.exec(`
      CREATE TRIGGER reject_lcm_message BEFORE INSERT ON lcm_messages
      WHEN NEW.content = 'refused'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected message'); END;
    `);

    await assert.rejects(
      engine.enqueueObserveMessages(session, [message("rollbackmarker"), message("refused")]),
      /fixture rejected message/,
    );
    assert.deepEqual(indexedMessages(peer), [[0, "seed"]]);
    assert.deepEqual(peerDb.prepare("SELECT rowid FROM lcm_messages_fts WHERE lcm_messages_fts MATCH ?")
      .all("rollbackmarker"), []);

    await engine.enqueueObserveMessages(session, [message("after rollback")]);
    assert.deepEqual(indexedMessages(peer), [[0, "seed"], [1, "after rollback"]]);

    // Catch an inner batch failure and commit the outer transaction. Only
    // the batch should roll back; its first message and FTS row must not leak.
    peerDb.transaction(() => {
      const batch = [
        { ...message("savepointmarker"), turnIndex: 2 },
        { ...message("refused"), turnIndex: 3 },
      ];
      assert.throws(
        () => peer.appendMessages(session, batch, { messagePartsEnabled: false }),
        /fixture rejected message/,
      );
      peer.appendMessages(
        session,
        [{ ...message("after savepoint"), turnIndex: 2 }],
        { messagePartsEnabled: false },
      );
    }).immediate();
    assert.deepEqual(indexedMessages(peer), [
      [0, "seed"], [1, "after rollback"], [2, "after savepoint"],
    ]);
    assert.deepEqual(peerDb.prepare("SELECT rowid FROM lcm_messages_fts WHERE lcm_messages_fts MATCH ?")
      .all("savepointmarker"), []);
  });
});
