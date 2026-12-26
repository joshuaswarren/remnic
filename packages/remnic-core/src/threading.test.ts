import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ThreadingManager } from "./threading.js";
import type { BufferTurn, ConversationThread } from "./types.js";

function turn(sessionKey: string, content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-04T10:00:00.000Z", sessionKey };
}

async function makeThreading(): Promise<{ threading: ThreadingManager; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "remnic-threads-"));
  return { threading: new ThreadingManager(dir), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("the state being inserted is never evicted, even with every older session in flight", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const realSave = threading.saveThread.bind(threading);
    const floodGate = Promise.withResolvers<void>();
    const allEntered = Promise.withResolvers<void>();
    let entered = 0;
    threading.saveThread = async (thread: ConversationThread): Promise<void> => {
      if (thread.sessionKey?.startsWith("flood-")) {
        entered += 1;
        if (entered === 512) allEntered.resolve();
        await floodGate.promise;
      }
      await realSave(thread);
    };

    // Park all 512 flood sessions inside saveThread so every one of their run
    // states is in-flight while the next session inserts its own.
    const floodRuns: Promise<ConversationThread["id"]>[] = [];
    for (let i = 0; i < 512; i++) {
      floodRuns.push(threading.processTurn(turn(`flood-${i}`, `flood ${i}`), []));
    }
    await allEntered.promise;

    // The new session's state is the map's last entry and not yet registered
    // in-flight when runStateFor's eviction loop runs; eviction must skip it
    // or this turn's state is orphaned and the follow-up turn forks a new
    // thread (PRRT_kwDORJXyws6ztlO2).
    const idN1 = await threading.processTurn(turn("session-new", "n1"), []);
    const idN2 = await threading.processTurn(turn("session-new", "n2"), []);
    assert.equal(idN2, idN1, "follow-up turn must append to the same thread");

    floodGate.resolve();
    await Promise.all(floodRuns);
  } finally {
    await cleanup();
  }
});

test("a recently used session is not evicted FIFO when the cap overflows", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const threadA = await threading.processTurn(turn("session-a", "a1"), []);
    // Fill the map to exactly the cap with inactive sessions (session-a is
    // now the OLDEST entry).
    for (let i = 0; i < 511; i++) {
      await threading.processTurn(turn(`flood-${i}`, `flood ${i}`), []);
    }
    // Touch session-a: under LRU this makes it the most recent entry; under
    // FIFO it stays oldest and the next insertion evicts it.
    await threading.processTurn(turn("session-a", "a2"), ["episode-a2"]);
    await threading.processTurn(turn("flood-new", "the straw"), []);

    const idA3 = await threading.processTurn(turn("session-a", "a3"), ["episode-a3"]);
    assert.equal(idA3, threadA, "a just-used session must not be evicted before inactive ones");
    assert.ok((await threading.loadThread(threadA))?.episodeIds.includes("episode-a2"));
  } finally {
    await cleanup();
  }
});

test("concurrent turns for two sessions never share thread run state", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const realSave = threading.saveThread.bind(threading);
    const aSaveEntered = Promise.withResolvers<void>();
    const aGate = Promise.withResolvers<void>();
    let holdArmed = false;
    // Hold session A's save open, and only let it resume after session B has
    // run a full processTurn to completion through the shared manager — the
    // exact interleaving a shared run-state slot corrupts.
    threading.saveThread = async (thread: ConversationThread): Promise<void> => {
      if (holdArmed && thread.sessionKey === "session-a") {
        aSaveEntered.resolve();
        await aGate.promise;
      }
      await realSave(thread);
    };
    holdArmed = true;
    const pendingA = threading.processTurn(turn("session-a", "a1"), []);
    await aSaveEntered.promise;
    const idB = await threading.processTurn(turn("session-b", "b1"), []);
    aGate.resolve();
    const idA = await pendingA;

    assert.notEqual(idA, idB);
    assert.equal((await threading.loadThread(idA))?.sessionKey, "session-a");
    assert.equal((await threading.loadThread(idB))?.sessionKey, "session-b");

    // Each session's follow-up turn must append to its OWN thread. With the
    // shared slot, A resumed last and left its session key in the global
    // state, so B's next turn sees "session-a" and starts a fresh thread.
    assert.equal(await threading.processTurn(turn("session-a", "a2"), []), idA);
    assert.equal(await threading.processTurn(turn("session-b", "b2"), []), idB);
  } finally {
    await cleanup();
  }
});

test("an in-flight session survives a 512-session flood arriving mid-await", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const threadA = await threading.processTurn(turn("session-a", "a1"), []);

    const realSave = threading.saveThread.bind(threading);
    const gate = Promise.withResolvers<void>();
    const a2SaveEntered = Promise.withResolvers<void>();
    let floodArmed = false;
    threading.saveThread = async (thread: ConversationThread): Promise<void> => {
      if (floodArmed && thread.id === threadA) {
        a2SaveEntered.resolve();
        await gate.promise;
      }
      await realSave(thread);
    };
    floodArmed = true;
    const secondTurn = threading.processTurn(turn("session-a", "a2"), ["episode-a2"]);
    await a2SaveEntered.promise;

    // Session A is parked inside saveThread. 512 other sessions insert their
    // run state while it waits; eviction must not take an in-flight session's
    // state, or A's thread id is lost and its next turn starts a new thread.
    for (let i = 0; i < 512; i++) {
      await threading.processTurn(turn(`flood-${i}`, `flood ${i}`), []);
    }
    gate.resolve();

    const idA2 = await secondTurn;
    assert.equal(idA2, threadA, "resumed turn must still own its session's thread");
    const idA3 = await threading.processTurn(turn("session-a", "a3"), ["episode-a3"]);
    assert.equal(idA3, threadA);
    assert.ok((await threading.loadThread(threadA))?.episodeIds.includes("episode-a2"));
  } finally {
    await cleanup();
  }
});

function turnAt(sessionKey: string, content: string, timestamp: string): BufferTurn {
  return { role: "user", content, timestamp, sessionKey };
}

test("an unparseable turn timestamp starts a new thread instead of joining the current one", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const idA = await threading.processTurn(turn("sess", "a1"), []);

    // The timestamp cannot establish temporal adjacency to the previous
    // turn; failing closed into a fresh thread keeps an unrelated turn out
    // of the live conversation thread.
    const idB = await threading.processTurn(
      turnAt("sess", "bad-ts", "not-a-timestamp"),
      [],
    );
    assert.notEqual(idB, idA);
    assert.equal((await threading.loadThread(idB))?.sessionKey, "sess");
  } finally {
    await cleanup();
  }
});

test("a malformed timestamp does not poison the next turn's gap check", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const idA = await threading.processTurn(
      turnAt("sess", "a1", "2026-11-04T10:00:00.000Z"),
      [],
    );

    // A NaN written into lastTurnTimestamp is falsy, which used to disable
    // the gap check entirely for the following turn.
    await threading.processTurn(turnAt("sess", "bad-ts", "not-a-timestamp"), []);

    // Two hours after the last well-formed turn exceeds the 30-minute gap:
    // this must fork a new thread rather than stick to the stale one.
    const idLate = await threading.processTurn(
      turnAt("sess", "a2", "2026-11-04T12:00:00.000Z"),
      [],
    );
    assert.notEqual(idLate, idA);
  } finally {
    await cleanup();
  }
});

test("a turn exactly at the epoch still seeds the gap check", async () => {
  const { threading, cleanup } = await makeThreading();
  try {
    const idA = await threading.processTurn(
      turnAt("sess", "a1", "1970-01-01T00:00:00.000Z"),
      [],
    );

    // lastTurnTimestamp === 0 is falsy; a truthiness check treated it as
    // "no previous turn" and skipped the gap check for the next turn.
    const idB = await threading.processTurn(
      turnAt("sess", "a2", "1970-01-01T02:00:00.000Z"),
      [],
    );
    assert.notEqual(idB, idA);
  } finally {
    await cleanup();
  }
});
