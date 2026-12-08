/**
 * Regression tests for the observe durable-buffer stall (wFN 2026-12-08):
 * inboxes of repeated whole-entry hand-ins grew past V8's string limit, so
 * every reader (`claims.load`, the drainer fold, `--fold-inboxes`) failed or
 * stalled the event loop, and observes blocked on the claim lock behind them.
 * These tests only use seams that exist on origin/main too, so they FAIL on
 * main (unbounded inbox, aborting fold, whole-string inbox reads) and PASS
 * here.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BufferDrainClaims, type DrainClaimFile, type DrainLease } from "./buffer-drain-claims.js";
import { bufferSessionFileName, type BufferFileIo } from "./buffer-session-files.js";
import { HandInMemo } from "./buffer-drain-handin-memo.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

interface IoStats {
  chunkReads: number;
  /** Whole-string reads that hit an inbox file (the exact wall production hit). */
  wholeInboxReads: number;
  failWholeInboxRead: boolean;
}

/** Plain-file io that streams inbox reads as small chunks (bodies are string-sized and stay on read()). */
function chunkedIo(stats: IoStats = { chunkReads: 0, wholeInboxReads: 0, failWholeInboxRead: false }): BufferFileIo & { stats: IoStats } {
  const isInbox = (filePath: string) => filePath.endsWith(".inbox.jsonl");
  return {
    read: (filePath: string) => {
      if (isInbox(filePath)) {
        stats.wholeInboxReads += 1;
        if (stats.failWholeInboxRead) throw new Error("Invalid string length");
      }
      return Promise.resolve(readFileSync(filePath, "utf8"));
    },
    write: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
    },
    append: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      appendFileSync(filePath, content);
    },
    readChunks: async (filePath: string, onChunk: (chunk: string) => void | Promise<void>) => {
      stats.chunkReads += 1;
      const raw = readFileSync(filePath, "utf8");
      for (let offset = 0; offset < raw.length; offset += 64) {
        await onChunk(raw.slice(offset, offset + 64));
      }
    },
    stats,
  };
}

/** io WITHOUT readChunks whose inbox reads fail (a locked-store stand-in on the fallback path). */
function lockedInboxIo(lockedInboxName: string): BufferFileIo {
  return {
    read: (filePath: string) => {
      if (filePath.endsWith(".inbox.jsonl") && filePath.includes(lockedInboxName)) {
        return Promise.reject(new Error("secure-store is locked"));
      }
      return Promise.resolve(readFileSync(filePath, "utf8"));
    },
    write: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
    },
    append: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      appendFileSync(filePath, content);
    },
  };
}

function turn(content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-01T00:00:00.000Z", sessionKey: "stall-1" };
}

function entry(turns: BufferTurn[]): BufferEntryState {
  return { turns, lastExtractionAt: null, extractionCount: 0 };
}

function makeLease(ownerId: string): DrainLease {
  const now = new Date().toISOString();
  return { ownerId, pid: process.pid, host: hostname(), acquiredAt: now, heartbeatAt: now, leaseMs: 600_000 };
}

interface Harness {
  stateDir: string;
  drainDir: string;
  claim(key: string, seed: BufferEntryState): Promise<void>;
  handIn(io: BufferFileIo, key: string, seed: BufferEntryState): Promise<void>;
  claimsFor(io: BufferFileIo): BufferDrainClaims;
  inboxPath(key: string): string;
  cleanup(): void;
}

function setup(compactionBytes?: number): Harness {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-stall-"));
  const drainDir = path.join(stateDir, "buffer", "drain");
  const forIo = (io: BufferFileIo) => new BufferDrainClaims(stateDir, io, compactionBytes === undefined ? {} : { compactionBytes });
  return {
    stateDir,
    drainDir,
    claimsFor: forIo,
    inboxPath: (key: string) => path.join(drainDir, `${bufferSessionFileName(key)}.inbox.jsonl`),
    claim: async (key: string, seed: BufferEntryState) => {
      mkdirSync(drainDir, { recursive: true });
      writeFileSync(path.join(stateDir, "buffer", bufferSessionFileName(key)), JSON.stringify({ key, ...seed }));
      const outcome = await forIo(chunkedIo()).claimFromSessionFile(key, makeLease("drain-stall"));
      assert.equal(outcome, "claimed");
    },
    handIn: (io: BufferFileIo, key: string, seed: BufferEntryState) => forIo(io).mergeIntoClaim(key, seed),
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

/** Identity multiset of a claim's pending turns, so folds can be compared without order dependence. */
function identityMultiset(claim: DrainClaimFile | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const turn of [...(claim?.entry.turns ?? []), ...(claim?.entry.retainedTurns ?? [])]) {
    const id = createHash("sha256").update(JSON.stringify([turn.role, turn.content, turn.timestamp, turn.sessionKey])).digest("base64");
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function exists(p: string): boolean {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
}

test("compaction: repeated whole-entry hand-ins keep the inbox bounded and fold loses no turns", async () => {
  const s = setup(2048);
  const seedEntry = entry([turn(`seed ${"x".repeat(180)}`), turn(`seed2 ${"x".repeat(180)}`)]);
  await s.claim("stall-1", seedEntry);
  const before = identityMultiset(await s.claimsFor(chunkedIo()).load("stall-1"));
  // No drainer progress: every hand-in is a fresh owner (daemon restart) that
  // appends its WHOLE entry again, exactly the production growth pattern.
  for (let i = 0; i < 12; i += 1) {
    await s.handIn(chunkedIo(), "stall-1", seedEntry);
  }
  const inboxBytes = statSync(s.inboxPath("stall-1")).size;
  const after = identityMultiset(await s.claimsFor(chunkedIo()).load("stall-1"));
  const recordBytes = JSON.stringify({ id: "", key: "stall-1", ...seedEntry }).length + 60;
  assert.ok(inboxBytes < 2048 + recordBytes, `inbox ${inboxBytes} B must stay under the bound plus one record`);
  assert.deepEqual(after, before, "compaction must not lose or duplicate turns");
  s.cleanup();
});

test("compaction: a torn tail line is skipped and costs no turns", async () => {
  const s = setup(1024);
  const grown = entry([turn(`a ${"x".repeat(180)}`), turn(`b ${"y".repeat(180)}`)]);
  await s.claim("stall-2", entry([turn(`a ${"x".repeat(180)}`)]));
  await s.handIn(chunkedIo(), "stall-2", grown);
  appendFileSync(s.inboxPath("stall-2"), '\n{"id":"torn","turns":[{"role":"user"'); // kill mid-append
  const before = identityMultiset(await s.claimsFor(chunkedIo()).load("stall-2"));
  await s.handIn(chunkedIo(), "stall-2", grown); // crosses the bound: folds
  assert.deepEqual(identityMultiset(await s.claimsFor(chunkedIo()).load("stall-2")), before);
  s.cleanup();
});

test("foldAllInboxes: one bad claim is reported and the rest still fold", async () => {
  const lockedClaimName = bufferSessionFileName("bad-1");
  const s = setup();
  await s.claim("ok-1", entry([turn("one")]));
  await s.claim("bad-1", entry([turn("two")]));
  await s.handIn(chunkedIo(), "ok-1", entry([turn("one"), turn("one-b")]));
  await s.handIn(chunkedIo(), "bad-1", entry([turn("two"), turn("two-b")]));

  const { folded, failed } = await s.claimsFor(lockedInboxIo(lockedClaimName)).foldAllInboxes();
  assert.equal(folded, 1, "the good claim must still fold");
  assert.equal(failed.length, 1);
  assert.equal(path.basename(failed[0]!.inbox), `${lockedClaimName}.inbox.jsonl`);
  assert.match(failed[0]!.error, /locked/);
  assert.ok(!exists(s.inboxPath("ok-1")), "good inbox must be folded and deleted");
  assert.ok(exists(s.inboxPath("bad-1")), "failed inbox must stay for retry");
  s.cleanup();
});

test("fold reads the inbox as a line stream and never materializes it as one string", async () => {
  const io = chunkedIo({ chunkReads: 0, wholeInboxReads: 0, failWholeInboxRead: true });
  const s = setup();
  await s.claim("stall-3", entry([turn(`a ${"x".repeat(180)}`)]));
  await s.handIn(io, "stall-3", entry([turn(`a ${"x".repeat(180)}`), turn(`b ${"y".repeat(180)}`)]));
  // Whole-string inbox reads throw "Invalid string length"; the fold must
  // consume the inbox as a chunk stream instead.
  const claim = await s.claimsFor(io).load("stall-3");
  assert.deepEqual(claim?.entry.turns.map((t) => t.content), [`a ${"x".repeat(180)}`, `b ${"y".repeat(180)}`]);
  assert.equal(io.stats.wholeInboxReads, 0, "no whole-string inbox read may happen");
  assert.ok(io.stats.chunkReads > 0, "the inbox must be consumed as a chunk stream");
  s.cleanup();
});

test("handin memo: restamp keeps delta hand-ins across a compaction", () => {
  const memo = new HandInMemo();
  const a = turn("a");
  const b = turn("b");
  const handIn = (stamp: string, turns: BufferTurn[]) => {
    const plan = memo.plan("k", stamp, entry(turns));
    if (plan === null) return null;
    plan.remember(stamp);
    return plan.record;
  };

  assert.deepEqual(handIn("stamp-1", [a])?.turns.map((t) => t.content), ["a"]);
  // The inbox was folded into the body under the claim lock; the same handed
  // counts now describe the body. The next hand-in stays a delta.
  memo.restamp("k", "stamp-1", "absent");
  assert.equal(handIn("absent", [a]), null);
  assert.deepEqual(handIn("absent", [a, b])?.turns.map((t) => t.content), ["b"]);
  // An unrelated from-stamp is never touched.
  memo.restamp("k", "wrong", "other");
  assert.equal(handIn("absent", [a, b]), null);
});
