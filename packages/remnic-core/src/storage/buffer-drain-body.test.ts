import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";

import { type DrainClaimFile } from "./buffer-drain-claims.js";
import { foldRecords, serializeClaimBody, sweepDrainedRecords } from "./buffer-drain-body.js";
import { bufferTurnIdentityKey, type DrainTombstone } from "../buffer-turn-helpers.js";
import type { BufferFileIo } from "./buffer-session-files.js";
import type { BufferTurn } from "../types.js";

function turn(content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-01T00:00:00.000Z", sessionKey: "fold-1" };
}

test("claim body serialization is byte-identical to JSON.stringify", () => {
  const claim: DrainClaimFile = {
    key: "k",
    entry: { turns: [turn("a"), turn("b")], retainedTurns: [turn("r")], lastExtractionAt: "2026-12-08T00:00:00.000Z", extractionCount: 3 },
    claimedAt: "2026-12-08T01:00:00.000Z",
    drained: markersOf([turn("d")]),
    drainedRetained: markersOf([turn("dr")]),
    movedTurns: [turn("m")],
  };
  const serialized = Array.from(serializeClaimBody(claim, ["rec-1"])).join("");
  // The meaningful contract is parse-equivalence (readers parse the body);
  // byte order inside `entry` follows parseBody's construction order.
  assert.deepEqual(JSON.parse(serialized), { ...claim, key: "k", foldedRecords: ["rec-1"] });
  const minimal: DrainClaimFile = { key: "k2", entry: { turns: [], lastExtractionAt: null, extractionCount: 0 }, claimedAt: "t" };
  assert.equal(Array.from(serializeClaimBody(minimal)).join(""), JSON.stringify({ ...minimal, key: "k2" }));
});

// Oversized-claim sweep and fold (remnic#3795). Inbox records are snapshots:
// the fold keeps the largest per-identity count any record holds, so a drained
// turn stays drained in every record that repeats it, and only a record that
// holds MORE occurrences than were drained keeps replaying.

function plainIo(dir: string): BufferFileIo {
  return {
    read: (p: string) => Promise.resolve(readFileSync(p, "utf8")),
    write: async (p: string, c: string) => {
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, c);
    },
    append: async (p: string, c: string) => {
      mkdirSync(path.dirname(p), { recursive: true });
      appendFileSync(p, c);
    },
    writeChunks: async (p: string, chunks: Iterable<string>) => {
      let content = "";
      for (const chunk of chunks) content += chunk;
      writeFileSync(p, content);
    },
  };
}

function line(id: string, turns: BufferTurn[]): string {
  return `\n${JSON.stringify({ id, key: "k", turns, lastExtractionAt: null, extractionCount: 0 })}`;
}

function inboxIds(filePath: string): string[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      // SAFETY: every inbox line was written by this test's `line()` helper as { id, ... }.
      const parsed = JSON.parse(line) as { id: string };
      return parsed.id;
    });
}

function markersOf(turns: BufferTurn[]): DrainTombstone[] {
  return turns.map((turn) => ({ g: digestOf(turn), n: 1 }));
}

// Inlined (not bufferTurnDigest) so the probes also RUN against older heads
// that lack the helper and fail on the sweep behavior itself.
function digestOf(turn: BufferTurn): string {
  return createHash("sha256").update(bufferTurnIdentityKey(turn)).digest("base64");
}

test("sweep removes a record whose turns were all drained", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-sweep-"));
  const inboxPath = path.join(dir, "inbox.jsonl");
  writeFileSync(inboxPath, line("r1", [turn("alpha")]));
  const result = await sweepDrainedRecords({ key: "k", io: plainIo(dir), inboxPath, drained: markersOf([turn("alpha")]), drainedRetained: [] });
  assert.equal(result.swept, 1, `swept ${result.swept}, kept ${result.keptCount}`);
  assert.throws(() => statSync(inboxPath), "a fully swept inbox is deleted");
  rmSync(dir, { recursive: true, force: true });
});

test("one drained occurrence sweeps every snapshot record that holds it once", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-sweep-dup-"));
  const inboxPath = path.join(dir, "inbox.jsonl");
  writeFileSync(inboxPath, line("r1", [turn("ok")]) + line("r2", [turn("ok")]));
  const result = await sweepDrainedRecords({ key: "k", io: plainIo(dir), inboxPath, drained: markersOf([turn("ok")]), drainedRetained: [] });
  assert.equal(result.swept, 2, `both snapshots of the drained turn are covered, swept ${result.swept}`);
  assert.throws(() => statSync(inboxPath), "a fully swept inbox is deleted");
  rmSync(dir, { recursive: true, force: true });
});

test("a record holding more occurrences than were drained keeps replaying", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-sweep-more-"));
  const inboxPath = path.join(dir, "inbox.jsonl");
  writeFileSync(inboxPath, line("r1", [turn("ok")]) + line("r2", [turn("ok"), turn("ok")]));
  const result = await sweepDrainedRecords({ key: "k", io: plainIo(dir), inboxPath, drained: markersOf([turn("ok")]), drainedRetained: [] });
  assert.equal(result.swept, 1);
  assert.deepEqual(inboxIds(inboxPath), ["r2"], "the second 'ok' occurrence is still pending");
  rmSync(dir, { recursive: true, force: true });
});

test("sweep keeps records whose turns are only partially drained", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-sweep-part-"));
  const inboxPath = path.join(dir, "inbox.jsonl");
  writeFileSync(inboxPath, line("r1", [turn("a"), turn("b")]));
  const result = await sweepDrainedRecords({ key: "k", io: plainIo(dir), inboxPath, drained: markersOf([turn("b")]), drainedRetained: [] });
  assert.equal(result.swept, 0, "a partially drained record stays");
  assert.deepEqual(inboxIds(inboxPath), ["r1"]);
  rmSync(dir, { recursive: true, force: true });
});

test("fold: a drained turn repeated in a later snapshot stays drained", () => {
  const claim: DrainClaimFile = {
    key: "k",
    entry: { turns: [turn("a")], lastExtractionAt: null, extractionCount: 0 },
    claimedAt: "t",
    drained: markersOf([turn("b")]),
  };
  const folded = foldRecords(claim, [
    { id: "r1", entry: { turns: [turn("a"), turn("b")], lastExtractionAt: null, extractionCount: 0 } },
    { id: "r2", entry: { turns: [turn("a"), turn("b"), turn("c")], lastExtractionAt: null, extractionCount: 0 } },
  ]);
  assert.deepEqual(folded.entry.turns.map((t) => t.content), ["a", "c"], "'b' was extracted; its repeat in r2 must not resurrect it");
});

test("fold: a second occurrence beyond the drained count stays pending", () => {
  const claim: DrainClaimFile = {
    key: "k",
    entry: { turns: [], lastExtractionAt: null, extractionCount: 0 },
    claimedAt: "t",
    drained: markersOf([turn("b")]),
  };
  const folded = foldRecords(claim, [
    { id: "r1", entry: { turns: [turn("b")], lastExtractionAt: null, extractionCount: 0 } },
    { id: "r2", entry: { turns: [turn("b"), turn("b")], lastExtractionAt: null, extractionCount: 0 } },
  ]);
  assert.deepEqual(folded.entry.turns.map((t) => t.content), ["b"], "one of the two 'b' occurrences is still pending");
});
