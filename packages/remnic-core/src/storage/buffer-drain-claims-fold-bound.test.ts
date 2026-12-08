/**
 * Regression tests for the 2026-12-08 P0 follow-up to the inbox compaction:
 * folding a giant inbox into a claim body serialized the WHOLE body as one
 * JSON string — past V8's max string length `JSON.stringify` throws
 * "Invalid string length", and because the fold ran inside `mergeIntoClaim`,
 * every save (and observe) for the session failed and retried forever
 * (production: 755758769 B and 516525787 B inboxes; 96 observe 500s,
 * 223 keep-pending save failures). The seams here exist on origin/main too
 * (unknown constructor deps are ignored there), so these tests FAIL on main
 * and PASS on the branch.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BufferDrainClaims, type DrainClaimFile, type DrainLease } from "./buffer-drain-claims.js";
import { bufferSessionFileName, type BufferFileIo } from "./buffer-session-files.js";
import { initLogger, resetLogger } from "../logger.js";
import { bufferTurnDigest, type DrainTombstone } from "../buffer-turn-helpers.js";

function markersOf(turns: BufferTurn[]): DrainTombstone[] {
  return turns.map((turn) => ({ g: bufferTurnDigest(turn), n: 1 }));
}
import type { BufferEntryState, BufferTurn } from "../types.js";

interface WallIo {
  /** Whole-string writes above this many chars throw "Invalid string length" (the V8 wall). */
  wallChars: number;
  writes: number;
  chunkWrites: number;
}

/** io whose whole-string `write` hits the V8 string wall while `writeChunks` streams fine. */
function wallIo(wall: WallIo): BufferFileIo & { wall: WallIo } {
  const isInbox = (p: string) => p.endsWith(".inbox.jsonl");
  return {
    read: (filePath: string) => Promise.resolve(readFileSync(filePath, "utf8")),
    write: (filePath: string, content: string) => {
      wall.writes += 1;
      if (!isInbox(filePath) && content.length > wall.wallChars) {
        throw new Error("Invalid string length");
      }
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, content);
      return Promise.resolve();
    },
    append: async (filePath: string, content: string) => {
      mkdirSync(path.dirname(filePath), { recursive: true });
      appendFileSync(filePath, content);
    },
    writeChunks: async (filePath: string, chunks: Iterable<string>) => {
      wall.chunkWrites += 1;
      mkdirSync(path.dirname(filePath), { recursive: true });
      const temp = `${filePath}.tmp-chunks`;
      for (const chunk of chunks) appendFileSync(temp, chunk);
      renameSync(temp, filePath);
    },
    wall,
  };
}

/** Constructor deps the tests inject; origin/main ignores unknown keys. */
interface ClaimsDeps {
  compactionBytes?: number;
  bodyBoundBytes?: number;
  drainBoundBytes?: number;
}

function turn(content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-01T00:00:00.000Z", sessionKey: "fold-1" };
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
  handIn(io: BufferFileIo, key: string, seed: BufferEntryState, deps?: ClaimsDeps): Promise<void>;
  claimsFor(io: BufferFileIo, deps?: ClaimsDeps): BufferDrainClaims;
  inboxPath(key: string): string;
  cleanup(): void;
}

function setup(): Harness {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-fold-bound-"));
  const drainDir = path.join(stateDir, "buffer", "drain");
  const forIo = (io: BufferFileIo, deps?: ClaimsDeps) =>
    new BufferDrainClaims(stateDir, io, deps ?? {});
  return {
    stateDir,
    drainDir,
    claimsFor: forIo,
    inboxPath: (key: string) => path.join(drainDir, `${bufferSessionFileName(key)}.inbox.jsonl`),
    claim: async (key: string, seed: BufferEntryState) => {
      mkdirSync(drainDir, { recursive: true });
      writeFileSync(path.join(stateDir, "buffer", bufferSessionFileName(key)), JSON.stringify({ key, ...seed }));
      const outcome = await forIo(wallIo({ wallChars: Number.MAX_SAFE_INTEGER, writes: 0, chunkWrites: 0 })).claimFromSessionFile(key, makeLease("drain-fold"));
      assert.equal(outcome, "claimed");
    },
    handIn: (io: BufferFileIo, key: string, seed: BufferEntryState, deps?: { compactionBytes?: number; bodyBoundBytes?: number }) =>
      forIo(io, deps).mergeIntoClaim(key, seed),
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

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

test("a compaction that folds past the whole-string wall never fails the hand-in and loses no turns", async () => {
  const io = wallIo({ wallChars: 1_000_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  // Default bounds: hand in distinct-turn records until the inbox crosses the
  // real 8 MB compaction trigger, then one more hand-in fires the fold — whose
  // folded body (distinct turns, like the production inboxes) crosses the
  // injected whole-string wall. Exactly the P0 shape.
  const record = (r: number) =>
    entry(Array.from({ length: 300 }, (_, j) => turn(`r${r} t${j} ${"x".repeat(950)}`)));
  await s.claim("fold-1", record(0));
  let lastRecord = 0;
  for (let r = 1; r < 200; r += 1) {
    await s.handIn(io, "fold-1", record(r));
    lastRecord = r;
    if ((statSync(s.inboxPath("fold-1")).size) >= 8 * 1024 * 1024) break;
  }
  assert.ok(lastRecord > 0, "the inbox must reach the compaction trigger");
  const preFold = identityMultiset(await s.claimsFor(io).load("fold-1"));
  const next = lastRecord + 1;
  await s.handIn(io, "fold-1", record(next)); // this hand-in's compaction folds past the wall
  const claim = await s.claimsFor(io).load("fold-1");
  assert.ok(claim, "the claim still loads after the fold");
  const expected = new Map(preFold);
  for (const turn of record(next).turns) {
    const id = createHash("sha256").update(JSON.stringify([turn.role, turn.content, turn.timestamp, turn.sessionKey])).digest("base64");
    expected.set(id, (expected.get(id) ?? 0) + 1);
  }
  assert.deepEqual(identityMultiset(claim), expected, "the fold loses no turns and the hand-in's own turns land");
  assert.ok(statSync(s.inboxPath("fold-1")).size < 400_000, "the fold consumed the inbox (only the new record remains)");
  assert.ok(io.wall.chunkWrites > 0, "the body was written as chunks, never one string");
  assert.ok(!exists(`${s.drainDir}/${bufferSessionFileName("fold-1")}.tmp-chunks`), "no temp file left behind");
  s.cleanup();
});

test("a fold past the readable body bound is skipped and saves keep succeeding", async () => {
  const io = wallIo({ wallChars: 100_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  const deps = { compactionBytes: 1024, bodyBoundBytes: 1500 };
  const seed = entry([turn(`seed ${"x".repeat(400)}`)]);
  await s.claim("fold-2", seed);
  const grown = entry([turn(`seed ${"x".repeat(400)}`), turn(`next ${"y".repeat(400)}`)]);
  // The P0 shape: hand-ins keep succeeding instead of failing forever, the
  // skip is logged exactly ONCE per claim (not once per observe), and the
  // too-big inbox stays (never folded into an unreadable body).
  const warnings: string[] = [];
  initLogger({ info() {}, warn: (msg) => warnings.push(msg), error() {} });
  try {
    await s.handIn(io, "fold-2", grown, deps);
    await s.handIn(io, "fold-2", grown, deps); // crosses compactionBytes; body+inbox estimate > bound: compaction skipped
    for (let i = 0; i < 3; i += 1) await s.handIn(io, "fold-2", grown, deps);
  } finally {
    resetLogger();
  }
  assert.equal(warnings.length, 1, "exactly one skip warning is logged for the claim");
  assert.match(warnings[0]!, /keeps its .* inbox/);
  assert.ok(exists(s.inboxPath("fold-2")), "the too-big inbox stays (never folded into an unreadable body)");
  const claim = await s.claimsFor(io).load("fold-2");
  assert.deepEqual(identityMultiset(claim), identityMultiset(await s.claimsFor(io).load("fold-2")));
  assert.deepEqual(claim?.entry.turns.map((t) => t.content), [`seed ${"x".repeat(400)}`, `next ${"y".repeat(400)}`]);
  s.cleanup();
});

test("an oversized claim still accepts drain progress and ends smaller", async () => {
  const io = wallIo({ wallChars: 1_000_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  const ownerId = "drain-fold";
  const deps = { drainBoundBytes: 1500 };
  const a = turn(`stay ${"x".repeat(400)}`);
  const b = turn(`extract ${"y".repeat(400)}`);
  const c = turn(`late ${"z".repeat(400)}`);
  await s.claim("fold-3", entry([a]));
  await s.handIn(io, "fold-3", entry([a, b]), deps); // inbox ~1.2 KB: under the 8 MB compaction trigger, over the drain bound
  const before = (await s.claimsFor(io).load("fold-3"))!;
  const bodyBytesBefore = statSync(path.join(s.drainDir, bufferSessionFileName("fold-3"))).size
    + (exists(s.inboxPath("fold-3")) ? statSync(s.inboxPath("fold-3")).size : 0);
  // Drainer progress on the oversized claim: seen = everything, remainder = [a] → b extracted.
  await s.claimsFor(io, deps).writeEntry("fold-3", ownerId, entry([a]), entry(before.entry.turns));
  assert.ok(exists(s.inboxPath("fold-3")), "the oversized progress write keeps the inbox");
  const drained = await s.claimsFor(io).drainedTurnsForOwner("fold-3", ownerId);
  assert.deepEqual(drained?.turns, markersOf([b]), "the extracted turn is tombstoned");
  const after = (await s.claimsFor(io).load("fold-3"))!;
  assert.deepEqual(after.entry.turns.map((t) => t.content), [a.content], "the folded view keeps the remainder and drops the extracted turn");
  assert.ok(statSync(path.join(s.drainDir, bufferSessionFileName("fold-3"))).size < bodyBytesBefore, "the progress body ends smaller than body+inbox before");
  // A late arrival during the drain still lands and stays pending; the
  // extracted turn is not resurrected by the kept inbox's replay.
  await s.handIn(io, "fold-3", entry([a, c]), deps);
  const withLate = (await s.claimsFor(io).load("fold-3"))!;
  const lateContents = withLate.entry.turns.map((t) => t.content);
  assert.ok(lateContents.includes(c.content), "the late arrival lands and stays pending");
  assert.ok(!lateContents.includes(b.content), "the extracted turn is not resurrected by inbox replay");
  assert.ok(lateContents.includes(a.content), "the remainder stays pending");
  // Finishing the drain: extracting everything sweeps fully drained records
  // out of the inbox (codex round-2 P1) and the claim acks clean.
  const inboxSizeBefore = exists(s.inboxPath("fold-3")) ? statSync(s.inboxPath("fold-3")).size : 0;
  await s.claimsFor(io, deps).writeEntry("fold-3", ownerId, entry([]), entry(withLate.entry.turns));
  const inboxSizeAfter = exists(s.inboxPath("fold-3")) ? statSync(s.inboxPath("fold-3")).size : 0;
  assert.ok(inboxSizeAfter < inboxSizeBefore, `the sweep shrinks the inbox (${inboxSizeBefore} -> ${inboxSizeAfter} B)`);
  const drainedAll = await s.claimsFor(io).drainedTurnsForOwner("fold-3", ownerId);
  assert.ok((drainedAll?.turns.length ?? 0) > 0, "the newest extraction marker stays for the finish gate");
  const pendingAfter = (await s.claimsFor(io).load("fold-3"))!;
  assert.equal(pendingAfter.entry.turns.length, 0, "nothing stays pending after the sweep — no turn lost or replayed");
  // A second progress write sweeps the last record: nothing left to replay.
  await s.claimsFor(io, deps).writeEntry("fold-3", ownerId, entry([]), entry(withLate.entry.turns));
  assert.ok(!exists(s.inboxPath("fold-3")), "the fully drained records are swept out of the inbox");
  assert.equal(await s.claimsFor(io).ack("fold-3", ownerId), "acked");
  assert.equal(await s.claimsFor(io).isDrained("fold-3"), true, "the finish gate fires after the sweep");
  s.cleanup();
});

test("an oversized progress write whose body write fails leaves the inbox untouched", async () => {
  const io = wallIo({ wallChars: 1_000_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  const deps = { drainBoundBytes: 1500 };
  const a = turn(`moved ${"x".repeat(400)}`);
  const b = turn(`extract ${"y".repeat(400)}`);
  await s.claim("fold-4", entry([a]));
  await s.handIn(io, "fold-4", entry([a, b]), deps);
  const before = (await s.claimsFor(io).load("fold-4"))!;
  const inboxBefore = readFileSync(s.inboxPath("fold-4"), "utf8");
  const failingBody: BufferFileIo = {
    ...io,
    writeChunks: async (filePath: string, chunks: Iterable<string>) => {
      if (!filePath.endsWith(".inbox.jsonl")) throw new Error("simulated body write failure");
      await io.writeChunks!(filePath, chunks);
    },
  };
  await assert.rejects(
    s.claimsFor(failingBody, deps).writeEntry("fold-4", "drain-fold", entry([]), entry(before.entry.turns)),
    /simulated body write failure/,
  );
  assert.equal(readFileSync(s.inboxPath("fold-4"), "utf8"), inboxBefore, "no inbox record is swept before the body is durable");
  s.cleanup();
});

test("an oversized claim records progress when its remainder alone is past the drain bound", async () => {
  const io = wallIo({ wallChars: 1_000_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  const deps = { drainBoundBytes: 1500 };
  const turns = ["a", "b", "c", "d", "e", "f"].map((name) => turn(`${name} ${name.repeat(400)}`));
  await s.claim("fold-5", entry([turns[0]!]));
  await s.handIn(io, "fold-5", entry(turns), deps);
  const before = (await s.claimsFor(io).load("fold-5"))!;
  const remainder = turns.slice(1);
  await s.claimsFor(io, deps).writeEntry("fold-5", "drain-fold", entry(remainder), entry(before.entry.turns));
  const after = (await s.claimsFor(io).load("fold-5"))!;
  assert.deepEqual(after.entry.turns.map((t) => t.content), remainder.map((t) => t.content), "the remainder survives; the extracted turn is gone");
  assert.ok(statSync(path.join(s.drainDir, bufferSessionFileName("fold-5"))).size < 1500, "the body holds no inbox-resident content");
  s.cleanup();
});

test("a failed inbox sweep after an oversized progress write does not reject the committed progress", async () => {
  const io = wallIo({ wallChars: 1_000_000, writes: 0, chunkWrites: 0 });
  const s = setup();
  const deps = { drainBoundBytes: 1500 };
  const [a, b, c] = ["a", "b", "c"].map((name) => turn(`${name} ${name.repeat(400)}`));
  await s.claim("fold-6", entry([a!]));
  await s.handIn(io, "fold-6", entry([a!, b!]), deps);
  await s.handIn(io, "fold-6", entry([a!, b!, c!]), deps);
  const before = (await s.claimsFor(io).load("fold-6"))!;
  const failingSweep: BufferFileIo = {
    ...io,
    writeChunks: async (filePath: string, chunks: Iterable<string>) => {
      if (filePath.endsWith(".inbox.jsonl")) throw new Error("simulated sweep failure");
      await io.writeChunks!(filePath, chunks);
    },
  };
  await s.claimsFor(failingSweep, deps).writeEntry("fold-6", "drain-fold", entry([c!]), entry(before.entry.turns));
  const after = (await s.claimsFor(io).load("fold-6"))!;
  assert.deepEqual(after.entry.turns.map((t) => t.content), [c!.content], "the committed progress stands and nothing resurrects");
  s.cleanup();
});
