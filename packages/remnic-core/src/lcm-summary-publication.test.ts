import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseConfig } from "./config.js";
import type { SummarizeFn } from "./context-summary.js";
import { LcmArchive } from "./lcm/archive.js";
import { LcmDag } from "./lcm/dag.js";
import { LcmEngine } from "./lcm/engine.js";
import { ensureLcmStateDir, openLcmDatabase } from "./lcm/schema.js";
import { LcmSummarizer } from "./lcm/summarizer.js";
import type { BetterSqlite3Database } from "./runtime/better-sqlite.js";

const session = "chat:publication";
const discarded = "discardedmarker";
const fixture = { timeout: 5_000 };

async function withWriters(
  run: (db: BetterSqlite3Database, peer: BetterSqlite3Database, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-lcm-publication-"));
  try {
    await ensureLcmStateDir(dir);
    const db = openLcmDatabase(dir);
    try {
      const peer = openLcmDatabase(dir);
      try {
        peer.pragma("busy_timeout = 0");
        await run(db, peer, dir);
      } finally {
        peer.close();
      }
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function summarizer(db: BetterSqlite3Database, leafBatchSize: number, llm: SummarizeFn, maxDepth = 0) {
  return new LcmSummarizer(new LcmArchive(db), new LcmDag(db), llm, {
    leafBatchSize,
    rollupFanIn: 2,
    maxDepth,
    deterministicMaxTokens: 512,
    telemetryPrefilterEnabled: false,
  });
}

function append(db: BetterSqlite3Database, from: number, until: number, label = "archived") {
  const archive = new LcmArchive(db);
  for (let turn = from; turn < until; turn++) {
    archive.appendMessage(session, turn, "user", `${label} turn ${turn}`);
  }
}

function matches(db: BetterSqlite3Database, marker: string): unknown[] {
  return db.prepare("SELECT rowid FROM lcm_summaries_fts WHERE lcm_summaries_fts MATCH ?").all(marker);
}

async function whileSummaryPending(
  start: (summarize: SummarizeFn) => Promise<number>,
  interleave: () => Promise<void>,
): Promise<number> {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = start(async () => {
    started.resolve();
    await release.promise;
    return discarded;
  });
  try {
    await Promise.race([started.promise, pending.then(() => assert.fail("expected to reach generation"))]);
    await interleave();
  } finally {
    release.resolve();
    await pending;
  }
  return pending;
}

test("a stale leaf pass cannot duplicate coverage or skip the unclaimed part of its batch", fixture, async () => {
  await withWriters(async (db, peer) => {
    append(db, 0, 6);
    const winner = summarizer(peer, 2, async () => "currentleaf");
    const published = await whileSummaryPending(
      (llm) => summarizer(db, 3, llm).summarizeIncremental(session),
      async () => {
        assert.equal(await winner.summarizeIncremental(session, { maxLeafBatches: 1 }), 1);
      },
    );
    assert.equal(published, 0);
    assert.deepEqual(new LcmArchive(peer).getUnsummarizedMessages(session).map((row) => row.turn_index), [2, 3, 4, 5]);
    assert.equal(await winner.summarizeIncremental(session), 2);
    assert.deepEqual(new LcmDag(peer).getNodesAtDepth(session, 0).map((row) => [row.msg_start, row.msg_end]), [
      [0, 1], [2, 3], [4, 5],
    ]);
    assert.equal(matches(peer, "currentleaf").length, 3);
    assert.deepEqual(matches(peer, discarded), []);
  });
});

test("a stale roll-up cannot reparent a peer's children or leave a duplicate indexed summary", fixture, async () => {
  await withWriters(async (db, peer) => {
    append(db, 0, 2);
    await summarizer(db, 2, async () => "firstleaf").summarizeIncremental(session);
    append(db, 2, 4);
    const dag = new LcmDag(peer);
    const published = await whileSummaryPending(
      (llm) => {
        const summarize: SummarizeFn = (text, tokens, aggressive) => text.startsWith("[user]")
          ? Promise.resolve("secondleaf")
          : llm(text, tokens, aggressive);
        return summarizer(db, 2, summarize, 1).summarizeIncremental(session);
      },
      async () => {
        append(peer, 4, 6);
        const winner = summarizer(peer, 2, async () => "peerrollup", 1);
        assert.equal(await winner.summarizeIncremental(session), 2);
      },
    );
    assert.equal(published, 1, "only the non-overlapping leaf was published");
    const parents = dag.getNodesAtDepth(session, 1);
    assert.equal(parents.length, 1);
    assert.equal(parents[0]!.summary_text, "peerrollup");
    assert.deepEqual(dag.getChildren(parents[0]!.id).map((row) => [row.msg_start, row.msg_end]), [[0, 1], [2, 3]]);
    assert.deepEqual(dag.getOrphanNodesAtDepth(session, 0).map((row) => row.msg_start), [4]);
    assert.deepEqual(matches(peer, discarded), []);
  });
});

for (const mode of ["session", "all"] as const) {
  test(`LCM clear (${mode}) discards in-flight summaries even when turn indices are reused`, fixture, async () => {
    await withWriters(async (db, peer, dir) => {
      const engine = new LcmEngine(parseConfig({ memoryDir: dir, lcmEnabled: true }), async () => null);
      try {
        await engine.ensureInitialized();
        append(db, 0, 2, "previous");
        const published = await whileSummaryPending(
          (llm) => summarizer(db, 2, llm).summarizeIncremental(session),
          async () => {
            if (mode === "session") await engine.clearSession(session);
            else await engine.clearAll();
            assert.equal(new LcmArchive(peer).getMessageCount(session), 0);
            append(peer, 0, 2, "replacement");
          },
        );
        assert.equal(published, 0);
        assert.deepEqual(matches(peer, discarded), []);
        const replacement = summarizer(peer, 2, async () => "replacementsummarized");
        assert.equal(await replacement.summarizeIncremental(session), 1);
        assert.equal(matches(peer, "replacementsummarized").length, 1);
      } finally {
        engine.close();
      }
    });
  });

  test(`LCM clear (${mode}) rolls back summary and search deletion if archive deletion fails`, fixture, async () => {
    await withWriters(async (db, peer, dir) => {
      const engine = new LcmEngine(parseConfig({ memoryDir: dir, lcmEnabled: true }), async () => null);
      try {
        await engine.ensureInitialized();
        append(db, 0, 2);
        await summarizer(db, 2, async () => "persistedmarker").summarizeIncremental(session);
        peer.exec(`
          CREATE TRIGGER refuse_clear BEFORE DELETE ON lcm_messages
          BEGIN SELECT RAISE(ABORT, 'fixture blocks clear'); END;
        `);
        await assert.rejects(
          mode === "session" ? engine.clearSession(session) : engine.clearAll(),
          /fixture blocks clear/,
        );
        assert.equal(new LcmArchive(peer).getMessageCount(session), 2);
        assert.equal(new LcmDag(peer).getNodeCount(session), 1);
        assert.equal(matches(peer, "persistedmarker").length, 1);
      } finally {
        engine.close();
      }
    });
  });
}
