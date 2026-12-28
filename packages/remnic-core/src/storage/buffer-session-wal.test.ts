/**
 * SQLite-WAL session buffer backend (issue #3867, opt-in
 * `bufferSessionWalEnabled`).
 *
 * Why: `BufferSessionFiles` rewrites a session's ENTIRE turn array on every
 * observe-path save; at tens of MB per hot session that was the dominant
 * per-turn write cost. `BufferSessionWal` persists each save as one WAL
 * commit row instead — no whole-file rewrite exists.
 *
 * Bounds pinned here:
 *   - save/load round-trips entries and no `s-*.json` files appear under
 *     `state/buffer/`;
 *   - leftover session files fold into rows once (rows win) and are retired;
 *   - the drain-claim protocol still works against row content (claim body
 *     durable BEFORE the row retires; claimed saves hand over);
 *   - `reconcile` prunes rows whose keys left the state, atomically;
 *   - sealed rows refuse to read without the key (Locked/Decrypt propagate);
 *   - `saveAdmissionIdempotency` round-trips keys + order.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BufferSessionFiles, bufferSessionFileName } from "./buffer-session-files.js";
import { BufferSessionWal, type BufferSessionWalCrypto } from "./buffer-session-wal.js";
import {
  decryptFileBody,
  encryptFileBody,
  filePathAad,
  isEncryptedFile,
  SecureStoreLockedError,
} from "../secure-store/secure-fs.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import type { BufferEntryState, BufferTurn } from "../types.js";
import type { DrainLease } from "./buffer-drain-claims.js";

const plaintextCrypto: BufferSessionWalCrypto = {
  seal: (content) => Buffer.from(content),
  open: (blob) => Buffer.from(blob),
};

function keyedCrypto(key: Buffer | null, baseDir: string): BufferSessionWalCrypto {
  return {
    seal: (content, aadPath) =>
      key === null ? Buffer.from(content) : encryptFileBody(content, key, filePathAad(aadPath, baseDir)),
    open: (blob, aadPath) => {
      if (!isEncryptedFile(blob)) return Buffer.from(blob);
      if (key === null) throw new SecureStoreLockedError("test: keyless reader");
      return decryptFileBody(blob, key, filePathAad(aadPath, baseDir));
    },
  };
}

/** Plain-fs io mirroring RecordingIo's contract without the streaming. */
const io = {
  async read(filePath: string): Promise<string> {
    const { readFile } = await import("node:fs/promises");
    return readFile(filePath, "utf8");
  },
  async write(filePath: string, content: string): Promise<void> {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, content);
  },
  async append(filePath: string, content: string): Promise<void> {
    const { appendFile, mkdir } = await import("node:fs/promises");
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, content);
  },
};

/** Cross a millisecond boundary so file-mtime vs row-updated_ms ordering is deterministic. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function turn(content: string, sessionKey = "pi:wal"): BufferTurn {
  return { role: "user", content, timestamp: "2026-12-20T00:00:00.000Z", sessionKey };
}

function entry(turns: BufferTurn[]): BufferEntryState {
  return { turns, lastExtractionAt: null, extractionCount: 1 };
}

function newWal(crypto: BufferSessionWalCrypto = plaintextCrypto) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-"));
  return {
    wal: BufferSessionWal.open(stateDir, io, crypto),
    stateDir,
    bufferDir: path.join(stateDir, "buffer"),
    cleanup: () => rmSync(stateDir, { recursive: true, force: true }),
  };
}

function lease(ownerId = "drain-1"): DrainLease {
  return {
    ownerId,
    pid: process.pid,
    host: "test-host",
    acquiredAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    leaseMs: 60_000,
  };
}

function jsonFilesUnder(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
}

test("save/load round-trips entries with no per-session .json files", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    await wal.save("pi:alpha", entry([turn("a1", "pi:alpha"), turn("a2", "pi:alpha")]));
    await wal.save("pi:beta", entry([turn("b1", "pi:beta")]));

    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:alpha"]?.turns.length, 2);
    assert.equal(loaded.entries?.["pi:beta"]?.turns.length, 1);
    assert.equal(
      loaded.entries?.["pi:alpha"]?.turns[0]?.content,
      "a1",
      "round trip must preserve turn order and content",
    );

    const leftovers = jsonFilesUnder(bufferDir);
    assert.deepEqual(leftovers, [], `no session .json files may remain; saw ${leftovers.join(",")}`);
    assert.ok(statSync(path.join(bufferDir, "sessions.sqlite")).isFile());
  } finally {
    cleanup();
  }
});

test("repeated saves stay row-only (the append-only contract)", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    for (let i = 0; i < 5; i++) {
      await wal.save("pi:grow", entry(Array.from({ length: i + 1 }, (_, j) => turn(`t${j}`, "pi:grow"))));
    }
    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:grow"]?.turns.length, 5);
    assert.deepEqual(jsonFilesUnder(bufferDir), []);
  } finally {
    cleanup();
  }
});

test("leftover session files fold into rows once and are retired", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-mig-"));
  try {
    // Seed the legacy file backend's state.
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:legacy", entry([turn("old1", "pi:legacy")]));
    await files.save("pi:both", entry([turn("file-version", "pi:both")]));

    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    // A row predating the migration wins over a same-key file (crash-safe).
    await tick();
    await wal.save("pi:both", entry([turn("row-version", "pi:both")]));

    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:legacy"]?.turns[0]?.content, "old1");
    assert.equal(
      loaded.entries?.["pi:both"]?.turns[0]?.content,
      "row-version",
      "the row must win over the leftover file for the same key",
    );

    const leftovers = jsonFilesUnder(path.join(stateDir, "buffer"));
    assert.deepEqual(leftovers, [], `imported files must be retired; saw ${leftovers.join(",")}`);

    // Second load: rows are authoritative, fold never re-runs.
    const again = await wal.load();
    assert.equal(again.entries?.["pi:legacy"]?.turns.length, 1);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("stale session files retire even when every key already has a row", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-stale-"));
  try {
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:stale", entry([turn("file-version", "pi:stale")]));

    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    // A row already exists (crash after putRow but before retire, or a
    // rollback): the fold imports nothing, yet the stale files must still
    // retire. The file predates the row, so its content is provably durable.
    await tick();
    await wal.save("pi:stale", entry([turn("row-version", "pi:stale")]));

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:stale"]?.turns[0]?.content,
      "row-version",
      "the row must win over the stale file",
    );
    assert.deepEqual(
      jsonFilesUnder(path.join(stateDir, "buffer")),
      [],
      "leftover files must retire even when nothing was imported",
    );

    // A second load must not re-read them either.
    await wal.load();
    assert.deepEqual(jsonFilesUnder(path.join(stateDir, "buffer")), []);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a session file newer than its row is kept (file-mode writer during rollout)", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-freshfile-"));
  try {
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:fresh", entry([turn("file-version", "pi:fresh")]));

    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await wal.save("pi:fresh", entry([turn("row-version", "pi:fresh")]));
    // A file-mode process writes AFTER the row: the file may hold turns the
    // row never saw, so load() must not retire it.
    await tick();
    await files.save("pi:fresh", entry([turn("file-version-2", "pi:fresh")]));

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:fresh"]?.turns[0]?.content,
      "row-version",
      "the row still wins the in-memory merge",
    );
    assert.deepEqual(
      jsonFilesUnder(path.join(stateDir, "buffer")),
      [bufferSessionFileName("pi:fresh")],
      "a file newer than its row must survive retirement",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a session file in the same millisecond tick as its row is kept (ambiguous ordering)", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-sametick-"));
  try {
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:tick", entry([turn("file-version-2", "pi:tick")]));

    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await wal.save("pi:tick", entry([turn("row-version", "pi:tick")]));

    // Construct the exact same-tick collapse: filesystems whose mtime quantum
    // is coarser than Date.now() store a strictly-newer file at the row's own
    // millisecond, and retirement must read that as ambiguous, not old. A
    // whole-second Date lands an exact-millisecond mtime (a fractional one
    // loses sub-microsecond precision through the utimes float conversion);
    // the row's stamp is pinned to the same tick directly.
    const tickMs = Math.floor(Date.now() / 1000) * 1000;
    const fileName = bufferSessionFileName("pi:tick");
    const stamp = new Date(tickMs);
    utimesSync(path.join(stateDir, "buffer", fileName), stamp, stamp);
    const db = openBetterSqlite3(path.join(stateDir, "buffer", "sessions.sqlite"));
    try {
      db.prepare("UPDATE sessions SET updated_ms = ? WHERE key = ?").run(tickMs, "pi:tick");
      // Effective updated_ms lives on session_state for append-shaped
      // rows — pin it too or the COALESCE read sees the un-pinned stamp.
      db.prepare("UPDATE session_state SET updated_ms = ? WHERE key = ?").run(tickMs, "pi:tick");
    } finally {
      db.close();
    }

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:tick"]?.turns[0]?.content,
      "row-version",
      "the row still wins the in-memory merge",
    );
    assert.deepEqual(
      jsonFilesUnder(path.join(stateDir, "buffer")),
      [fileName],
      "a same-tick file is ambiguous, not provably old — it must survive",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("load skips a row whose key is claimed (crash between claim body and row delete)", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    await wal.save("pi:claim", entry([turn("c1", "pi:claim")]));
    const outcome = await wal.claims.claimFromSessionFile("pi:claim", lease());
    assert.equal(outcome, "claimed");

    // Crash window: writeClaimBody landed but deleteEntry never ran, so the
    // pre-claim row is still in sessions beside the claim tombstone. Its
    // updated_ms predates the claim's claimedAt — that is what marks it as
    // the stale pre-claim copy rather than a fresh post-drain save.
    // plaintextCrypto seals as identity, so the row body is plain JSON.
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    try {
      db.prepare("INSERT INTO sessions (key, updated_ms, rev, body) VALUES (?, ?, ?, ?)").run(
        "pi:claim",
        Date.now() - 60_000,
        1,
        Buffer.from(
          JSON.stringify({ key: "pi:claim", turns: [turn("ghost", "pi:claim")] }),
          "utf8",
        ),
      );
    } finally {
      db.close();
    }

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:claim"],
      undefined,
      "a claimed key's leftover row must not resurrect drained turns",
    );
    const claim = await wal.claims.load("pi:claim");
    assert.equal(claim?.entry.turns[0]?.content, "c1", "the claim body stays authoritative");
    void stateDir;
  } finally {
    cleanup();
  }
});

test("load keeps a row written after its claim (fresh post-drain save)", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    await wal.save("pi:claim", entry([turn("c1", "pi:claim")]));
    const outcome = await wal.claims.claimFromSessionFile("pi:claim", lease());
    assert.equal(outcome, "claimed");

    // The drained save path writes the row BEFORE releasing the claim: a
    // crash in between leaves a row NEWER than claimedAt. Those turns are
    // fresh work the drain never saw and must still load.
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    try {
      db.prepare("INSERT INTO sessions (key, updated_ms, rev, body) VALUES (?, ?, ?, ?)").run(
        "pi:claim",
        Date.now() + 60_000,
        2,
        Buffer.from(
          JSON.stringify({ key: "pi:claim", turns: [turn("fresh", "pi:claim")] }),
          "utf8",
        ),
      );
    } finally {
      db.close();
    }

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:claim"]?.turns[0]?.content,
      "fresh",
      "a row newer than the claim holds turns the drain never saw",
    );
  } finally {
    cleanup();
  }
});

test("staged CAS never retires a row rewritten by a concurrent same-ms save", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    await wal.save("pi:cas", entry([turn("v1", "pi:cas")]));

    // Stage like the claim path: read the row's revision, then a CONCURRENT
    // connection (a second process's store) rewrites the row before the CAS
    // delete lands. updated_ms is forced to the staged millisecond — the
    // only thing allowed to distinguish the rows is the monotonic rev.
    const stagedDb = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    // SAFETY: the prepared statement selects exactly `rev` and `updated_ms`,
    // so the row is { rev, updated_ms }.
    const staged = stagedDb
      .prepare("SELECT rev, updated_ms FROM sessions WHERE key = ?")
      .get("pi:cas") as { rev: number; updated_ms: number };
    stagedDb.close();

    const concurrent = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await concurrent.save("pi:cas", entry([turn("v2", "pi:cas")]));

    // Pin the concurrent row's timestamp onto the staged millisecond: under
    // the old `updated_ms = ?` compare this row read as identical to the
    // staged copy and the claim CAS would delete v2's turns.
    const pin = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    pin.prepare("UPDATE sessions SET updated_ms = ? WHERE key = ?").run(staged.updated_ms, "pi:cas");
    const cas = pin
      .prepare("DELETE FROM sessions WHERE key = ? AND rev = ?")
      .run("pi:cas", staged.rev);
    assert.equal(cas.changes, 0, "the rewritten row must survive the staged CAS delete");
    // SAFETY: the prepared statement selects exactly `rev` and `body`, so
    // the row is { rev, body }.
    const row = pin.prepare("SELECT rev, body FROM sessions WHERE key = ?").get("pi:cas") as {
      rev: number;
      body: Buffer;
    };
    assert.notEqual(row.rev, staged.rev, "every write draws a fresh revision");
    assert.match(row.body.toString("utf8"), /v2/, "the concurrent save's turns survive");
    pin.close();
  } finally {
    cleanup();
  }
});

test("loadReadOnly rejects when the readonly open fails instead of opening read-write", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-"));
  const bufferDir = path.join(stateDir, "buffer");
  try {
    // A db path that exists but cannot be opened as a database — the
    // readonly open throws, and the strict-dry-run contract says that
    // failure surfaces rather than falling back to a read-write handle.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(bufferDir, "sessions.sqlite"), { recursive: true });
    const before = readdirSync(stateDir, { recursive: true }).sort();

    const wal = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    await assert.rejects(wal.loadReadOnly());
    assert.deepEqual(
      readdirSync(stateDir, { recursive: true }).sort(),
      before,
      "dry-run must not create or write files to recover an unopenable db",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("claim stages row content into a durable claim before retiring the row", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    await wal.save("pi:claim", entry([turn("c1", "pi:claim"), turn("c2", "pi:claim")]));

    const outcome = await wal.claims.claimFromSessionFile("pi:claim", lease());
    assert.equal(outcome, "claimed");

    const claim = await wal.claims.load("pi:claim");
    assert.ok(claim, "the claim body must be durable in state/buffer/drain/");
    assert.equal(claim.entry.turns.length, 2);
    assert.equal(claim.claimedAt.length > 0, true);

    // The row is retired: a fresh load no longer surfaces the session.
    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:claim"], undefined);
    // And no session file leaked into the buffer dir.
    assert.equal(
      readdirSync(bufferDir).includes(bufferSessionFileName("pi:claim")),
      false,
      "the WAL claim path must not materialize a session file",
    );
    // The claim files live under drain/ — the shared protocol dir.
    assert.equal(wal.isClaimed("pi:claim"), true);
    void stateDir;
  } finally {
    cleanup();
  }
});

test("saving a claimed session hands over into the claim, not a new row", async () => {
  const { wal, cleanup } = newWal();
  try {
    await wal.save("pi:hand", entry([turn("h1", "pi:hand")]));
    assert.equal(await wal.claims.claimFromSessionFile("pi:hand", lease()), "claimed");

    const outcome = await wal.save("pi:hand", entry([turn("h2", "pi:hand")]));
    assert.equal(outcome.status, "handed_over");

    const claim = await wal.claims.load("pi:hand");
    const contents = (claim?.entry.turns ?? []).map((t) => t.content);
    assert.ok(contents.includes("h1") && contents.includes("h2"), `claim must hold both turns; saw ${contents}`);
  } finally {
    cleanup();
  }
});

test("reconcile upserts live keys and prunes stale rows in one transaction", async () => {
  const { wal, cleanup } = newWal();
  try {
    await wal.save("pi:keep", entry([turn("k1", "pi:keep")]));
    await wal.save("pi:stale", entry([turn("s1", "pi:stale")]));

    await wal.reconcile({
      turns: [turn("k1", "pi:keep"), turn("k2", "pi:keep")],
      lastExtractionAt: null,
      extractionCount: 2,
      entries: { "pi:keep": entry([turn("k1", "pi:keep"), turn("k2", "pi:keep")]) },
    });

    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:keep"]?.turns.length, 2);
    assert.equal(loaded.entries?.["pi:stale"], undefined, "stale row must be pruned");
  } finally {
    cleanup();
  }
});

test("remove deletes a session row idempotently", async () => {
  const { wal, cleanup } = newWal();
  try {
    await wal.save("pi:gone", entry([turn("g1", "pi:gone")]));
    await wal.remove("pi:gone");
    await wal.remove("pi:gone");
    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:gone"], undefined);
  } finally {
    cleanup();
  }
});

test("admission idempotency round-trips keys and order through the ring rows", async () => {
  const { wal, cleanup } = newWal();
  try {
    await wal.saveAdmissionIdempotency({
      turns: [],
      lastExtractionAt: null,
      extractionCount: 0,
      admissionIdempotency: { "sess-a": 3, "sess-b": 1 },
      admissionIdempotencyOrder: ["sess-a", "sess-b"],
    });
    const loaded = await wal.load();
    assert.deepEqual(
      loaded.admissionIdempotency ? { ...loaded.admissionIdempotency } : undefined,
      { "sess-a": 3, "sess-b": 1 },
    );
    assert.deepEqual(loaded.admissionIdempotencyOrder, ["sess-a", "sess-b"]);

    // Clearing removes the rows.
    await wal.saveAdmissionIdempotency({ turns: [], lastExtractionAt: null, extractionCount: 0 });
    const cleared = await wal.load();
    assert.equal(cleared.admissionIdempotency, undefined);
  } finally {
    cleanup();
  }
});

test("sealed rows store ciphertext on disk and refuse a keyless reader", async () => {
  const key = Buffer.alloc(32, 7);
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-seal-"));
  try {
    const wal = BufferSessionWal.open(stateDir, io, keyedCrypto(key, stateDir));
    await wal.save("pi:sealed", entry([turn("secret-body", "pi:sealed")]));

    // The persisted blob is ciphertext: no plaintext turn bytes in the db.
    const db = openBetterSqlite3(path.join(stateDir, "buffer", "sessions.sqlite"));
    // SAFETY: better-sqlite3 .get returns unknown; the prepared statement
    // selects only `body`, so the row is exactly { body }.
    const row = db.prepare("SELECT body FROM sessions WHERE key = ?").get("pi:sealed") as { body: Buffer };
    assert.ok(isEncryptedFile(row.body), "the row blob must carry the sealed magic header");
    assert.equal(row.body.includes(Buffer.from("secret-body")), false);
    db.close();

    // Same key: readable. No key: the sealed row must fail loudly, never
    // read as "empty" (a keyless reader must not flatten live state).
    const reopened = BufferSessionWal.open(stateDir, io, keyedCrypto(key, stateDir));
    assert.equal((await reopened.load()).entries?.["pi:sealed"]?.turns[0]?.content, "secret-body");
    const keyless = BufferSessionWal.open(stateDir, io, keyedCrypto(null, stateDir));
    await assert.rejects(() => keyless.load(), SecureStoreLockedError);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("loadReadOnly merges rows and legacy files without migrating or creating the db", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-peek-"));
  try {
    // Legacy file state only: no sessions.sqlite exists yet.
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:legacy", entry([turn("old1", "pi:legacy")]));

    const peek = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    const loaded = await peek.loadReadOnly();
    assert.equal(loaded.entries?.["pi:legacy"]?.turns[0]?.content, "old1");
    assert.deepEqual(
      jsonFilesUnder(path.join(stateDir, "buffer")),
      [bufferSessionFileName("pi:legacy")],
      "dry-run inspection must not retire session files",
    );
    assert.equal(
      existsSync(path.join(stateDir, "buffer", "sessions.sqlite")),
      false,
      "inspection must not create the WAL database",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("loadReadOnly reads existing rows without writes or retirement", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-peek2-"));
  try {
    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await wal.save("pi:row", entry([turn("row-version", "pi:row")]));
    // A file-mode writer's newer session file for the same key.
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:row", entry([turn("file-version", "pi:row")]));

    const peek = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    const loaded = await peek.loadReadOnly();
    assert.equal(loaded.entries?.["pi:row"]?.turns[0]?.content, "row-version");
    assert.deepEqual(
      jsonFilesUnder(path.join(stateDir, "buffer")),
      [bufferSessionFileName("pi:row")],
      "inspection must not retire files load() would keep",
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

function countingCrypto(base: BufferSessionWalCrypto) {
  let opened = 0;
  const crypto: BufferSessionWalCrypto = {
    seal: (content, aadPath) => base.seal(content, aadPath),
    open: (blob, aadPath) => {
      opened += 1;
      return base.open(blob, aadPath);
    },
  };
  return { crypto, opens: () => opened };
}

test("peekCounts answers pending turn counts without decrypting a single body", async () => {
  const { wal, stateDir, cleanup } = newWal(plaintextCrypto);
  try {
    await wal.save("pi:alpha", entry([turn("a1", "pi:alpha"), turn("a2", "pi:alpha")]));
    await wal.save("pi:beta", {
      turns: [turn("b1", "pi:beta")],
      lastExtractionAt: null,
      extractionCount: 0,
      retainedTurns: [turn("r1", "pi:beta"), turn("r2", "pi:beta"), turn("r3", "pi:beta")],
    });

    // Any body decrypt on the peek path would trip the counter.
    const counter = countingCrypto(plaintextCrypto);
    const peek = BufferSessionWal.openReadOnly(stateDir, io, counter.crypto);
    const counts = await peek.peekCounts();
    assert.equal(counts.get("pi:alpha")?.turns, 2);
    assert.equal(counts.get("pi:alpha")?.retainedTurns, 0);
    assert.equal(counts.get("pi:beta")?.turns, 1);
    assert.equal(counts.get("pi:beta")?.retainedTurns, 3);
    assert.equal(counter.opens(), 0, "peekCounts must not decrypt any session body");
  } finally {
    cleanup();
  }
});

test("peekCounts parses an uncounted row once, and again only after the row changes", async () => {
  const { wal, stateDir, cleanup } = newWal(plaintextCrypto);
  try {
    await wal.save("pi:old", entry([turn("a1", "pi:old"), turn("a2", "pi:old")]));
    // The shape of a row written before the count columns existed.
    const uncount = (): void => {
      const db = openBetterSqlite3(path.join(stateDir, "buffer", "sessions.sqlite"));
      db.exec("UPDATE sessions SET turn_count = NULL, retained_turn_count = NULL; DELETE FROM session_state;");
      db.close();
    };
    uncount();
    const counter = countingCrypto(plaintextCrypto);
    // A fresh store per peek, like the backlog poll.
    const peek = async () => (await BufferSessionWal.openReadOnly(stateDir, io, counter.crypto).peekCounts()).get("pi:old");
    assert.equal((await peek())?.turns, 2);
    assert.equal(counter.opens(), 1);
    assert.equal((await peek())?.turns, 2);
    assert.equal(counter.opens(), 1, "an unchanged row is not parsed again");

    await wal.save("pi:old", entry([turn("b1", "pi:old")]));
    uncount();
    assert.equal((await peek())?.turns, 1, "a new revision is counted again");
    assert.equal(counter.opens(), 2);
  } finally {
    cleanup();
  }
});

test("peekCounts creates no database and returns empty when none exists", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-peekc-"));
  try {
    const peek = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    const counts = await peek.peekCounts();
    assert.equal(counts.size, 0);
    assert.equal(existsSync(path.join(stateDir, "buffer", "sessions.sqlite")), false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("peekCounts honors claim tombstones like loadReadOnly does", async () => {
  const { wal, cleanup } = newWal(plaintextCrypto);
  try {
    await wal.save("pi:claimed", entry([turn("c1", "pi:claimed")]));
    await wal.save("pi:fresh", entry([turn("f1", "pi:fresh")]));
    // Stale pre-claim row: tombstone claimed AFTER the row was written, so
    // the row's updated_ms loses to claimedAt and the key stays hidden.
    const outcome = await wal.claims.claimFromSessionFile("pi:claimed", lease());
    assert.equal(outcome, "claimed");

    const counts = await wal.peekCounts();
    assert.equal(counts.has("pi:claimed"), false, "claimed stale row must stay hidden");
    assert.equal(counts.get("pi:fresh")?.turns, 1);
    await wal.claims.releaseLease("pi:claimed", "drain-1");
  } finally {
    cleanup();
  }
});

test("peekCounts counts a post-claim rewrite (fresh row beats the tombstone)", async () => {
  const { wal, cleanup } = newWal(plaintextCrypto);
  try {
    await wal.save("pi:cycle", entry([turn("old", "pi:cycle")]));
    const outcome = await wal.claims.claimFromSessionFile("pi:cycle", lease());
    assert.equal(outcome, "claimed");
    // The drained save path writes a NEWER row under the same key before
    // release; a peek inside that window must count the fresh turns the
    // drain never saw. SAFETY: reaches the private row write to reproduce
    // the drained-save window; save() itself would merge into the claim.
    const priv: { putRow(key: string, entry: BufferEntryState): void } = wal as never;
    await tick();
    priv.putRow("pi:cycle", entry([turn("n1", "pi:cycle"), turn("n2", "pi:cycle"), turn("n3", "pi:cycle")]));

    const counts = await wal.peekCounts();
    assert.equal(counts.get("pi:cycle")?.turns, 3, "post-claim row is fresh work and must count");
    await wal.claims.releaseLease("pi:cycle", "drain-1");
  } finally {
    cleanup();
  }
});

test("peekCounts merges legacy session files the WAL has not folded in", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-peekl-"));
  try {
    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await wal.save("pi:row", entry([turn("r1", "pi:row")]));
    // A file-mode writer's session never reached a WAL row.
    const files = new BufferSessionFiles(stateDir, io);
    await files.save("pi:file", entry([turn("f1", "pi:file"), turn("f2", "pi:file")]));

    const peek = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    const counts = await peek.peekCounts();
    assert.equal(counts.get("pi:row")?.turns, 1);
    assert.equal(counts.get("pi:file")?.turns, 2);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("pre-migration rows (no count columns) still count — decrypted once, then migrated by the next save", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-migc-"));
  try {
    const bufferDir = path.join(stateDir, "buffer");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bufferDir, { recursive: true });
    // Build a pre-count-column sessions.db directly: the schema a 1.4.x
    // writer left behind (key/updated_ms/rev/body, no count columns).
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    db.exec(`CREATE TABLE sessions (
      key TEXT PRIMARY KEY, updated_ms INTEGER NOT NULL, rev INTEGER NOT NULL, body BLOB NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
      CREATE TABLE wal_seq (seq INTEGER NOT NULL);
      INSERT INTO wal_seq (seq) VALUES (1);`);
    const sealed = plaintextCrypto.seal(
      Buffer.from(JSON.stringify({
        key: "pi:old",
        turns: [turn("o1", "pi:old"), turn("o2", "pi:old"), turn("o3", "pi:old")],
        lastExtractionAt: null,
        extractionCount: 0,
      }), "utf8"),
      path.join(bufferDir, "sessions.sqlite", "s-old.json"),
    );
    db.prepare("INSERT INTO sessions (key, updated_ms, rev, body) VALUES (?, ?, ?, ?)").run("pi:old", Date.now(), 1, sealed);
    db.close();

    // Read-only peek on the old schema: the row has no count columns, so
    // peekCounts decrypts just that body's blob to answer.
    const counter = countingCrypto(plaintextCrypto);
    const peek = BufferSessionWal.openReadOnly(stateDir, io, counter.crypto);
    const counts = await peek.peekCounts();
    assert.equal(counts.get("pi:old")?.turns, 3);
    assert.equal(counter.opens(), 1, "unmigrated row decrypts once for its count");

    // The next writer open adds the columns; a save then populates them and
    // the row leaves the decrypt fallback forever.
    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    // SAFETY: pragma("table_info") returns row objects whose `name` is the
    // column name string; only `name` is read here.
    const cols = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"), { readonly: true, fileMustExist: true })
      .pragma("table_info(sessions)") as { name: string }[];
    assert.ok(cols.some((c) => c.name === "turn_count"), "writer open must add the count columns");
    await wal.save("pi:old", entry([turn("o4", "pi:old")]));
    const counts2 = await peek.peekCounts();
    assert.equal(counts2.get("pi:old")?.turns, 1);
    assert.equal(counter.opens(), 1, "migrated row answers from metadata — no further decrypts");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

/**
 * Append-only `session_turns` (sub-1s observe blocker #3): observe-path
 * saves must append the single new turn — never re-seal the whole session
 * BLOB. Bounds pinned here:
 *   - a same-array save that only grew appends one sealed row per new turn
 *     and leaves the base body byte-identical;
 *   - divergent/shrinking saves fall back to a whole-body rewrite and
 *     compact stale turn rows in the same transaction;
 *   - reads merge body + appended rows; gaps/corrupt turn rows read the
 *     session as corrupt like a bad body does;
 *   - pre-append rows (turn_count NULL) read as before and migrate on the
 *     next save; orphaned turn rows can never resurrect;
 *   - claim staging sees appended turns, and retiring the row compacts
 *     its turn rows in the same transaction;
 *   - a second writer's save invalidates the in-memory append watermark
 *     (rev compare), never mis-appends.
 */

/** Direct read of the raw sessions.body bytes for a key. */
function sessionBodyOf(dbPath: string, key: string): Buffer | null {
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    // SAFETY: .get returns unknown; the statement selects only `body`.
    const row = db.prepare("SELECT body FROM sessions WHERE key = ?").get(key) as { body: Buffer } | undefined;
    return row?.body ?? null;
  } finally {
    db.close();
  }
}

/** Count of session_turns rows for a key (0 when the table is absent). */
function turnRowCount(dbPath: string, key: string): number {
  const db = openBetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  try {
    // SAFETY: .get returns unknown; the statement selects a single count.
    const row = db.prepare("SELECT COUNT(*) AS n FROM session_turns WHERE key = ?").get(key) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

test("observe saves append one turn row per new turn without rewriting the body", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("t1", "pi:grow")];
    await wal.save("pi:grow", entry(turns));
    const bodyAfterFirst = sessionBodyOf(dbPath, "pi:grow");
    assert.ok(bodyAfterFirst);

    turns.push(turn("t2", "pi:grow"));
    await wal.save("pi:grow", entry(turns));
    assert.deepEqual(
      sessionBodyOf(dbPath, "pi:grow"),
      bodyAfterFirst,
      "the append save must not re-seal the whole session body",
    );
    assert.equal(turnRowCount(dbPath, "pi:grow"), 1, "exactly the new turn is appended");

    turns.push(turn("t3", "pi:grow"), turn("t4", "pi:grow"));
    await wal.save("pi:grow", entry(turns));
    assert.deepEqual(
      sessionBodyOf(dbPath, "pi:grow"),
      bodyAfterFirst,
      "a second append save still must not rewrite the body",
    );
    assert.equal(turnRowCount(dbPath, "pi:grow"), 3);

    const loaded = await wal.load();
    assert.deepEqual(
      loaded.entries?.["pi:grow"]?.turns.map((t) => t.content),
      ["t1", "t2", "t3", "t4"],
      "load must merge body + appended rows in ordinal order",
    );
  } finally {
    cleanup();
  }
});

test("an unchanged-turns save bumps extraction meta on the cheap path", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("t1", "pi:meta")];
    await wal.save("pi:meta", { turns, lastExtractionAt: null, extractionCount: 1 });
    const bodyBefore = sessionBodyOf(dbPath, "pi:meta");

    // Same turn objects, only extraction meta moved (the extraction path's
    // save shape): must stay off the whole-body rewrite too.
    await wal.save("pi:meta", { turns, lastExtractionAt: "2026-12-21T01:00:00.000Z", extractionCount: 7 });
    assert.deepEqual(
      sessionBodyOf(dbPath, "pi:meta"),
      bodyBefore,
      "a meta-only save must not re-seal the session body",
    );

    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:meta"]?.extractionCount, 7);
    assert.equal(loaded.entries?.["pi:meta"]?.lastExtractionAt, "2026-12-21T01:00:00.000Z");
    assert.equal(loaded.entries?.["pi:meta"]?.turns.length, 1);
  } finally {
    cleanup();
  }
});

test("divergent and shrinking saves rewrite the whole body and compact turn rows", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("t1", "pi:rew"), turn("t2", "pi:rew")];
    await wal.save("pi:rew", entry(turns));
    turns.push(turn("t3", "pi:rew"));
    await wal.save("pi:rew", entry(turns));
    assert.equal(turnRowCount(dbPath, "pi:rew"), 1, "setup: one appended turn row");
    const appendedBody = sessionBodyOf(dbPath, "pi:rew");

    // Middle mutation: the new prefix holds DIFFERENT turn objects, so the
    // append path must refuse and rewrite wholesale.
    await wal.save("pi:rew", entry([turn("n1", "pi:rew"), turn("n2", "pi:rew")]));
    const rewrittenBody = sessionBodyOf(dbPath, "pi:rew");
    assert.ok(rewrittenBody);
    assert.equal(
      rewrittenBody!.equals(appendedBody!),
      false,
      "a divergent save must rewrite the body",
    );
    assert.equal(turnRowCount(dbPath, "pi:rew"), 0, "stale turn rows must compact with the rewrite");

    // Shrinking (drained subtraction shape): also a whole rewrite.
    const shorter = [turn("only", "pi:rew")];
    await wal.save("pi:rew", entry(shorter));
    assert.equal(turnRowCount(dbPath, "pi:rew"), 0);

    const loaded = await wal.load();
    assert.deepEqual(
      loaded.entries?.["pi:rew"]?.turns.map((t) => t.content),
      ["only"],
      "the rewrite, not a stale merge, is what loads",
    );
  } finally {
    cleanup();
  }
});

test("retainedTurns changes fall back to a rewrite", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const turns = [turn("t1", "pi:ret")];
    const retained = [turn("r1", "pi:ret")];
    await wal.save("pi:ret", { turns, retainedTurns: retained, lastExtractionAt: null, extractionCount: 0 });
    turns.push(turn("t2", "pi:ret"));

    // Same turns prefix + appended tail, but the retained list changed:
    // retainedTurns live inside the body, so only a rewrite is correct.
    await wal.save("pi:ret", {
      turns,
      retainedTurns: [turn("r-other", "pi:ret")],
      lastExtractionAt: null,
      extractionCount: 0,
    });
    assert.equal(turnRowCount(path.join(bufferDir, "sessions.sqlite"), "pi:ret"), 0);
    const loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:ret"]?.retainedTurns?.[0]?.content, "r-other");
    assert.equal(loaded.entries?.["pi:ret"]?.turns.length, 2);
  } finally {
    cleanup();
  }
});

test("a reopened store merges appended turns and keeps appending after restart", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("t1", "pi:crash")];
    await wal.save("pi:crash", entry(turns));
    turns.push(turn("t2", "pi:crash"));
    await wal.save("pi:crash", entry(turns));
    turns.push(turn("t3", "pi:crash"));
    await wal.save("pi:crash", entry(turns));
    assert.equal(turnRowCount(dbPath, "pi:crash"), 2);

    // A fresh store = process restart: no in-memory marks, but the stored
    // digest chain still proves the prefix — so the first post-restart
    // save appends too, never paying a whole-body rewrite.
    const restarted = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    const loaded = await restarted.load();
    assert.deepEqual(
      loaded.entries?.["pi:crash"]?.turns.map((t) => t.content),
      ["t1", "t2", "t3"],
      "a restart must recover body + appended turns",
    );

    const bodyBefore = sessionBodyOf(dbPath, "pi:crash");
    const next = loaded.entries!["pi:crash"]!.turns;
    next.push(turn("t4", "pi:crash"));
    await restarted.save("pi:crash", { turns: next, lastExtractionAt: null, extractionCount: 0 });
    assert.deepEqual(
      sessionBodyOf(dbPath, "pi:crash"),
      bodyBefore,
      "a post-restart append must not rewrite the body either",
    );
    assert.equal(turnRowCount(dbPath, "pi:crash"), 3, "the new turn lands as a turn row");
    const again = await restarted.load();
    assert.deepEqual(again.entries?.["pi:crash"]?.turns.map((t) => t.content), ["t1", "t2", "t3", "t4"]);
    void wal;
  } finally {
    cleanup();
  }
});

test("pre-append rows read normally and migrate to append shape on next save", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-legacy-"));
  try {
    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    const bufferDir = path.join(stateDir, "buffer");
    // Hand-craft a pre-append-shape row: whole-session body with NO
    // session_state row — exactly what a db written before this change
    // looks like.
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    try {
      db.prepare(
        "INSERT INTO sessions (key, updated_ms, rev, body) VALUES (?, ?, ?, ?)",
      ).run(
        "pi:old",
        Date.now(),
        900,
        Buffer.from(JSON.stringify({ key: "pi:old", turns: [turn("old1", "pi:old")], extractionCount: 3 }), "utf8"),
      );
    } finally {
      db.close();
    }

    const loaded = await wal.load();
    assert.equal(
      loaded.entries?.["pi:old"]?.turns[0]?.content,
      "old1",
      "a pre-append row must read through the body alone",
    );
    assert.equal(loaded.entries?.["pi:old"]?.extractionCount, 3);

    // Next save migrates it to the append shape; appended turns then work.
    const turns = loaded.entries!["pi:old"]!.turns;
    turns.push(turn("new1", "pi:old"));
    await wal.save("pi:old", { turns, lastExtractionAt: null, extractionCount: 4 });
    turns.push(turn("new2", "pi:old"));
    await wal.save("pi:old", { turns, lastExtractionAt: null, extractionCount: 4 });

    const again = await wal.load();
    assert.deepEqual(
      again.entries?.["pi:old"]?.turns.map((t) => t.content),
      ["old1", "new1", "new2"],
      "the migrated row must hold the base turn plus both appends",
    );
    const check = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"), { readonly: true });
    try {
      // SAFETY: selects only turn_count.
      const row = check.prepare("SELECT turn_count FROM session_state WHERE key = ?").get("pi:old") as { turn_count: number };
      assert.equal(row.turn_count, 3, "the migrated row must stamp its total turn count");
    } finally {
      check.close();
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("orphaned turn rows never resurrect and are compacted by the next write", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    // Crash litter: turn rows exist for a key whose session row is gone
    // (e.g. an older version's unconditional session delete).
    const db = openBetterSqlite3(dbPath);
    try {
      db.prepare("INSERT INTO session_turns (key, ord, body) VALUES (?, ?, ?)").run(
        "pi:orphan",
        0,
        Buffer.from(JSON.stringify(turn("ghost", "pi:orphan")), "utf8"),
      );
    } finally {
      db.close();
    }

    let loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:orphan"], undefined, "orphan turn rows must not materialize a session");

    await wal.save("pi:orphan", entry([turn("real", "pi:orphan")]));
    assert.equal(turnRowCount(dbPath, "pi:orphan"), 0, "the rewrite must compact the orphan rows");
    loaded = await wal.load();
    assert.deepEqual(loaded.entries?.["pi:orphan"]?.turns.map((t) => t.content), ["real"]);
  } finally {
    cleanup();
  }
});

test("a missing or corrupt appended turn reads the session as corrupt", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("t1", "pi:gap"), turn("t2", "pi:gap")];
    await wal.save("pi:gap", entry(turns));
    turns.push(turn("t3", "pi:gap"));
    await wal.save("pi:gap", entry(turns));
    assert.equal(turnRowCount(dbPath, "pi:gap"), 1);

    // Simulate a lost tail row (turn_count still claims it): the entry
    // must drop out of load() rather than silently serve a truncated tail.
    let db = openBetterSqlite3(dbPath);
    try {
      db.prepare("DELETE FROM session_turns WHERE key = ? AND ord = 2").run("pi:gap");
    } finally {
      db.close();
    }
    let loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:gap"], undefined, "a turn-ordinal gap must read as corrupt, not truncated");

    // A divergent save repairs via whole-body rewrite (the gap is beside
    // the point once the body carries the full list again).
    const repaired = [turn("r1", "pi:gap"), turn("r2", "pi:gap"), turn("r3", "pi:gap")];
    await wal.save("pi:gap", entry(repaired));
    loaded = await wal.load();
    assert.deepEqual(loaded.entries?.["pi:gap"]?.turns.map((t) => t.content), ["r1", "r2", "r3"]);

    // Append once more, then corrupt the TURN ROW's payload: same
    // corrupt-read posture (plaintext crypto => bad JSON = parse failure).
    repaired.push(turn("r4", "pi:gap"));
    await wal.save("pi:gap", entry(repaired));
    assert.equal(turnRowCount(dbPath, "pi:gap"), 1);
    db = openBetterSqlite3(dbPath);
    try {
      db.prepare("UPDATE session_turns SET body = ? WHERE key = ? AND ord = 3").run(
        Buffer.from("not-json", "utf8"),
        "pi:gap",
      );
    } finally {
      db.close();
    }
    loaded = await wal.load();
    assert.equal(loaded.entries?.["pi:gap"], undefined, "an unparsable appended turn must read as corrupt");
  } finally {
    cleanup();
  }
});

test("claim staging sees appended turns and retiring the row compacts them", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("c1", "pi:claim"), turn("c2", "pi:claim")];
    await wal.save("pi:claim", entry(turns));
    turns.push(turn("c3", "pi:claim"));
    await wal.save("pi:claim", entry(turns));
    assert.equal(turnRowCount(dbPath, "pi:claim"), 1);

    const outcome = await wal.claims.claimFromSessionFile("pi:claim", lease());
    assert.equal(outcome, "claimed");

    const claim = await wal.claims.load("pi:claim");
    assert.deepEqual(
      claim?.entry.turns.map((t) => t.content),
      ["c1", "c2", "c3"],
      "the staged claim must carry the appended turn too",
    );
    // Transactional compaction: the session row AND its turn rows retire
    // together — no turn rows may leak past the delete.
    assert.equal(
      turnRowCount(dbPath, "pi:claim"),
      0,
      "retiring the session row must delete its appended turn rows",
    );
    assert.equal(sessionBodyOf(dbPath, "pi:claim"), null);
  } finally {
    cleanup();
  }
});

test("a concurrent delete between append steps falls back to a full rewrite (no lost turns)", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const turns = [turn("d1", "pi:race")];
    await wal.save("pi:race", entry(turns));

    // A second writer deletes the session outright. Our stale mark still
    // points at the old rev; the append must observe the missing state
    // row inside its transaction and take the full-rewrite path — never
    // half-append turn rows for a row that no longer exists.
    const other = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await other.remove("pi:race");

    turns.push(turn("d2", "pi:race"));
    await wal.save("pi:race", entry(turns));

    const loaded = await other.load();
    assert.deepEqual(
      loaded.entries?.["pi:race"]?.turns.map((t) => t.content),
      ["d1", "d2"],
      "the writer's full entry survives a racing delete, last-writer-wins",
    );
    assert.equal(turnRowCount(dbPath, "pi:race"), 0, "no orphan turn rows may outlive a deleted row");

    // And appends resume cleanly on the recreated row.
    turns.push(turn("d3", "pi:race"));
    await wal.save("pi:race", entry(turns));
    assert.equal(turnRowCount(dbPath, "pi:race"), 1);
    assert.deepEqual(
      (await wal.load()).entries?.["pi:race"]?.turns.map((t) => t.content),
      ["d1", "d2", "d3"],
    );
  } finally {
    cleanup();
  }
});

test("caller mutation of a saved turns array cannot alias the append watermark", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  try {
    const dbPath = path.join(bufferDir, "sessions.sqlite");
    const t1 = turn("m1", "pi:alias");
    const t2 = turn("m2", "pi:alias");
    const live = [t1, t2];
    await wal.save("pi:alias", entry(live));
    const bodyBefore = sessionBodyOf(dbPath, "pi:alias");

    // The caller mutates the LIVE array it last saved — a mark holding
    // that reference would see the mutation; the sliced snapshot must not.
    live.length = 0;
    live.push(turn("stale", "pi:alias"));

    // A fresh entry extending the ORIGINAL turn objects still extends the
    // stored prefix — the mark's snapshot proves it and the save appends.
    await wal.save("pi:alias", entry([t1, t2, turn("m3", "pi:alias")]));
    assert.equal(
      turnRowCount(dbPath, "pi:alias"),
      1,
      "the sliced mark still proves the prefix — this must append, not rewrite",
    );
    assert.deepEqual(sessionBodyOf(dbPath, "pi:alias"), bodyBefore, "append kept the body untouched");
    assert.deepEqual(
      (await wal.load()).entries?.["pi:alias"]?.turns.map((t) => t.content),
      ["m1", "m2", "m3"],
    );
  } finally {
    cleanup();
  }
});

test("a second store's save invalidates the append watermark (no mis-append)", async () => {
  const { wal, stateDir, bufferDir, cleanup } = newWal();
  try {
    const turns = [turn("a1", "pi:two")];
    await wal.save("pi:two", entry(turns));

    // A second writer (another process's store) rewrites the row: its rev
    // moves past our mark, so our next save MUST NOT append onto it.
    const other = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    await other.save("pi:two", entry([turn("b1", "pi:two"), turn("b2", "pi:two")]));

    // Our stale mark would happily "append" our tail — it must instead
    // rewrite, or b1/b2 would survive under content we never meant to keep.
    turns.push(turn("a2", "pi:two"));
    await wal.save("pi:two", entry(turns));

    const loaded = await other.load();
    assert.deepEqual(
      loaded.entries?.["pi:two"]?.turns.map((t) => t.content),
      ["a1", "a2"],
      "a stale-writer save must rewrite last-writer-wins, never merge",
    );
    assert.equal(
      turnRowCount(path.join(bufferDir, "sessions.sqlite"), "pi:two"),
      0,
      "the rewrite must not leave stray turn rows behind",
    );
  } finally {
    cleanup();
  }
});

test("loadReadOnly serves a pre-upgrade database with no append columns", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-preup-"));
  try {
    const bufferDir = path.join(stateDir, "buffer");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bufferDir, { recursive: true });
    // Build a db in the ORIGINAL schema — no session_turns, no columns.
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    try {
      db.exec(
        `CREATE TABLE sessions (key TEXT PRIMARY KEY, updated_ms INTEGER NOT NULL, rev INTEGER NOT NULL, body BLOB NOT NULL);
         CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
         CREATE TABLE wal_seq (seq INTEGER NOT NULL);`,
      );
      db.prepare("INSERT INTO wal_seq (seq) VALUES (5)").run();
      db.prepare("INSERT INTO sessions (key, updated_ms, rev, body) VALUES (?, ?, ?, ?)").run(
        "pi:old",
        Date.now(),
        5,
        Buffer.from(JSON.stringify({ key: "pi:old", turns: [turn("old1", "pi:old")] }), "utf8"),
      );
    } finally {
      db.close();
    }

    // Dry-run inspection on the OLD shape must not fail on missing columns.
    const peek = BufferSessionWal.openReadOnly(stateDir, io, plaintextCrypto);
    const loaded = await peek.loadReadOnly();
    assert.equal(loaded.entries?.["pi:old"]?.turns[0]?.content, "old1");

    // And an upgrading open migrates it in place.
    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    const again = await wal.load();
    assert.equal(again.entries?.["pi:old"]?.turns[0]?.content, "old1");
    const probe = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"), { readonly: true });
    try {
      // SAFETY: pragma("table_list") rows carry `name` table-name strings.
      const tables = (probe.pragma("table_list") as { name: string }[]).map((t) => t.name);
      assert.ok(tables.includes("session_state"), "open must add the bookkeeping table");
      assert.ok(tables.includes("session_turns"), "open must add the append table");
    } finally {
      probe.close();
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
