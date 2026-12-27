/**
 * Durable drain claims for the extraction buffer (`remnic buffer drain`).
 *
 * A claim is the atomic handover of one session's buffered turns from the
 * live buffer (daemon or CLI process) to a drain worker, so extraction can
 * run out of process without a live buffer owner resurrecting or losing the
 * turns. Files under `<stateDir>/buffer/drain/`:
 *
 * Each `s-<sha256(key)>.json` stores the unextracted entry. A session
 * rename or an observe spill creates the body. A `.lease.json` sidecar
 * identifies the worker. The `.count` cache is valid only while body size
 * and mtime match. An overflow extension uses `.extend` until publication.
 * A `.staging` batch needs its final body to recover. `.aborted` never publishes.
 *
 * A hand-in appends a newline-prefixed `{ id, key, ...entry }` record to
 * `.inbox.jsonl`. Readers fold those records over the body. Compaction,
 * drain progress and ack persist the folded IDs before removing the inbox,
 * so a crash cannot replay them. An incomplete last line is unacknowledged.
 * Stream the inbox one line at a time: it can exceed V8's string limit.
 *
 * Rolling back to a build that predates the inbox: run `foldAllInboxes()` (CLI:
 * `remnic buffer drain --fold-inboxes`) first; that build never reads an inbox.
 *
 * Invariants (see the buffer-drain PR for the full protocol):
 *   - At every instant the claim (body plus unfolded inbox) holds exactly the
 *     turns whose extraction is not durably finished, so a kill at any point
 *     loses nothing and the next run resumes.
 *   - A live buffer owner that must persist a claimed session hands its
 *     in-memory entry INTO the claim (identity-aware, occurrence-preserving
 *     merge) instead of writing a session file — it can never resurrect
 *     turns the drain already finished.
 *   - Claims are idempotent: re-claiming, double-draining, and two
 *     concurrent drainers are all safe (per-key mutation lock + exclusive
 *     lease; the lock also fences lease takeover and progress writes).
 *
 * All content reads/writes go through the storage's secure file I/O
 * (`BufferFileIo`); only lease/existence checks and the count summary touch
 * raw paths, and claim rewrites and inbox appends serialize on a cross-process
 * held file lock.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { bufferSessionFileName, type BufferFileIo } from "./buffer-session-files.js";
import { HandInMemo } from "./buffer-drain-handin-memo.js";
import { cancelObserveExtension, ObserveOverflow, observeBatchPending, replaceObserveTail, resumeObserveRollbacks, SpillReceipt } from "./observe-overflow.js";
import { INBOX_LISTING_PARSE_LIMIT, INBOX_SUFFIX, INBOX_UNREADABLE_BYTES, readInboxRecords, type InboxRecord } from "./buffer-drain-inbox.js";
import { CLAIM_BODY_WRITE_BOUND_BYTES, DRAIN_BODY_WRITE_BOUND_BYTES, boundedClaimBody, compactPastBound, computeDrainProgress, foldRecords, remainderOutsideInbox, serializeClaimBody, sweepDrainedRecords } from "./buffer-drain-body.js";
import { readDrainClaimTotals, type DrainClaimTotals } from "./drain-claim-totals.js";
import { bufferTurnDigest, subtractBufferTurns, subtractBufferTurnsByMarkers, type DrainedTurnSets, type DrainTombstone } from "../buffer-turn-helpers.js";
import { log } from "../logger.js";
import { isErrnoCode } from "../utils/errno.js";
import { withHeldFileLock } from "../utils/serialize-mutations.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

/** Result of persisting one session's entry. */
export interface BufferSessionSaveOutcome {
  /** "saved": the session file holds the entry. "handed_over": the entry moved into a drain claim. */
  status: "saved" | "handed_over";
  /** Tombstoned turn identities by their original active/retained list. */
  drainedTurns?: DrainedTurnSets;
}

export interface DrainLease {
  /** Unique fencing token for one scheduler/process identity; never reuse it after restart. */
  ownerId: string;
  pid: number;
  /** Host the owner runs on: a takeover may only judge liveness on that host. */
  host: string;
  acquiredAt: string;
  heartbeatAt: string;
  leaseMs: number;
}

export interface DrainClaimFile {
  key: string;
  /** Only for disk-only observe segments: logical session, distinct from the claim's lease key. */
  overflowSessionKey?: string;
  entry: BufferEntryState;
  claimedAt: string;
  /**
   * Turns the drain already extracted, as identity-digest markers. Non-empty
   * means the session was drained and the claim is a TOMBSTONE: a live
   * buffer owner subtracts these from its (possibly stale) copy instead of
   * writing them back, so drained turns can never be resurrected. Markers
   * (digest + count) keep tombstone history far below the readable body
   * bound even for claims with hundreds of MB of turns.
   */
  drained?: DrainTombstone[];
  /** Same tombstone for turns the drain extracted from `retainedTurns`. */
  drainedRetained?: DrainTombstone[];
  /**
   * Pending turns whose only copy sits in the other list than the one they
   * were claimed into (active to retained or back). When such a turn is
   * extracted, its tombstone goes to BOTH lists: a live owner still holds
   * the stale copy in the list the turn started in.
   */
  movedTurns?: BufferTurn[];
  /**
   * Ids of the inbox records the latest compaction folded into this body. The
   * inbox file is deleted AFTER the body write, so a kill in between leaves
   * records that are already in the body; readers skip exactly these ids.
   */
  foldedRecords?: string[];
}

/** A claim's turn counts, cached beside the body so listings never parse it. */
interface ClaimSummary {
  key: string;
  /** Identity of the body the counts describe; any rewrite invalidates them. */
  size: number;
  mtimeMs: number;
  pending: number;
  drained: number;
  /**
   * Oldest pending turn timestamp (ISO) across active + retained turns.
   * Absent in pre-#3442 sidecars; readers must treat that as "unknown", not
   * "fresh" (issue #3442: an invisible backlog must not hide behind a
   * missing field).
   */
  oldestTurnAt?: string;
}

export type ClaimFromSessionOutcome = "claimed" | "empty" | "already_claimed";
export type AdoptOutcome = "adopted" | "busy";
export type AckOutcome = "acked" | "not_empty" | "busy";

export interface DrainClaimListing {
  key: string;
  turnCount: number;
  leased: boolean;
  leaseExpired: boolean;
}

/** Lock while a claim is read-modify-written; released on settle. */
const CLAIM_LOCK_STALE_MS = 120_000;
const CLAIM_LOCK_MAX_WAIT_MS = 120_000;

function emptyEntry(): BufferEntryState {
  return { turns: [], lastExtractionAt: null, extractionCount: 0 };
}

/**
 * Is the lease owner still running? Only decidable on the owner's host; a
 * lease from another host counts as alive (its expiry decides).
 */
function isOwnerAlive(lease: DrainLease): boolean {
  if (lease.host !== hostname()) return true;
  if (!Number.isInteger(lease.pid) || lease.pid <= 0) return true;
  try {
    process.kill(lease.pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    // SAFETY: the value comes from this module's own write path; the shape is checked above.
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isLeaseExpired(lease: DrainLease, now = Date.now()): boolean {
  const heartbeat = Date.parse(lease.heartbeatAt);
  return !Number.isFinite(heartbeat) || now - heartbeat > lease.leaseMs;
}

// Legacy claims parse their turn arrays as unknown. Never count a malformed
// element as evidence that a live copy can be forgotten.
const coverageTurnSchema = z.object({ role: z.string(), content: z.string(), timestamp: z.string() });

const claimBodySchema = z.object({
  key: z.string().min(1),
  overflowSessionKey: z.string().min(1).optional(),
  entry: z.object({
    turns: z.array(z.unknown()),
    retainedTurns: z.array(z.unknown()).optional(),
    lastExtractionAt: z.string().nullable().optional(),
    extractionCount: z.number().optional(),
  }).optional(),
  turns: z.array(z.unknown()).optional(),
  retainedTurns: z.array(z.unknown()).optional(),
  lastExtractionAt: z.string().nullable().optional(),
  extractionCount: z.number().optional(),
  claimedAt: z.string().optional(),
  drained: z.array(z.unknown()).optional(),
  drainedRetained: z.array(z.unknown()).optional(),
  movedTurns: z.array(z.unknown()).optional(),
  foldedRecords: z.array(z.string()).optional(),
});

function parseBody(raw: string): DrainClaimFile | null {
  let body: z.infer<typeof claimBodySchema>;
  try {
    body = claimBodySchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  // Two on-disk shapes, one format: a claim born from rename keeps the flat
  // session-file shape ({key, turns, ...}) until its first rewrite, which
  // nests under `entry`. Accept both.
  const source = body.entry && Array.isArray(body.entry.turns) ? body.entry : body;
  if (!Array.isArray(source.turns)) return null;
  const entry = emptyEntry();
  // SAFETY: the schema parsed these as an array of unknown; the claim file
  // is written only by this module (BufferSessionFiles.save), so the entries
  // are BufferTurn values.
  // SAFETY: the claim file is written only by this module, so the parsed
  // turn arrays hold BufferTurn values.
  // SAFETY: the value comes from this module's own write path; the shape is checked above.
  entry.turns = source.turns as BufferTurn[];
  if (source.retainedTurns) {
    // SAFETY: same boundary as the turns above (this module writes the file).
    entry.retainedTurns = source.retainedTurns as BufferTurn[];
  }
  entry.lastExtractionAt = source.lastExtractionAt ?? null;
  entry.extractionCount = Number.isFinite(source.extractionCount) ? Number(source.extractionCount) : 0;
  const claim: DrainClaimFile = {
    key: body.key,
    entry,
    claimedAt: body.claimedAt ?? new Date().toISOString(),
  };
  if (body.overflowSessionKey !== undefined) claim.overflowSessionKey = body.overflowSessionKey;
  if (Array.isArray(body.drained)) {
    // SAFETY: same boundary as the turns above (this module writes the file);
    // builds before tombstone markers stored full turns here.
    claim.drained = normalizeTombstones(body.drained as (DrainTombstone | BufferTurn)[]);
  }
  if (Array.isArray(body.drainedRetained)) {
    // SAFETY: same boundary as the turns above (this module writes the file).
    claim.drainedRetained = normalizeTombstones(body.drainedRetained as (DrainTombstone | BufferTurn)[]);
  }
  if (Array.isArray(body.movedTurns)) {
    // SAFETY: same boundary as the turns above (this module writes the file).
    claim.movedTurns = body.movedTurns as BufferTurn[];
  }
  if (body.foldedRecords) claim.foldedRecords = body.foldedRecords;
  return claim;
}

/** Turn-shaped tombstones from builds before digest markers become one marker each. */
function normalizeTombstones(entries: readonly (DrainTombstone | BufferTurn)[]): DrainTombstone[] {
  return entries.map((entry) => ("role" in entry ? { g: bufferTurnDigest(entry), n: 1 } : entry));
}

function pendingTurns(entry: BufferEntryState): number {
  return entry.turns.length + (entry.retainedTurns?.length ?? 0);
}

/** Oldest ISO timestamp among `turns`; undefined when none parses (counts stay authoritative regardless). */
function oldestTurnTimestamp(turns: readonly BufferTurn[]): string | undefined {
  let oldest: string | undefined;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const turn of turns) {
    const parsed = Date.parse(turn.timestamp);
    if (!Number.isFinite(parsed) || parsed >= oldestMs) continue;
    oldestMs = parsed;
    oldest = turn.timestamp;
  }
  return oldest;
}

const summarySchema = z.object({
  key: z.string().min(1),
  size: z.number(),
  mtimeMs: z.number(),
  pending: z.number(),
  drained: z.number(),
  oldestTurnAt: z.string().optional(),
});

const leaseSchema = z.object({
  ownerId: z.string().min(1),
  pid: z.number().optional(),
  host: z.string().optional(),
  acquiredAt: z.string().optional(),
  heartbeatAt: z.string(),
  leaseMs: z.number(),
});

function parseLease(raw: string): DrainLease | null {
  let lease: z.infer<typeof leaseSchema>;
  try {
    lease = leaseSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  return {
    ownerId: lease.ownerId,
    pid: lease.pid ?? 0,
    host: lease.host ?? "",
    acquiredAt: lease.acquiredAt ?? lease.heartbeatAt,
    heartbeatAt: lease.heartbeatAt,
    leaseMs: lease.leaseMs,
  };
}
function leaseBelongsToProcess(lease: DrainLease | null, ownerId: string): boolean {
  return lease !== null && lease.ownerId === ownerId && lease.pid === process.pid && lease.host === hostname();
}


/** Cached turn counts beside a claim body (see `ClaimSummary`). */
const COUNT_SUFFIX = ".count";
/**
 * A hand-in compacts (folds) the inbox into the claim body once it grows past
 * this, so no inbox can approach V8's string limit again: the fold runs under
 * the claim lock we already hold, the body rewrite is the same one the
 * drainer's progress write does, and the next hand-in is a delta again (the
 * memo is re-stamped). Bounded above by one whole-entry record per daemon
 * restart plus this; the drainer's fold stays proportional to the bound.
 */
const INBOX_COMPACTION_BYTES = 8 * 1_048_576;

/** Claim bodies `listPage` may read per requested entry: bounds one scan's
 *  I/O even when the directory is mostly empty tombstones. */
const LIST_PAGE_SCAN_FACTOR = 8;

/** How long `claimTotals` may serve a cached scan to the health path. */
const CLAIM_TOTALS_TTL_MS = 30_000;

export class BufferDrainClaims {
  constructor(
    private readonly stateDir: string,
    private readonly io: BufferFileIo,
    deps: {
      /** Scan seam for tests; production keeps `readDrainClaimTotals`. */
      readTotals?: (dir: string, opts: { maxClaims?: number }) => Promise<DrainClaimTotals>;
      /** Inbox size that triggers a hand-in compaction; production keeps `INBOX_COMPACTION_BYTES`. */
      compactionBytes?: number;
      /** Largest claim body any writer may create; production keeps `CLAIM_BODY_WRITE_BOUND_BYTES`. */
      bodyBoundBytes?: number;
      /** Bound for DRAINER writes (writeEntry/ack/foldAllInboxes); production keeps `DRAIN_BODY_WRITE_BOUND_BYTES`. */
      drainBoundBytes?: number;
    } = {},
  ) {
    this.readTotals = deps.readTotals ?? readDrainClaimTotals;
    this.compactionBytes = deps.compactionBytes ?? INBOX_COMPACTION_BYTES;
    this.bodyBoundBytes = deps.bodyBoundBytes ?? CLAIM_BODY_WRITE_BOUND_BYTES;
    this.drainBoundBytes = deps.drainBoundBytes ?? DRAIN_BODY_WRITE_BOUND_BYTES;
  }

  private readonly handIns = new HandInMemo();
  private readonly overflow = new ObserveOverflow();

  spillReceipt(key: string): SpillReceipt {
    return new SpillReceipt(this.dir, key);
  }
  async spillObserve(
    additions: readonly { bufferKey: string; turn: BufferTurn }[],
    maxTurns: number,
    receipt?: SpillReceipt,
  ): Promise<void> {
    await this.overflow.spill(
      additions, maxTurns,
      (claim) => this.writeClaimBody(claim.key, claim),
      (tail, session, turns) => withHeldFileLock(
        this.lockFileFor(tail.key), { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: 50 },
        async (acquired, lock) => {
          if (!acquired) return false;
          if (existsSync(this.leaseFileFor(tail.key)) || existsSync(this.inboxFor(tail.key))) return false;
          const claim = await this.readClaimBody(tail.key);
          if (!claim || claim.overflowSessionKey !== session || claim.entry.turns.length !== tail.count ||
              claim.drained?.length || claim.drainedRetained?.length || claim.entry.retainedTurns?.length) return false;
          claim.entry.turns.push(...turns);
          const body = this.fileFor(tail.key);
          const chunks = boundedClaimBody(serializeClaimBody(claim), this.bodyBoundBytes, tail.key);
          const identity = await replaceObserveTail(this.io, lock, body, chunks);
          if (!identity) return false;
          await this.writeSummary(body, claim, identity);
          return true;
        },
      ),
      this.dir, receipt,
    );
  }

  /** Inbox size that triggers a hand-in compaction (see `INBOX_COMPACTION_BYTES`). */
  private readonly compactionBytes: number;

  /** Largest claim body any writer may create (see `CLAIM_BODY_WRITE_BOUND_BYTES`). */
  private readonly bodyBoundBytes: number;

  /** Bound for drainer writes (see `DRAIN_BODY_WRITE_BOUND_BYTES`). */
  private readonly drainBoundBytes: number;

  /** Last `claimTotals` scan; the /health path polls per request (#3442). */
  private totalsCache: { atMs: number; totals: DrainClaimTotals } | null = null;

  /** The one in-flight `claimTotals` rescan; concurrent callers share it. */
  private totalsScan: Promise<DrainClaimTotals> | null = null;

  private readonly readTotals: (dir: string, opts: { maxClaims?: number }) => Promise<DrainClaimTotals>;

  /**
   * Claimed-backlog totals for liveness surfaces (#3442): sidecars only, no
   * claim-body parse, bounded scan, cached for `ttlMs` (default 30s) so a
   * health poll per request cannot turn into a directory storm. Single-flight:
   * while one rescan runs, further stale polls serve the last completed totals
   * (or attach to the scan when nothing completed yet) instead of stacking
   * scans. The cache timestamp is taken after the scan, so a rescan slower
   * than the TTL still returns a fresh window. `ttlMs: 0` waits for the
   * in-flight rescan instead of serving stale; `nowMs`/`maxClaims` are
   * test/bounds seams.
   */
  async claimTotals(opts: { ttlMs?: number; maxClaims?: number; nowMs?: number } = {}): Promise<DrainClaimTotals> {
    const nowMs = opts.nowMs ?? Date.now();
    const ttlMs = opts.ttlMs ?? CLAIM_TOTALS_TTL_MS;
    const cached = this.totalsCache;
    if (cached !== null && nowMs - cached.atMs < ttlMs) return cached.totals;
    if (this.totalsScan !== null) {
      if (cached !== null && ttlMs > 0) return cached.totals;
      return this.totalsScan;
    }
    const scan = this.readTotals(this.dir, { maxClaims: opts.maxClaims });
    this.totalsScan = scan;
    try {
      const totals = await scan;
      this.totalsCache = { atMs: opts.nowMs ?? Date.now(), totals };
      return totals;
    } finally {
      this.totalsScan = null;
    }
  }

  private get dir(): string {
    return path.join(this.stateDir, "buffer", "drain");
  }

  private fileFor(key: string): string {
    return path.join(this.dir, bufferSessionFileName(key));
  }

  private leaseFileFor(key: string): string {
    return `${this.fileFor(key)}.lease.json`;
  }

  private lockFileFor(key: string): string {
    return `${this.fileFor(key)}.lock`;
  }

  /** Append-only hand-in log next to the body (see the file header). */
  private inboxFor(key: string): string {
    return `${this.fileFor(key)}${INBOX_SUFFIX}`;
  }

  /** Sync existence check for hot-path gates (`SmartBuffer.isSessionClaimed`). */
  isClaimed(key: string): boolean {
    return existsSync(this.fileFor(key));
  }

  /** A separate worker can take ownership without this process ever saving
   * the key again. Prove coverage from one durable body, never a count or
   * mere file existence. Ignore inbox-only matches and skip large bodies on
   * the admission path: false negatives just leave backpressure in place. */
  async coversLiveEntry(key: string, entry: BufferEntryState): Promise<boolean> {
    const claim = await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: 50 },
      async (acquired) => {
        if (!acquired) return null;
        const size = await this.bytesOf(this.fileFor(key));
        return size > 0 && size <= 1024 * 1024 ? this.readClaimBody(key) : null;
      },
    );
    if (claim?.key !== key) return false;
    const covered = (live: BufferTurn[], pending: BufferTurn[], drained: DrainTombstone[]) => {
      if (live.length === 0) return true;
      if (pending.some((turn) => !coverageTurnSchema.safeParse(turn).success)) return false;
      if (drained.some((marker) => !Number.isSafeInteger(marker?.n) || marker.n < 1)) return false;
      const markers = pending.map((turn) => ({ g: bufferTurnDigest(turn), n: 1 }));
      return subtractBufferTurnsByMarkers(live, [...drained, ...markers]).length === 0;
    };
    return covered(entry.turns, claim.entry.turns, claim.drained ?? []) &&
      covered(entry.retainedTurns ?? [], claim.entry.retainedTurns ?? [], claim.drainedRetained ?? []);
  }

  /** Test + CLI seam: the lease file path for direct inspection. */
  leasePathForTest(key: string): string {
    return this.leaseFileFor(key);
  }

  private async readClaimBody(key: string): Promise<DrainClaimFile | null> {
    try {
      return parseBody(await this.io.read(this.fileFor(key)));
    } catch {
      return null;
    }
  }

  /**
   * Every inbox record, oldest first, streamed line by line (never one
   * string). Only "no inbox" reads as empty: any other failure (a locked or
   * undecryptable store) propagates, because a compaction that mistook an
   * unreadable inbox for an empty one would delete the handed-in turns.
   */
  private async readInbox(key: string): Promise<InboxRecord[]> {
    try {
      return await readInboxRecords(this.io, this.inboxFor(key));
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) return [];
      throw err;
    }
  }

  /**
   * The body with its inbox folded in, plus the ids of every record the inbox
   * holds (what a compaction must list as consumed). The inbox is read BEFORE
   * the body: a compaction landing between the two reads leaves records the
   * newer body already lists, which the fold skips by id, whereas the reverse
   * order could pair an old body with a deleted inbox and lose their turns.
   */
  private async readFolded(key: string): Promise<{ claim: DrainClaimFile; consumed: string[] } | null> {
    const records = await this.readInbox(key);
    const body = await this.readClaimBody(key);
    if (!body) return null;
    return { claim: foldRecords(body, records), consumed: records.map((record) => record.id) };
  }

  /** The claim content for `key` (body plus inbox), or null when it is not claimed. */
  async load(key: string): Promise<DrainClaimFile | null> {
    if (await observeBatchPending(this.dir, key)) return null;
    return (await this.readFolded(key))?.claim ?? null;
  }

  /**
   * Rewrite the body from a folded claim and consume the inbox it folded.
   * Order is the crash contract: body first (it lists `consumed` so a replay
   * skips them), then the summary, then the inbox delete. Callers hold the
   * claim lock, so no append can land between the read and the delete.
   */
  protected async writeClaimBody(
    key: string,
    claim: DrainClaimFile,
    consumed: readonly string[] = [],
    opts?: { keepInbox?: boolean; boundBytes?: number },
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const bodyPath = this.fileFor(key);
    const foldedRecords = consumed.length > 0 && opts?.keepInbox !== true ? [...consumed] : undefined;
    const boundBytes = opts?.boundBytes ?? this.bodyBoundBytes;
    // Chunks, never one string: a folded body past V8's string limit must be
    // writable (and `boundedClaimBody` refuses past the bound, so a body a
    // `parseBody` reader could not re-read is never created).
    const chunks = () => boundedClaimBody(serializeClaimBody(claim, foldedRecords), boundBytes, key);
    if (this.io.writeChunks) await this.io.writeChunks(bodyPath, chunks());
    else await this.io.write(bodyPath, Array.from(chunks()).join(""));
    await stat(bodyPath).then((identity) => this.writeSummary(bodyPath, claim, identity), () => {});
    // An oversized progress write keeps its inbox (its records are still the
    // claim's pending content, replayed with tombstones subtracted); only a
    // fold that CONSUMED the records deletes them.
    if (opts?.keepInbox !== true) await unlink(this.inboxFor(key)).catch(() => {});
  }

  /**
   * Best-effort: a missing or stale summary only costs one body parse.
   * `identity` MUST come from a stat taken before `claim` was read (or while
   * the lock holds the body still), never after, or the counts could be
   * tagged with a newer body's identity.
   */
  private async writeSummary(bodyPath: string, claim: DrainClaimFile, identity: { size: number; mtimeMs: number }): Promise<ClaimSummary> {
    const summary: ClaimSummary = {
      key: claim.key,
      size: identity.size,
      mtimeMs: identity.mtimeMs,
      pending: pendingTurns(claim.entry),
      drained: (claim.drained?.length ?? 0) + (claim.drainedRetained?.length ?? 0),
      oldestTurnAt: oldestTurnTimestamp([...claim.entry.turns, ...(claim.entry.retainedTurns ?? [])]),
    };
    try {
      await writeFile(`${bodyPath}${COUNT_SUFFIX}`, JSON.stringify(summary));
    } catch (err) {
      log.debug(`buffer drain: claim summary write skipped for ${claim.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return summary;
  }

  /**
   * Turn counts of the BODY at `bodyPath` without parsing it: the summary file
   * is trusted only while the body's size and mtime still match the ones it
   * was written against; otherwise the body is parsed once and the summary
   * refreshed. Null when the claim body is absent or unreadable.
   */
  private async readSummary(bodyPath: string): Promise<ClaimSummary | null> {
    let identity;
    try {
      identity = await stat(bodyPath);
    } catch {
      return null;
    }
    const cached = await this.readCachedSummary(bodyPath, identity);
    if (cached) return cached;
    let claim: DrainClaimFile | null;
    try {
      claim = parseBody(await this.io.read(bodyPath));
    } catch (err) {
      log.debug(`buffer drain: skipping unreadable claim file ${path.basename(bodyPath)}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return claim ? await this.writeSummary(bodyPath, claim, identity) : null;
  }

  /** The sidecar summary, only while it still matches the body's size and mtime; never parses the body. */
  private async readCachedSummary(bodyPath: string, identity: { size: number; mtimeMs: number }): Promise<ClaimSummary | null> {
    try {
      const cached = summarySchema.parse(JSON.parse(await readFile(`${bodyPath}${COUNT_SUFFIX}`, "utf8")));
      return cached.size === identity.size && cached.mtimeMs === identity.mtimeMs ? cached : null;
    } catch {
      return null;
    }
  }

  /**
   * Pending turns of the claim when that is knowable WITHOUT parsing the body (a body can be hundreds of MB,
   * and every full `load` puts all of it in the heap): the `.count` sidecar must still match the body's size
   * and mtime, and no inbox record may be waiting, because an inbox folds into the count by identity and the
   * body's own count would undercount it. Null means unknown: the caller loads the claim.
   */
  async pendingTurnCountIfCached(key: string): Promise<number | null> {
    if ((await this.bytesOf(this.inboxFor(key))) !== 0) return null;
    const bodyPath = this.fileFor(key);
    let identity;
    try {
      identity = await stat(bodyPath);
    } catch {
      return null;
    }
    return (await this.readCachedSummary(bodyPath, identity))?.pending ?? null;
  }

  private async readLease(key: string): Promise<DrainLease | null> {
    try {
      return parseLease(await this.io.read(this.leaseFileFor(key)));
    } catch {
      return null;
    }
  }

  private async writeLease(key: string, lease: DrainLease): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await this.io.write(this.leaseFileFor(key), JSON.stringify(lease));
  }

  /** File byte size (0 when absent, -1 when unreadable). */
  private async bytesOf(filePath: string): Promise<number> {
    try {
      return (await stat(filePath)).size;
    } catch (err) {
      return isErrnoCode(err, "ENOENT") ? 0 : -1;
    }
  }

  /** Would folding this claim's inbox into its body pass `boundBytes` (the readable body bound)? */
  private async oversizedClaim(key: string, boundBytes: number): Promise<boolean> {
    const bodyBytes = Math.max(await this.bytesOf(this.fileFor(key)), 0);
    const inboxBytes = Math.max(await this.bytesOf(this.inboxFor(key)), 0);
    return bodyBytes + inboxBytes > boundBytes;
  }

  /**
   * Atomically move a session's persisted file into a claim. The rename is
   * the handover: after it settles the turns exist ONLY as a claim, so no
   * crash window can lose them or leave them in both places. Callers that
   * lose the race (`already_claimed`) simply skip the key.
   *
   * The whole handover runs under the claim's mutation lock, so a claim
   * create can never land on top of an existing claim (POSIX rename would
   * silently replace it) and the lease write cannot race an adopter.
   */
  async claimFromSessionFile(key: string, lease: DrainLease): Promise<ClaimFromSessionOutcome> {
    await mkdir(this.dir, { recursive: true });
    const sessionPath = path.join(this.stateDir, "buffer", bufferSessionFileName(key));
    if (existsSync(sessionPath)) {
      // Advisory pre-read: an empty live session belongs to its owner, not
      // the drain. A turn landing between this read and the rename is fine —
      // the rename moves whatever is there and the claim drains it.
      try {
        const seeded = parseBody(await this.io.read(sessionPath));
        if (seeded && seeded.entry.turns.length === 0 && (seeded.entry.retainedTurns?.length ?? 0) === 0) {
          return "empty";
        }
      } catch {
        // Unreadable live file: proceed with the rename and let the claim
        // path report it loudly, like the loader skips corrupt files.
      }
    }
    return await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
      async (acquired) => {
        if (!acquired) return "already_claimed";
        // Under the lock the claim check is authoritative: an existing claim
        // keeps its content and its lease; the session file stays with its
        // owner (their next save merges into the claim).
        if (this.isClaimed(key)) return "already_claimed";
        // No claim exists, so an inbox here is an orphan from a crash between
        // a release's deletes: the new claim must not replay it.
        await unlink(this.inboxFor(key)).catch(() => {});
        const claim = await this.stageSessionClaimContent(key);
        if (claim === null) {
          // Under the lock no other drainer can create a claim, so a claim
          // file present here is the content this call just staged: the
          // session file (or row body) existed but did not parse. Leaving it
          // would pin the key to already_claimed forever — remove it and
          // report the session empty, like the pre-WAL path did.
          if (this.isClaimed(key)) await unlink(this.fileFor(key)).catch(() => {});
          return this.isClaimed(key) ? "already_claimed" : "empty";
        }
        if (pendingTurns(claim.entry) === 0) {
          // Empty content: nothing to drain. Delete the moved claim file so
          // the empty entry keeps living with its owner, not as a stale
          // claim.
          await unlink(this.fileFor(key)).catch(() => {});
          return "empty";
        }
        await stat(this.fileFor(key)).then((identity) => this.writeSummary(this.fileFor(key), claim, identity), () => {});
        await this.writeLease(key, lease);
        return "claimed";
      },
    );
  }

  /**
   * Under the claim lock: make the session's persisted content the claim
   * body at `fileFor(key)` and return it — `null` when no content existed.
   * The file backend renames the session file into the drain dir; a
   * row-backed session store (issue #3867) overrides this to write the
   * claim from its row and retire the row once the claim is durable.
   */
  protected async stageSessionClaimContent(key: string): Promise<DrainClaimFile | null> {
    const sessionPath = path.join(this.stateDir, "buffer", bufferSessionFileName(key));
    try {
      await rename(sessionPath, this.fileFor(key));
    } catch (err) {
      if (!existsSync(sessionPath)) return null;
      throw err;
    }
    return await this.readClaimBody(key);
  }

  /**
   * Take over a claim whose lease is missing, expired, or whose owner died.
   * The whole judgement runs under the claim's mutation lock and re-reads
   * the lease inside it, so exactly one concurrent adopter wins: the loser
   * re-reads the winner's fresh lease and reports "busy" instead of
   * unlinking it. A lease whose owner died is taken over in the same call.
   */
  async adopt(key: string, lease: DrainLease): Promise<AdoptOutcome> {
    if (!this.isClaimed(key)) return "busy";
    return await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
      async (acquired) => {
        if (!acquired) return "busy";
        if (!this.isClaimed(key) || await observeBatchPending(this.dir, key)) return "busy";
        if (key.startsWith("observe-overflow:")) await cancelObserveExtension(this.fileFor(key));
        const existing = await this.readLease(key);
        if (existing?.ownerId === lease.ownerId && existing.pid === lease.pid && existing.host === lease.host) {
          // Reuse the token only from the same process identity.
          await this.writeLease(key, { ...existing, heartbeatAt: new Date().toISOString(), leaseMs: lease.leaseMs });
          return "adopted";
        }
        if (existing && !isLeaseExpired(existing)) {
          if (isOwnerAlive(existing)) return "busy";
          // The owner died without releasing the claim (killed worker):
          // take it over now instead of waiting for the lease to expire.
          await unlink(this.leaseFileFor(key)).catch(() => {});
        } else if (existing) {
          // Expired lease: clear it before the exclusive create. We hold the
          // lock, so no concurrent adopter can interleave its own unlink/create.
          await unlink(this.leaseFileFor(key)).catch(() => {});
        }
        try {
          await writeFile(this.leaseFileFor(key), JSON.stringify(lease), { flag: "wx" });
        } catch (err) {
          // The lease file exists: another drainer took it first.
          if (existsSync(this.leaseFileFor(key))) return "busy";
          throw err;
        }
        return "adopted";
      },
    );
  }

  /** The inbox as this process last left it (identity, size, mtime); "absent" when there is none, null when unknown. */
  private async handInStamp(key: string): Promise<string | null> {
    try {
      const inbox = await stat(this.inboxFor(key));
      return `${inbox.ino}:${inbox.size}:${inbox.mtimeMs}`;
    } catch (err) {
      return isErrnoCode(err, "ENOENT") ? "absent" : null;
    }
  }

  /**
   * Hand a live owner's in-memory entry to the claim (the path a buffer owner
   * takes instead of persisting a claimed session): ONE append to the inbox,
   * O(incoming), never a read or rewrite of the claim body. Readers fold the
   * inbox over the body with the identity-aware merge and the drainer's next
   * progress write compacts it. The lock serializes the append against that
   * compaction, so a record can never land between its read and its delete.
   */
  async mergeIntoClaim(key: string, incoming: BufferEntryState): Promise<void> {
    await withHeldFileLock(this.lockFileFor(key), { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS }, async (acquired) => {
      if (!acquired) {
        // Never fall back to a session-file write behind a held claim lock:
        // that would resurrect claimed turns. Fail so the owner's save stays
        // pending and retries (SmartBuffer keeps pending state on failure).
        throw new Error(`buffer drain claim for ${key} is busy; retrying the save later`);
      }
      // The claim vanished (acked between the isClaimed check and now):
      // nothing to hand over; the drain already owns everything.
      if (!this.isClaimed(key)) return;
      // An inbox past the bound folds into the body here, inside the claim
      // lock we already hold — but a fold that will not fit under the
      // readable body bound (P0 2026-12-08: a 755 MB inbox folded into a
      // body past V8's string limit failed every save forever) or any other
      // compaction failure NEVER fails the hand-in: the inbox keeps the
      // turns either way.
      const stampBefore = await this.handInStamp(key);
      try {
        await compactPastBound({
          key,
          inboxPath: this.inboxFor(key),
          bodyPath: this.fileFor(key),
          bodyBoundBytes: this.bodyBoundBytes,
          compactionBytes: this.compactionBytes,
          stampBefore,
          readFolded: () => this.readFolded(key),
          writeClaimBody: (claim, consumed) => this.writeClaimBody(key, claim, consumed),
          restamp: (from, to) => this.handIns.restamp(key, from, to),
          readStamp: () => this.handInStamp(key),
          statSize: (filePath) => this.bytesOf(filePath),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`buffer drain: inbox compaction failed for ${key} (the hand-in proceeds): ${message}`);
      }
      // Leading newline: a torn tail from a kill mid-append ends at this
      // record's newline instead of fusing into it.
      const plan = this.handIns.plan(key, await this.handInStamp(key), incoming);
      if (plan === null) return;
      await this.io.append(this.inboxFor(key), `\n${JSON.stringify({ id: randomUUID(), key, ...plan.record })}`);
      plan.remember(await this.handInStamp(key));
    });
  }

  /** Drainer progress: replace the claim content with what is left to do.
   *
   * Fenced: `ownerId` must still match the claim's lease (checked under the
   * same lock), so a drainer that lost its lease cannot write progress that
   * would restore turns the new owner already extracted.
   *
   * `seen` is the entry the drainer LOADED (its snapshot of the claim). Only
   * turns that were in that snapshot and are absent from BOTH of the
   * drainer's lists were actually extracted and move to the tombstones — a
   * turn the drainer moved into `entry.retainedTurns` is retained for retry,
   * not extracted. Turns a live owner merged into the claim afterwards stay
   * pending. Without `seen` the pre-existing behavior is kept (every claim
   * turn missing from `entry` counts as extracted).
   */
  async writeEntry(key: string, ownerId: string, entry: BufferEntryState, seen?: BufferEntryState): Promise<void> {
    await withHeldFileLock(this.lockFileFor(key), { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS }, async (acquired) => {
      if (!acquired) throw new Error(`buffer drain claim for ${key} is busy; progress write skipped`);
      const lease = await this.readLease(key);
      if (!leaseBelongsToProcess(lease, ownerId)) {
        throw new Error(`buffer drain claim for ${key} is no longer owned by ${ownerId}; progress write skipped`);
      }
      // An oversized claim (body + inbox past the DRAIN bound) cannot fold its
      // inbox into a progress write — the fold would not fit and the write
      // would be refused. Record progress against the BODY ONLY (drainer
      // remainder + tombstone markers) and KEEP the inbox: its records replay on every later fold
      // with the extracted occurrences subtracted (`foldRecords` drops drained
      // turns), so nothing is lost or resurrected and the drainer still makes
      // progress on the giants. Between the observe bound and the drain bound
      // the claim folds and drains NORMALLY, just with a bigger body.
      const oversized = await this.oversizedClaim(key, this.drainBoundBytes);
      const folded = oversized ? null : await this.readFolded(key);
      if (!folded && !oversized) return;
      const claim = folded?.claim ?? await this.readClaimBody(key);
      if (!claim) return;
      const consumed = folded?.consumed ?? [];
      const seenTurns = seen?.turns ?? claim.entry.turns;
      const seenRetained = seen?.retainedTurns ?? claim.entry.retainedTurns ?? [];
      const progress = computeDrainProgress({
        seenTurns,
        seenRetained,
        entry,
        drained: claim.drained ?? [],
        drainedRetained: claim.drainedRetained ?? [],
        movedTurns: claim.movedTurns,
        // Late turns exist in BOTH paths: the folded view carries them in the
        // folded claim, and a body that has already compacted hand-ins carries
        // them in claim.entry — dropping them here would lose those turns.
        lateTurns: subtractBufferTurns(claim.entry.turns, seenTurns),
        lateRetained: subtractBufferTurns(claim.entry.retainedTurns ?? [], seenRetained),
      });
      const nextClaim: DrainClaimFile = {
        ...claim,
        entry: progress.next,
        drained: progress.drained,
        drainedRetained: progress.drainedRetained,
        movedTurns: progress.moved.length > 0 ? progress.moved : undefined,
      };
      if (oversized) {
        // Body first, then sweep: once the body with the new tombstones and
        // moved turns is durable, every swept record is covered by it. A kill
        // between the two leaves records that replay with their extracted and
        // moved occurrences suppressed, never a turn with no durable copy.
        // Inbox-resident remainder stays in the kept inbox (it replays on every
        // fold), so only the remainder outside it is copied into the bounded body.
        const bodyEntry = remainderOutsideInbox(nextClaim, await this.readInbox(key));
        await this.writeClaimBody(key, { ...nextClaim, entry: bodyEntry }, [], { keepInbox: true, boundBytes: this.drainBoundBytes });
        // The progress is committed once the body lands: a failed sweep must not
        // reject it, or the caller's retry would record the same extraction twice.
        // The records stay and replay with their occurrences suppressed.
        try {
          await sweepDrainedRecords({
            key,
            io: this.io,
            inboxPath: this.inboxFor(key),
            drained: nextClaim.drained ?? [],
            drainedRetained: nextClaim.drainedRetained ?? [],
            movedTurns: nextClaim.movedTurns,
          });
        } catch (err) {
          log.warn(`buffer drain: inbox sweep for ${key} failed after its progress write; records stay: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      await this.writeClaimBody(key, nextClaim, consumed, { boundBytes: this.drainBoundBytes });
    });
  }

  /** Extend the lease. "lost" means another drainer took the claim over.
   * Serialized on the claim lock so a stale heartbeat can never overwrite a
   * new owner's lease mid-takeover; a contended lock just skips this tick
   * (usually the drainer's own progress write holds it). */
  async heartbeat(key: string, ownerId: string, leaseMs: number): Promise<"ok" | "lost"> {
    return await withHeldFileLock(this.lockFileFor(key), { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS }, async (acquired) => {
      if (!acquired) return "ok";
      const lease = await this.readLease(key);
      if (!lease || !leaseBelongsToProcess(lease, ownerId)) return "lost";
      await this.writeLease(key, { ...lease, heartbeatAt: new Date().toISOString(), leaseMs });
      return "ok";
    });
  }

  /** Give the key back (content stays; the next run resumes it). */
  async releaseLease(key: string, ownerId: string): Promise<void> {
    await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
      async (acquired) => {
        if (!acquired) return;
        const lease = await this.readLease(key);
        if (!leaseBelongsToProcess(lease, ownerId)) return;
        await unlink(this.leaseFileFor(key)).catch(() => {});
      },
    );
  }

  /**
   * Finish a claim: only its owner may ack, and only when nothing is left to
   * extract. Non-empty claims stay (deferred content is never dropped here).
   */
  async ack(key: string, ownerId: string): Promise<AckOutcome> {
    return await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
      async (acquired) => {
        if (!acquired) return "busy";
        const lease = await this.readLease(key);
        if (!leaseBelongsToProcess(lease, ownerId)) return "busy";
        const folded = await this.readFolded(key);
        if (!folded) {
          await unlink(this.leaseFileFor(key)).catch(() => {});
          return "acked";
        }
        // Compact here too: a claim whose inbox only repeats drained turns
        // would otherwise keep reading as unfinished forever. An oversized
        // claim (past the drain bound) skips the compaction — its fold would
        // not fit a readable body — and still acks on the folded view: the
        // kept inbox replays with the drained tombstones subtracted, so the
        // tombstone state it leaves is exact.
        const oversized = await this.oversizedClaim(key, this.drainBoundBytes);
        if (folded.consumed.length > 0 && !oversized) await this.writeClaimBody(key, folded.claim, folded.consumed, { boundBytes: this.drainBoundBytes });
        if (pendingTurns(folded.claim.entry) > 0) return "not_empty";
        // A disk-only segment has no stale live owner to reconcile. Retire it
        // under the same lock as extension, only after the durable final clear.
        if (folded.claim.overflowSessionKey !== undefined) {
          await this.release(key);
          return "acked";
        }
        // Keep the empty claim as a tombstone until its live owner consumes it.
        await unlink(this.leaseFileFor(key)).catch(() => {});
        return "acked";
      },
    );
  }

  /** Return extracted identities with their active/retained provenance intact. */
  async drainedTurns(key: string): Promise<DrainedTurnSets> {
    const claim = await this.readClaimBody(key);
    return {
      turns: claim?.drained ?? [],
      retainedTurns: claim?.drainedRetained ?? [],
    };
  }

  /** Return this lease owner's progress, fenced against claim takeover. */
  async drainedTurnsForOwner(key: string, ownerId: string): Promise<DrainedTurnSets | null> {
    return await withHeldFileLock(
      this.lockFileFor(key),
      { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
      async (acquired) => {
        if (!acquired) throw new Error(`buffer drain claim for ${key} is busy; cannot reconcile progress`);
        const lease = await this.readLease(key);
        if (!leaseBelongsToProcess(lease, ownerId)) return null;
        const claim = await this.readClaimBody(key);
        return claim ? { turns: claim.drained ?? [], retainedTurns: claim.drainedRetained ?? [] } : null;
      }
    );
  }

  /**
   * Is the drain for `key` FINISHED (acked): the claim holds extracted turns
   * and nothing pending, and the drainer dropped its lease. A claim with
   * partial progress or a live lease is still being drained — its owner must
   * merge into it, never release it.
   */
  async isDrained(key: string): Promise<boolean> {
    if ((await this.readLease(key)) !== null) return false;
    // This runs on every hand-over save. The cached counts may only answer
    // FALSE (pending turns, nothing drained): a stale cache in that direction
    // costs a deferred tombstone. They must never answer TRUE, because the
    // caller then releases the claim and unlinks whatever is still pending, and
    // a same-size rewrite inside one mtime tick can leave a stale cache that
    // says "nothing pending". So a TRUE is verified by one real fold, once per
    // finished drain.
    const summary = await this.readSummary(this.fileFor(key));
    if (!summary || summary.drained === 0 || summary.pending > 0) return false;
    const claim = await this.load(key);
    return claim !== null && (claim.drained?.length ?? 0) + (claim.drainedRetained?.length ?? 0) > 0 && pendingTurns(claim.entry) === 0;
  }

  /** Drop the claim entirely (its owner consumed the tombstone), inbox and summary included. */
  async release(key: string): Promise<void> {
    const bodyPath = this.fileFor(key);
    for (const file of [this.inboxFor(key), bodyPath, `${bodyPath}${COUNT_SUFFIX}`, this.leaseFileFor(key)]) {
      await unlink(file).catch(() => {});
    }
  }

  /** Claim body file names in the drain directory (no leases, inboxes, summaries or locks). */
  private async claimNames(): Promise<string[] | null> {
    try {
      const names = await readdir(this.dir);
      await resumeObserveRollbacks(this.dir, names);
      return names.filter((name) => name.endsWith(".json") && !name.endsWith(".lease.json")).sort();
    } catch (err) {
      // SAFETY: readdir rejects with NodeJS system errors; only the ENOENT
      // (no claims directory yet) case maps to an empty listing.
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * One claim's listing from its summary plus its inbox: the body is never
   * parsed for a count. While an inbox is unfolded the turn count is an UPPER
   * bound (records can repeat turns the body holds or already drained); the
   * drain that picks the claim up folds exactly and its ack compacts the
   * inbox, so an over-count costs one cheap drain run, never a lost turn.
   */
  private async describeClaim(name: string): Promise<DrainClaimListing | null> {
    const summary = await this.readSummary(path.join(this.dir, name));
    if (!summary || await observeBatchPending(this.dir, summary.key)) return null;
    let inboxTurns = 0;
    try {
      const inboxBytes = (await stat(this.inboxFor(summary.key)).catch(() => null))?.size ?? 0;
      if (inboxBytes > INBOX_UNREADABLE_BYTES) throw new Error(`inbox is ${inboxBytes} bytes, too long to read`);
      if (inboxBytes <= INBOX_LISTING_PARSE_LIMIT) {
        for (const record of await this.readInbox(summary.key)) inboxTurns += pendingTurns(record.entry);
      } else if (summary.pending === 0) {
        // Unknown but positive: the claim stays a candidate, and the drain counts the inbox exactly.
        inboxTurns = 1;
      }
      // A large inbox beside a pending body adds nothing here: the body already makes the claim a candidate.
    } catch (err) {
      log.debug(`buffer drain: skipping claim ${name} with an unreadable inbox: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    const lease = await this.readLease(summary.key);
    return {
      key: summary.key,
      turnCount: summary.pending + inboxTurns,
      leased: lease !== null,
      leaseExpired: lease !== null ? isLeaseExpired(lease) : true,
    };
  }

  /** Every claim with its lease state (CLI scan + summaries). */
  async list(): Promise<DrainClaimListing[]> {
    const out: DrainClaimListing[] = [];
    for (const name of (await this.claimNames()) ?? []) {
      const listing = await this.describeClaim(name);
      if (listing) out.push(listing);
    }
    return out;
  }

  /**
   * Paged listing for bounded periodic scans: at most `limit` claims with
   * pending turns, starting AFTER `afterName` (a raw entry name returned as
   * `nextCursor` by a previous page — file-name order is stable, so a
   * rotating cursor visits every claim fairly without ever materializing
   * the whole directory's bodies). Empty tombstones never count toward the
   * limit; the number of claims examined per call is bounded separately
   * (`LIST_PAGE_SCAN_FACTOR` per requested entry), and the cursor advances
   * past every scanned name so a long tombstone run is crossed over several
   * pages instead of starving the pending claims behind it.
   */
  async listPage(afterName: string | undefined, limit: number): Promise<{ entries: DrainClaimListing[]; nextCursor?: string }> {
    const names = await this.claimNames();
    if (names === null) return { entries: [] };
    const start = afterName === undefined ? 0 : names.findIndex((name) => name > afterName);
    const out: DrainClaimListing[] = [];
    // The cursor is the LAST CONSUMED entry name: the next page starts
    // strictly after it, so the first unconsumed name is never skipped.
    // Returning the first unconsumed name instead would make every page
    // boundary permanently skip one claim.
    let cursor: string | undefined;
    const scanBudget = Math.max(limit, 1) * LIST_PAGE_SCAN_FACTOR;
    let scanned = 0;
    for (let index = start < 0 ? names.length : start; index < names.length; index += 1) {
      if (out.length >= limit || scanned >= scanBudget) break;
      const name = names[index]!;
      scanned += 1;
      cursor = name;
      const listing = await this.describeClaim(name);
      if (listing && listing.turnCount > 0) out.push(listing);
    }
    return { entries: out, nextCursor: cursor };
  }

  /**
   * Rollback helper: fold every claim's inbox into its body and delete the
   * inboxes, so a build that predates the inbox (it never reads an inbox) sees
   * every handed-in turn. Run it with the daemon stopped, BEFORE downgrading;
   * the same fold is what compaction does, so it is safe to run on a live
   * store. One bad claim (busy lock, unreadable inbox) never aborts the run:
   * its name and error are returned in `failed` while the rest still fold.
   */
  async foldAllInboxes(): Promise<{ folded: number; failed: { inbox: string; error: string }[] }> {
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith(INBOX_SUFFIX));
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) return { folded: 0, failed: [] };
      throw err;
    }
    let folded = 0;
    const failed: { inbox: string; error: string }[] = [];
    for (const name of names) {
      const claim = await this.readClaimBodyByName(name.slice(0, -INBOX_SUFFIX.length));
      if (!claim) continue;
      try {
        folded += await withHeldFileLock(
          this.lockFileFor(claim.key),
          { staleMs: CLAIM_LOCK_STALE_MS, maxWaitMs: CLAIM_LOCK_MAX_WAIT_MS },
          async (acquired) => {
            if (!acquired) throw new Error(`buffer drain claim for ${claim.key} is busy; its inbox was not folded`);
            const current = await this.readFolded(claim.key);
            if (!current) return 0;
            if (current.consumed.length === 0) {
              await unlink(this.inboxFor(claim.key)).catch(() => {});
              return 0;
            }
            await this.writeClaimBody(claim.key, current.claim, current.consumed, { boundBytes: this.drainBoundBytes });
            return 1;
          },
        );
      } catch (err) {
        failed.push({ inbox: name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { folded, failed };
  }

  private async readClaimBodyByName(name: string): Promise<DrainClaimFile | null> {
    try {
      return parseBody(await this.io.read(path.join(this.dir, name)));
    } catch (err) {
      log.debug(`buffer drain: skipping unreadable claim file ${name}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
