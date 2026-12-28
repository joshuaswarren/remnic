import { randomUUID } from "node:crypto";
import { link, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { z } from "zod";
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

/** Only the local host can prove the owner exited. */
export function isOwnerAlive(owner: { host: string; pid: number }): boolean {
  if (owner.host !== hostname() || !Number.isInteger(owner.pid) || owner.pid <= 0) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return !isErrnoCode(error, "ESRCH");
  }
}

const receiptSchema = z.object({
  batch: z.uuid(),
  turns: z.number().int().positive(),
  publisher: z.object({ host: z.string(), pid: z.number().int().positive() }).optional(),
  receipt: z.string().regex(/^s-[a-f0-9]{64}\.json\.spill$/).optional(),
});

async function readRecord(file: string) {
  try {
    const raw = await readFile(file, "utf8");
    return raw ? receiptSchema.parse(JSON.parse(raw)) : undefined;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function forgetReceipt(file: string, batch: string): Promise<void> {
  if ((await readRecord(file))?.batch === batch) await rm(file, { force: true });
}

/** Rollback starts only after the publisher stops writing.
 * Remove the contiguous prefix backwards so a crash always leaves a discoverable prefix. */
async function finishRollback(dir: string, batch: string): Promise<void> {
  const aborted = path.join(dir, `${batch}.aborted`);
  const record = await readRecord(aborted);
  if (record?.batch !== batch) return;
  const body = (i: number) => path.join(dir, bufferSessionFileName(`observe-overflow:${batch}:${i}`));
  let last = 0;
  while (last + 1 < record.turns && await modifiedAt(body(last + 1)) !== undefined) last++;
  for (let i = last; i >= 0; i--) {
    await rm(`${body(i)}.count`, { force: true });
    await rm(body(i), { force: true });
  }
  if (record.receipt) await forgetReceipt(path.join(dir, record.receipt), batch);
  await rm(aborted, { force: true });
}

export async function resumeObserveRollbacks(dir: string, names: readonly string[]): Promise<void> {
  for (const name of names) {
    if (!name.endsWith(".aborted")) continue;
    const batch = name.slice(0, -".aborted".length);
    if (!z.uuid().safeParse(batch).success) continue;
    try {
      await withHeldFileLock(path.join(dir, `${batch}.pending`), PUBLICATION_LOCK, async (held) => {
        if (held) await finishRollback(dir, batch);
      });
    } catch (error) {
      log.warn(`observe overflow: batch ${batch} remains fenced after rollback failed: ${String(error)}`);
    }
  }
}

/** A scoped key must survive both claim retirement and a failed or deferred ring save.
 * The link points to the batch marker before any claim is written. Only a published
 * batch counts. No client key, session name or turn content goes in this file. */
export class SpillReceipt {
  readonly file: string;
  private batch?: string;

  constructor(private readonly dir: string, key: string) {
    this.file = path.join(dir, `${bufferSessionFileName(key)}.spill`);
  }

  async reserve(staging: string, batch: string): Promise<void> {
    await link(staging, this.file);
    this.batch = batch;
  }

  async recover(): Promise<number | undefined> {
    const record = await readRecord(this.file);
    if (!record) return undefined;
    const { batch, turns } = record;
    this.batch = batch;
    const key = `observe-overflow:${batch}:0`;
    // Rollback can remove both fences after the first read. Recheck ownership under the publisher lock.
    const marker = path.join(this.dir, `${batch}.pending`);
    const acquired = await withHeldFileLock(marker, PUBLICATION_LOCK, async (held) => {
      if (!held || (await readRecord(this.file))?.batch !== batch) return false;
      const staging = path.join(this.dir, `${batch}.staging`);
      const aborted = path.join(this.dir, `${batch}.aborted`);
      if (await modifiedAt(aborted) !== undefined) {
        await finishRollback(this.dir, batch);
        await this.forget();
        return undefined;
      }
      if (await modifiedAt(staging) === undefined) return true;
      if (await modifiedAt(path.join(this.dir, bufferSessionFileName(key))) !== undefined) {
        await unlink(staging);
        return true;
      }
      if (!record.publisher || isOwnerAlive(record.publisher)) return false;
      await rename(staging, aborted);
      await finishRollback(this.dir, batch);
      return undefined;
    });
    if (acquired === false) throw new Error("observe publication still in progress; retry admission");
    return acquired ? turns : undefined;
  }

  async forget(): Promise<void> {
    if (this.batch) await forgetReceipt(this.file, this.batch);
  }
}

async function publishBatch(
  dir: string,
  additions: readonly Addition[],
  limit: number,
  create: (claim: DrainClaimFile) => Promise<void>,
  receipt?: SpillReceipt,
): Promise<void> {
  const batch = randomUUID();
  const marker = path.join(dir, `${batch}.pending`);
  const staging = path.join(dir, `${batch}.staging`);
  const aborted = path.join(dir, `${batch}.aborted`);
  await withHeldFileLock(marker, PUBLICATION_LOCK, async (acquired, lock) => {
    if (!acquired) throw new Error("cannot stage observe overflow batch");
    const record = {
      batch, turns: additions.length,
      publisher: { host: hostname(), pid: process.pid },
      receipt: receipt ? path.basename(receipt.file) : undefined,
    };
    await writeFile(staging, JSON.stringify(record), { flag: "wx" });
    let count = 0;
    try {
      await receipt?.reserve(staging, batch);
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
        await finishRollback(dir, batch);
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
    receipt?: SpillReceipt,
  ): Promise<void> {
    const limit = Math.min(maxTurns, MAX_SEGMENT_TURNS);
    if (receipt && additions.length) return publishBatch(dir, additions, limit, create, receipt);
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
