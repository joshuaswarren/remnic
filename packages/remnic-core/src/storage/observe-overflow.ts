import { randomUUID } from "node:crypto";
import { rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { log } from "../logger.js";
import { isErrnoCode } from "../utils/errno.js";
import { type HeldFileLockController, withHeldFileLock } from "../utils/serialize-mutations.js";
import { type BufferFileIo, bufferSessionFileName } from "./buffer-session-files.js";
import type { BufferTurn } from "../types.js";
import type { DrainClaimFile } from "./buffer-drain-claims.js";

// Bound both the working set per drain slot and the cost of adding a turn to
// an open segment. A single large turn stands alone; never truncate a capture.
const MAX_SEGMENT_TURNS = 64;
const MAX_SEGMENT_BYTES = 1_048_576;
const MAX_OPEN_TAILS = 128;
const PUBLICATION_LOCK = { staleMs: 120_000, maxWaitMs: 50 };

type Addition = { bufferKey: string; turn: BufferTurn };
type Tail = { key: string; count: number; bytes: number };

/** Pack contiguous turns without collecting a second copy of the backlog. */
function* segments(additions: readonly Addition[], limit: number) {
  let turns: BufferTurn[] = [];
  let session = "";
  let bytes = 0;
  for (const { bufferKey, turn } of additions) {
    const size = Buffer.byteLength(JSON.stringify(turn)) + 1;
    if (turns.length && (session !== bufferKey || turns.length >= limit || bytes + size > MAX_SEGMENT_BYTES)) {
      yield { session, turns, bytes, last: false };
      turns = [];
      bytes = 0;
    }
    session = bufferKey;
    turns.push(turn);
    bytes += size;
  }
  if (turns.length) yield { session, turns, bytes, last: true };
}

// Adoption must invalidate the rename source even if the writer paused after refresh.
export async function cancelObserveExtension(body: string): Promise<void> {
  await rm(`${body}.extend`, { force: true });
}

export async function replaceObserveTail(
  io: BufferFileIo, lock: HeldFileLockController, body: string, chunks: Iterable<string>,
): Promise<{ size: number; mtimeMs: number } | null> {
  if (!io.stage) return null;
  const staged = `${body}.extend`;
  try {
    await io.stage(staged, Array.from(chunks).join(""), body);
    const identity = await stat(staged);
    if (!await lock.refresh()) return null;
    await rename(staged, body);
    return identity;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return null;
    throw error;
  } finally {
    await unlink(staged).catch(() => {});
  }
}

async function modifiedAt(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

// Segment zero is written LAST. Its atomic installation proves the entire
// batch made it to disk. Recovery and rollback compete for the same staging file.
export async function observeBatchPending(dir: string, key: string): Promise<boolean> {
  const batch = /^observe-overflow:([a-f0-9-]{36}):\d+$/.exec(key)?.[1];
  if (!batch) return false;
  const prefix = path.join(dir, batch);
  const marker = `${prefix}.pending`;
  const staging = `${prefix}.staging`;
  const aborted = `${prefix}.aborted`;
  const heartbeat = await modifiedAt(marker);
  if (heartbeat !== undefined && Date.now() - heartbeat < PUBLICATION_LOCK.staleMs) return true;
  const started = await modifiedAt(staging);
  if (await modifiedAt(aborted) !== undefined) return true;
  if (started === undefined && heartbeat === undefined) return false;
  if (started !== undefined) {
    if (heartbeat === undefined && Date.now() - started < PUBLICATION_LOCK.staleMs) return true;
    const last = path.join(dir, bufferSessionFileName(`observe-overflow:${batch}:0`));
    if (await modifiedAt(last) === undefined) return true;
  }
  return withHeldFileLock(marker, PUBLICATION_LOCK, async (acquired) => {
    if (!acquired) return true;
    if (started !== undefined) await rm(staging, { force: true });
    return await modifiedAt(aborted) !== undefined;
  });
}

async function publishBatch(
  dir: string,
  additions: readonly Addition[],
  limit: number,
  create: (claim: DrainClaimFile) => Promise<void>,
): Promise<void> {
  const batch = randomUUID();
  const marker = path.join(dir, `${batch}.pending`);
  const staging = path.join(dir, `${batch}.staging`);
  const aborted = path.join(dir, `${batch}.aborted`);
  await withHeldFileLock(marker, PUBLICATION_LOCK, async (acquired, lock) => {
    if (!acquired) throw new Error("cannot stage observe overflow batch");
    await writeFile(staging, "", { flag: "wx" });
    let count = 0;
    try {
      for (const { session, turns, last } of segments(additions, limit)) {
        await create({
          key: `observe-overflow:${batch}:${last ? 0 : ++count}`,
          overflowSessionKey: session,
          entry: { turns, extractionCount: 0, lastExtractionAt: null },
          claimedAt: new Date().toISOString(),
        });
      }
      if (!await lock.refresh()) throw new Error("lost observe overflow publication lock");
      await unlink(staging);
    } catch (error) {
      try {
        await rename(staging, aborted);
      } catch (failure) {
        // Recovery already published the last segment. Never erase a worker's claim.
        if (isErrnoCode(failure, "ENOENT") && await modifiedAt(aborted) === undefined) return;
        throw failure;
      }
      try {
        for (let i = 0; i <= count; i++) {
          const body = path.join(dir, bufferSessionFileName(`observe-overflow:${batch}:${i}`));
          await rm(body, { force: true });
          await rm(`${body}.count`, { force: true });
        }
        await unlink(aborted);
      } catch (cleanupError) {
        log.warn(`observe overflow: batch ${batch} remains fenced after rollback failed: ${String(cleanupError)}`);
      }
      throw error;
    }
  });
}

/**
 * Overflow is born as unleased, independently drainable claims, not more
 * session files (which would all reload into SmartBuffer on restart). The
 * only resident state is a bounded hint for packing successive tiny observes.
 * Losing a hint on restart/eviction merely starts another segment.
 */
export class ObserveOverflow {
  private readonly tails = new Map<string, Tail>();

  async spill(
    additions: readonly Addition[],
    maxTurns: number,
    create: (claim: DrainClaimFile) => Promise<void>,
    extend: (tail: Tail, session: string, turns: BufferTurn[]) => Promise<boolean>,
    dir: string,
  ): Promise<void> {
    const limit = Math.min(maxTurns, MAX_SEGMENT_TURNS);
    const first = segments(additions, limit).next();
    if (first.done) return;
    const { session, turns, bytes } = first.value;
    // A multi-part batch cannot extend any previously visible tail.
    if (turns.length !== additions.length) return publishBatch(dir, additions, limit, create);
    const tail = this.tails.get(session);
    this.tails.delete(session);
    let next: Tail;
    if (tail && tail.count + turns.length <= limit && tail.bytes + bytes <= MAX_SEGMENT_BYTES &&
        await extend(tail, session, turns)) {
      next = { key: tail.key, count: tail.count + turns.length, bytes: tail.bytes + bytes };
    } else {
      // A fresh physical key keeps the live entry, its lease and its
      // tombstones completely independent of this batch of occurrences.
      const key = `observe-overflow:${randomUUID()}`;
      await create({
        key,
        overflowSessionKey: session,
        entry: { turns, extractionCount: 0, lastExtractionAt: null },
        claimedAt: new Date().toISOString(),
      });
      next = { key, count: turns.length, bytes };
    }
    if (next.count >= limit || next.bytes >= MAX_SEGMENT_BYTES) return;
    this.tails.set(session, next);
    if (this.tails.size > MAX_OPEN_TAILS) {
      const oldest = this.tails.keys().next();
      if (!oldest.done) this.tails.delete(oldest.value);
    }
  }
}
