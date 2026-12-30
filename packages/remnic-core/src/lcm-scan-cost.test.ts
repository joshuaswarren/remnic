import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type Database from "better-sqlite3";

import { FIRST_SESSION_SQL, FOLLOWING_SESSION_SQL, LcmArchive, UNSUMMARIZED_TAIL_SQL } from "./lcm/archive.js";
import { LcmDag, ORPHAN_NODES_SQL } from "./lcm/dag.js";
import { ensureLcmStateDir, openLcmDatabase } from "./lcm/schema.js";

/**
 * Why these tests exist: LCM runs as synchronous SQLite on the Node main thread. On a 24 GB archive
 * (9.6M messages, 1.5M summary nodes) two statements froze the whole server for minutes after every
 * restart: the restart-resume scan joined every message row to a materialized subquery through an
 * automatic index (88 s measured with a warm cache), and the roll-up's orphan lookup read the full row
 * (summary text included) of EVERY node at a depth to find the few without a parent. A frozen loop cannot
 * accept connections, run a deadline timer or answer SIGTERM, so the watchdog restarted it into the
 * same scan. The result sets must not change; the cost shape must.
 */

/** The statement as it was before the fix, kept as the oracle for the equivalence test. */
const OLD_UNSUMMARIZED_SESSIONS_SQL = `
  SELECT m.session_id AS session_id
  FROM lcm_messages m
  LEFT JOIN (
    SELECT session_id, MAX(msg_end) AS last_end
    FROM lcm_summary_nodes
    WHERE depth = 0
    GROUP BY session_id
  ) leaves ON leaves.session_id = m.session_id
  WHERE m.turn_index > COALESCE(leaves.last_end, -1)
  GROUP BY m.session_id
  HAVING COUNT(*) >= ?
`;

interface DbContext {
  archive: LcmArchive;
  dag: LcmDag;
  db: Database.Database;
}

interface SessionRow {
  session_id: string;
}

interface PlanRow {
  detail: string;
}

interface NameRow {
  name: string;
}

interface ContentRow {
  content: string;
}

async function withDb<T>(fn: (ctx: DbContext) => T | Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lcm-scan-cost-"));
  try {
    await ensureLcmStateDir(dir);
    const db = openLcmDatabase(dir);
    try {
      return await fn({ archive: new LcmArchive(db), dag: new LcmDag(db), db });
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Small deterministic generator so a failure names its seed. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function seedScenario(db: Database.Database, seed: number): void {
  const rnd = lcg(seed);
  const insertMessage = db.prepare(
    "INSERT INTO lcm_messages (session_id, turn_index, role, content, token_count, created_at) VALUES (?, ?, 'user', 'x', 1, 't')",
  );
  const insertNode = db.prepare(
    "INSERT INTO lcm_summary_nodes (id, session_id, depth, parent_id, summary_text, token_count, msg_start, msg_end, created_at) VALUES (?, ?, ?, ?, 's', 1, ?, ?, 't')",
  );
  let nodeSeq = 0;
  for (let s = 0; s < 40; s++) {
    const session = `s${s}`;
    const turns = Math.floor(rnd() * 31); // 0..30 messages
    const gapped = rnd() < 0.2; // turn_index need not be dense
    const turnIndexes: number[] = [];
    let next = 0;
    for (let t = 0; t < turns; t++) {
      next += gapped && rnd() < 0.4 ? 2 : 1;
      turnIndexes.push(next);
      insertMessage.run(session, next);
    }
    const summaryDraw = rnd();
    if (summaryDraw < 0.3 || turns === 0) continue; // never summarized
    const end = turnIndexes[Math.floor(rnd() * turnIndexes.length)] ?? 0;
    // a leaf at depth 0 covering the head, sometimes several, and a depth-1 node that must not count
    insertNode.run(`n${nodeSeq++}`, session, 0, null, 0, Math.max(0, Math.floor(end / 2)));
    insertNode.run(`n${nodeSeq++}`, session, 0, null, Math.floor(end / 2) + 1, end);
    if (summaryDraw > 0.7) insertNode.run(`n${nodeSeq++}`, session, 1, null, 0, next + 5);
  }
}

test("resume scan returns exactly the sessions the old statement returned", async () => {
  for (const seed of [1, 2, 3, 7, 42, 99]) {
    await withDb(({ archive, db }) => {
      seedScenario(db, seed);
      for (const minTurns of [1, 2, 3, 8, 20, 0.5, 2.5, Number.POSITIVE_INFINITY, Number.NaN]) {
        const expected = // SAFETY: the statement selects one `session_id` column.
        (db.prepare(OLD_UNSUMMARIZED_SESSIONS_SQL).all(minTurns) as SessionRow[])
          .map((r) => r.session_id)
          .sort();
        const actual = archive.listSessionsWithUnsummarizedTurns(minTurns).slice().sort();
        assert.deepEqual(actual, expected, `seed=${seed} minTurns=${minTurns}`);
      }
    });
  }
});

test("resume scan with minTurns <= 0 still returns nothing", async () => {
  await withDb(({ archive, db }) => {
    seedScenario(db, 5);
    assert.deepEqual(archive.listSessionsWithUnsummarizedTurns(0), []);
    assert.deepEqual(archive.listSessionsWithUnsummarizedTurns(-3), []);
  });
});

test("resume scan plan never joins per message row and never reads table rows", async () => {
  await withDb(({ db }) => {
    const statements: Array<[string, unknown[]]> = [
      [FIRST_SESSION_SQL, []],
      [FOLLOWING_SESSION_SQL, ["s1"]],
      [UNSUMMARIZED_TAIL_SQL, ["s1", "s1", 8]],
    ];
    for (const [sql, bound] of statements) {
      const plan = // SAFETY: EXPLAIN QUERY PLAN rows carry a `detail` column.
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound) as PlanRow[]).map((r) => r.detail);
      const text = plan.join("\n");
      assert.doesNotMatch(text, /AUTOMATIC/, `an automatic index is built per statement run:\n${text}`);
      const reads = plan.filter((d) => /lcm_messages|lcm_summary_nodes/.test(d) && /^(SCAN|SEARCH)/.test(d));
      assert.ok(reads.length > 0, text);
      for (const line of reads) {
        assert.match(line, /^SEARCH .*COVERING INDEX/, `reads table rows or a whole index (cold reads on the event loop):\n${text}`);
      }
    }
  });
});

test("orphan lookup returns only parentless nodes at the depth, ordered by msg_start", async () => {
  await withDb(({ dag, db }) => {
    const insert = db.prepare(
      "INSERT INTO lcm_summary_nodes (id, session_id, depth, parent_id, summary_text, token_count, msg_start, msg_end, created_at) VALUES (?, ?, ?, ?, 'body', 1, ?, ?, 't')",
    );
    insert.run("p1", "a", 1, null, 0, 9);
    insert.run("l3", "a", 0, null, 20, 29);
    insert.run("l1", "a", 0, "p1", 0, 9); // has a parent: not an orphan
    insert.run("l2", "a", 0, null, 10, 19);
    insert.run("x1", "b", 0, null, 0, 9); // other session
    assert.deepEqual(dag.getOrphanNodesAtDepth("a", 0).map((n) => n.id), ["l2", "l3"]);
    assert.deepEqual(dag.getOrphanNodesAtDepth("a", 1).map((n) => n.id), ["p1"]);
    assert.deepEqual(dag.getOrphanNodesAtDepth("b", 0).map((n) => n.id), ["x1"]);
    assert.deepEqual(dag.getOrphanNodesAtDepth("zzz", 0), []);
  });
});

test("orphan lookup plan reads an index that holds only orphans", async () => {
  await withDb(({ db }) => {
    const plan = // SAFETY: EXPLAIN QUERY PLAN rows carry a `detail` column.
    (db.prepare(`EXPLAIN QUERY PLAN ${ORPHAN_NODES_SQL}`).all("a", 0) as PlanRow[]).map((r) => r.detail).join("\n");
    assert.match(plan, /idx_lcm_summary_orphans/, `orphans are found by reading every node at the depth:\n${plan}`);
  });
});

test("last leaf end per session is answered from an index without reading summary rows", async () => {
  await withDb(({ db }) => {
    // SAFETY: EXPLAIN QUERY PLAN rows carry a `detail` column.
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT MAX(msg_end) AS last_end FROM lcm_summary_nodes WHERE session_id = ? AND depth = 0").all("a") as PlanRow[])
      .map((r) => r.detail).join("\n");
    assert.match(plan, /COVERING INDEX/, plan);
  });
});

test("every LCM read behind recall and extraction seeks an index", async () => {
  await withDb(({ archive, dag, db }) => {
    for (let turn = 0; turn < 12; turn += 1) archive.appendMessage("chat:a", turn, "user", `deploy pipeline marker${turn} quokka`);
    const statements = new Set<string>();
    const prepare = db.prepare.bind(db);
    // SAFETY: records the SQL and forwards it unchanged, so the prepared statement keeps its type.
    db.prepare = ((sql: string) => {
      statements.add(sql);
      return prepare(sql);
    }) as typeof db.prepare;

    // Both searches return [] on a SQL error, so check that they found rows.
    for (const scope of [["chat:a", undefined], [undefined, "chat:"], [undefined, undefined]] as const) {
      assert.ok(archive.search("deploy pipeline", 5, scope[0], scope[1]).length > 0);
      assert.ok(archive.searchWithContent("deploy pipeline", 5, scope[0], 1000, scope[1]).length > 0);
    }
    archive.searchStructuredParts("src/deploy.ts", 5, "chat:a");
    archive.getMaxTurnIndex("chat:a");
    archive.getMessages("chat:a", 0, 5);
    archive.getUnsummarizedMessages("chat:a");
    archive.getUnsummarizedMessages("chat:a", 5);
    archive.countUnsummarizedMessages("chat:a");
    archive.listSessionsWithUnsummarizedTurns(1);
    archive.getMessageCount("chat:a");
    dag.getOrphanNodesAtDepth("chat:a", 0);
    dag.getNodesAtDepth("chat:a", 0);
    dag.getDeepestNodes("chat:a");
    dag.getMaxDepth("chat:a");
    dag.getCoveringNodes("chat:a", 0, 5);
    dag.getAllNodes("chat:a");
    dag.getNodeCount("chat:a");

    const searches = [...statements].filter((sql) => /lcm_messages_fts MATCH|lcm_message_parts p/.test(sql));
    assert.equal(searches.length, 7, "three scopes of each search, plus structured parts");
    // Compare against plain MATCH rather than hard-coding SQLite's virtual index flags.
    const matchOnly = prepare<[], PlanRow>(
      "EXPLAIN QUERY PLAN SELECT f.rowid FROM lcm_messages_fts f WHERE lcm_messages_fts MATCH 'deploy'",
    ).get();
    assert.ok(matchOnly);
    for (const sql of statements) {
      const unbound = Array.from(sql.matchAll(/\?/g), () => null);
      // SAFETY: EXPLAIN QUERY PLAN rows carry a `detail` column.
      const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...unbound) as PlanRow[]).map((r) => r.detail);
      const text = `${sql}\n${plan.join("\n")}`;
      assert.doesNotMatch(text, /AUTOMATIC/, text);
      if (sql.includes("lcm_messages_fts MATCH") && /m\.session_id (?:=|LIKE)/.test(sql)) {
        assert.equal(plan[0], matchOnly.detail, `FTS must not sort the archive before filtering sessions:\n${text}`);
      }
      // `INDEX n:M…` is an FTS5 MATCH lookup, and a subquery scan reads rows an inner SEARCH already found.
      const fullScans = plan.filter((d) => /^SCAN /.test(d) && !/VIRTUAL TABLE INDEX \d+:M|^SCAN \(subquery/.test(d));
      assert.deepEqual(fullScans, [], text);
    }
  });
});

test("an existing v3 database gains fallback_reason on upgrade", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lcm-fallback-reason-upgrade-"));
  try {
    await ensureLcmStateDir(dir);
    const first = openLcmDatabase(dir);
    first
      .prepare(
        "INSERT INTO lcm_summary_nodes (id, session_id, depth, parent_id, summary_text, token_count, msg_start, msg_end, escalation, created_at) VALUES ('n1', 's', 0, NULL, 'x', 1, 0, 1, 2, 't')",
      )
      .run();
    first.prepare("INSERT OR REPLACE INTO lcm_meta (key, value) VALUES ('schema_version', '3')").run();
    first.close();

    const second = openLcmDatabase(dir);
    try {
      // SAFETY: openLcmDatabase migration always sets schema_version meta row.
      const ver = second
        .prepare("SELECT value FROM lcm_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      assert.equal(ver.value, "4");
      // SAFETY: v3 fixture inserted exactly one node with id n1 before upgrade.
      const row = second
        .prepare("SELECT escalation, fallback_reason FROM lcm_summary_nodes WHERE id = 'n1'")
        .get() as { escalation: number; fallback_reason: string | null };
      assert.equal(row.escalation, 2);
      assert.equal(row.fallback_reason, null);
    } finally {
      second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an existing v2 database upgrades in place and keeps its rows", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lcm-scan-cost-upgrade-"));
  try {
    await ensureLcmStateDir(dir);
    const first = openLcmDatabase(dir);
    first.prepare("INSERT INTO lcm_messages (session_id, turn_index, role, content, token_count, created_at) VALUES ('k', 1, 'user', 'kept', 1, 't')").run();
    // Simulate a pre-fix database: drop the new indexes and set the old schema version.
    first.exec("DROP INDEX IF EXISTS idx_lcm_summary_orphans; DROP INDEX IF EXISTS idx_lcm_summary_leaf_end;");
    first.prepare("INSERT OR REPLACE INTO lcm_meta (key, value) VALUES ('schema_version', '2')").run();
    first.close();
    const second = openLcmDatabase(dir);
    try {
      const names = // SAFETY: one `name` column.
      (second.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as NameRow[]).map((r) => r.name);
      assert.ok(names.includes("idx_lcm_summary_orphans") && names.includes("idx_lcm_summary_leaf_end"), names.join(","));
      // SAFETY: one `content` column, row exists (inserted above).
      const kept = second.prepare("SELECT content FROM lcm_messages WHERE session_id='k'").get() as ContentRow;
      assert.equal(kept.content, "kept");
    } finally {
      second.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
