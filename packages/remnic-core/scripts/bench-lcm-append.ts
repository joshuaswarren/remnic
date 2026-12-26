/**
 * LCM ingest append benchmark.
 *
 * Both arms write N messages into a fresh archive the way the ingest drain
 * does:
 *
 *   - `reused`: `LcmArchive.appendMessages` — one transaction wrapping N
 *     messages whose message / FTS / part inserts are prepared once per
 *     archive instance and reused.
 *
 *   - `prepared-per-message`: the previous appendMessage loop verbatim —
 *     `db.prepare` for the message insert and the FTS insert on every
 *     message inside the batch transaction.
 *
 * A third arm, `singles`, times N standalone `appendMessage` calls: the
 * message + FTS rows now commit once per call instead of as two autocommit
 * writes, on top of the shared prepared statements.
 *
 * Usage: tsx packages/remnic-core/scripts/bench-lcm-append.ts
 *        [--msgs=N] [--reps=N] [--label=NAME]
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import {
  INSERT_MESSAGE_FTS_SQL,
  INSERT_MESSAGE_SQL,
  LcmArchive,
  estimateTokens,
} from "../src/lcm/archive.js";
import { applyLcmSchema } from "../src/lcm/schema.js";
import { type BetterSqlite3Database, openBetterSqlite3 } from "../src/runtime/better-sqlite.js";

interface Options {
  msgs: number;
  reps: number;
  label: string;
}

function positiveInt(name: string, value: string | undefined, max: number): number {
  if (value === undefined || value === "") throw new Error(`--${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}, got "${value}"`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { msgs: 2_000, reps: 5, label: "run" };
  for (const arg of argv) {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    const value = rest.join("=");
    if (key === "msgs") options.msgs = positiveInt(key, value, 1_000_000);
    else if (key === "reps") options.reps = positiveInt(key, value, 100);
    else if (key === "label") {
      if (value === "") throw new Error("--label needs a value");
      options.label = value;
    } else throw new Error(`unknown option --${key}`);
  }
  return options;
}

function now(): bigint {
  return process.hrtime.bigint();
}

function msSince(start: bigint): number {
  return Number(now() - start) / 1e6;
}

interface Fixture {
  dir: string;
  db: BetterSqlite3Database;
  archive: LcmArchive;
}

async function freshArchive(dir: string, name: string): Promise<Fixture> {
  const db = openBetterSqlite3(path.join(dir, `${name}.sqlite`));
  applyLcmSchema(db);
  return { dir, db, archive: new LcmArchive(db) };
}

const CONTENT =
  "The release pipeline now waits for the recall latency gate before it promotes a candidate build. " +
  "If the p95 regresses two windows in a row, the pipeline pins the last green build and pages the on-call.";

function makeMessages(count: number, session: string, baseTurn: number) {
  return Array.from({ length: count }, (_, i) => ({
    turnIndex: baseTurn + i,
    role: i % 2 === 0 ? "user" : "assistant",
    content: `${CONTENT} [${session} turn ${baseTurn + i}]`,
  }));
}

/** The appendMessages loop as it ran before: two db.prepare calls per message. */
function appendBatchPreparedPerMessage(
  db: BetterSqlite3Database,
  sessionId: string,
  messages: ReturnType<typeof makeMessages>,
): void {
  db.transaction(() => {
    for (const msg of messages) {
      const tokenCount = estimateTokens(msg.content);
      const now = new Date().toISOString();
      const result = db
        .prepare(INSERT_MESSAGE_SQL)
        .run(sessionId, msg.turnIndex, msg.role, msg.content, tokenCount, now, null);
      db.prepare(INSERT_MESSAGE_FTS_SQL).run(Number(result.lastInsertRowid), msg.content);
    }
  })();
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-bench-lcm-append-"));
  try {
    const batch = await freshArchive(dir, "batch");
    const batchOld = await freshArchive(dir, "batch-old");
    const singles = await freshArchive(dir, "singles");
    const messages = makeMessages(options.msgs, "bench", 0);

    interface ArmTimes {
      reused: number[];
      preparedPerMessage: number[];
      singles: number[];
    }
    const times: ArmTimes = { reused: [], preparedPerMessage: [], singles: [] };
    for (let rep = 0; rep < options.reps; rep += 1) {
      const session = `r${rep}`;

      let start = now();
      batch.archive.appendMessages(session, messages, { messagePartsEnabled: false });
      times.reused.push(msSince(start));

      start = now();
      appendBatchPreparedPerMessage(batchOld.db, session, messages);
      times.preparedPerMessage.push(msSince(start));

      start = now();
      for (const msg of messages) {
        singles.archive.appendMessage(session, msg.turnIndex, msg.role, msg.content);
      }
      times.singles.push(msSince(start));
    }

    const median = (xs: number[]): number => {
      const sorted = [...xs].sort((a, b) => a - b);
      // SAFETY: reps >= 1 by positiveInt, so sorted is non-empty.
      return sorted[Math.floor(sorted.length / 2)]!;
    };
    const report = {
      label: options.label,
      msgs_per_rep: options.msgs,
      reps: options.reps,
      ms_median: {
        reused_prepared_statements: Number(median(times.reused).toFixed(3)),
        prepared_per_message: Number(median(times.preparedPerMessage).toFixed(3)),
        reused_single_appends: Number(median(times.singles).toFixed(3)),
      },
      speedup_batch: Number((median(times.preparedPerMessage) / median(times.reused)).toFixed(2)),
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
