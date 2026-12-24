/**
 * recall-stress-foreign-process.ts — the second process of the recall
 * concurrency stress fixture (`recall-stress-fixture.ts`).
 *
 * A memory store is shared: a CLI command, a connector or a second server can
 * write to it while the daemon answers recalls. Lock contention and
 * cross-process cache invalidation only show up when the writer is a real
 * second process, so the fixture forks this module and tells it which actor to
 * run:
 *
 * - `projection_writer` opens the live memory projection, holds a write
 *   transaction for `holdMs`, commits and closes, like the in-place path and
 *   entity-reference updates do, but with a commit that stalls (a slow fsync,
 *   a large batched rewrite). `BEGIN EXCLUSIVE` keeps readers out for the
 *   whole hold under a rollback journal; under WAL they keep their snapshot.
 * - `store_writer` writes memories through the sealed write path, and every
 *   `ruleEvery`-th write is a rule with a new source memory: a rule source
 *   that the projection does not list yet.
 *
 * Every cycle is reported to the parent with wall-clock start and end times, so
 * a slow recall can be matched to the write it overlapped.
 */

import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { getMemoryProjectionPath } from "../memory-projection-store.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import { StorageManager } from "../storage.js";
import { composeMemoryEnvelope } from "../write-envelope.js";

/** argv marker: the module runs its command loop only when forked with it. */
export const RECALL_STRESS_FOREIGN_FLAG = "--recall-stress-foreign-process";

export type ForeignActor = "projection_writer" | "store_writer";

export type ForeignCommand =
  | { type: "start"; actor: "projection_writer"; memoryDir: string; holdMs: number; gapMs: number }
  | { type: "start"; actor: "store_writer"; memoryDir: string; intervalMs: number; ruleEvery: number }
  | { type: "stop" };

export type ForeignMessage =
  | { type: "ready" }
  | { type: "event"; actor: ForeignActor; startEpochMs: number; endEpochMs: number; failed?: string }
  | { type: "stopped" };

const epochMs = (): number => performance.timeOrigin + performance.now();

function send(message: ForeignMessage): void {
  process.send?.(message);
}

let running = false;
let loops: Promise<void>[] = [];
// Process-wide, so content stays unique across legs and nothing is deduplicated.
let written = 0;

async function runCycles(actor: ForeignActor, pauseMs: number, cycle: () => Promise<void>): Promise<void> {
  while (running) {
    const startEpochMs = epochMs();
    try {
      await cycle();
      send({ type: "event", actor, startEpochMs, endEpochMs: epochMs() });
    } catch (error) {
      const failed = error instanceof Error ? error.message : String(error);
      send({ type: "event", actor, startEpochMs, endEpochMs: epochMs(), failed });
    }
    await sleep(pauseMs);
  }
}

function projectionWriter(memoryDir: string, holdMs: number, gapMs: number): Promise<void> {
  const dbPath = getMemoryProjectionPath(memoryDir);
  return runCycles("projection_writer", gapMs, async () => {
    // Open and close per cycle, like the product's own writers: a maintenance
    // rebuild replaces the file, and a long-lived handle would keep writing to
    // the replaced one.
    const db = openBetterSqlite3(dbPath, { fileMustExist: true });
    try {
      db.exec("BEGIN EXCLUSIVE");
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)")
        .run("recallStressWriterAt", String(Date.now()));
      await sleep(holdMs);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  });
}

function storeWriter(memoryDir: string, intervalMs: number, ruleEvery: number): Promise<void> {
  const storage = new StorageManager(memoryDir);
  return runCycles("store_writer", intervalMs, async () => {
    written += 1;
    const tag = `${process.pid}-${written}`;
    if (ruleEvery > 0 && written % ruleEvery === 0) {
      const source = await storage.writeSealedMemory(
        composeMemoryEnvelope(
          { category: "fact", content: `Foreign episode ${tag}: the Topic${written} rollout waited for a second sign-off.` },
          { source: "recall-stress-foreign" },
        ),
        { memoryKind: "episode" },
      );
      await storage.writeSealedMemory(
        composeMemoryEnvelope(
          { category: "rule", content: `IF the Topic${written} rollout is pending THEN wait for a second sign-off on ${tag}.` },
          { source: "semantic-rule-promotion" },
        ),
        { memoryKind: "note", sourceMemoryId: source.id },
      );
      return;
    }
    await storage.writeSealedMemory(composeMemoryEnvelope(
      { category: "fact", content: `Foreign note ${tag}: Topic${written} keeps a separate changelog.` },
      { source: "recall-stress-foreign" },
    ));
  });
}

function handle(command: ForeignCommand): void {
  if (command.type === "stop") {
    running = false;
    const settling = loops;
    loops = [];
    void Promise.allSettled(settling).then(() => send({ type: "stopped" }));
    return;
  }
  running = true;
  loops.push(
    command.actor === "projection_writer"
      ? projectionWriter(command.memoryDir, command.holdMs, command.gapMs)
      : storeWriter(command.memoryDir, command.intervalMs, command.ruleEvery),
  );
}

if (process.argv.includes(RECALL_STRESS_FOREIGN_FLAG) && process.send) {
  // SAFETY: the only sender is the fixture, which posts ForeignCommand values.
  process.on("message", (message) => handle(message as ForeignCommand));
  process.on("disconnect", () => process.exit(0));
  send({ type: "ready" });
}
