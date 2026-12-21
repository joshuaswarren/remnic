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
 *   - `saveAdmissionIdempotency` round-trips keys + order through `meta`.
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

test("admission idempotency round-trips keys and order through the meta table", async () => {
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

    // Clearing persists as a meta delete, not an empty row.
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

test("an appended save writes only the tail row — the session body blob stays byte-identical", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
  try {
    const base = [turn("t1", "pi:hot"), turn("t2", "pi:hot"), turn("t3", "pi:hot")];
    await wal.save("pi:hot", entry(base));
    // SAFETY: the prepared statement selects only `body`, so the row is { body }.
    const before = (db.prepare("SELECT body FROM sessions WHERE key = ?").get("pi:hot") as { body: Buffer }).body;

    await wal.save("pi:hot", entry([...base, turn("t4", "pi:hot")]));

    // SAFETY: same single-column select as above.
    const after = (db.prepare("SELECT body FROM sessions WHERE key = ?").get("pi:hot") as { body: Buffer }).body;
    assert.ok(after.equals(before), "a tail append must not rewrite the sealed session blob");
    // SAFETY: the prepared statement selects only ord/kind, so rows are { ord, kind }.
    const tails = db
      .prepare("SELECT ord, kind FROM session_turns WHERE key = ? ORDER BY ord")
      .all("pi:hot") as { ord: number; kind: string }[];
    assert.deepEqual(tails, [{ ord: 3, kind: "t" }], "the appended turn lands as one tail row at the next ord");

    const loaded = await wal.load();
    assert.deepEqual(
      loaded.entries?.["pi:hot"]?.turns.map((t) => t.content),
      ["t1", "t2", "t3", "t4"],
      "reads merge embedded turns with the appended tail in order",
    );
    const counts = await wal.peekCounts();
    assert.equal(counts.get("pi:hot")?.turns, 4, "the count column tracks the appended tail");
  } finally {
    db.close();
    cleanup();
  }
});

test("a tail append seals only the new turns, not the whole session body", async () => {
  const sealedSizes: number[] = [];
  const spyCrypto: BufferSessionWalCrypto = {
    seal: (content, aadPath) => {
      sealedSizes.push(content.length);
      return plaintextCrypto.seal(content, aadPath);
    },
    open: (blob, aadPath) => plaintextCrypto.open(blob, aadPath),
  };
  const { wal, cleanup } = newWal(spyCrypto);
  try {
    const base = [turn("t1", "pi:spy"), turn("t2", "pi:spy"), turn("t3", "pi:spy")];
    await wal.save("pi:spy", entry(base));
    const wholeBodySize = sealedSizes[sealedSizes.length - 1] ?? 0;
    sealedSizes.length = 0;

    await wal.save("pi:spy", entry([...base, turn("t4", "pi:spy"), turn("t5", "pi:spy")]));
    assert.equal(sealedSizes.length, 2, "two appended turns = two per-turn seals, no body reseal");
    assert.ok(
      sealedSizes.every((n) => n < wholeBodySize),
      `each tail seal (${sealedSizes}) must be smaller than the whole-body seal (${wholeBodySize})`,
    );
    assert.deepEqual(sealedSizes, [
      Buffer.byteLength(JSON.stringify(turn("t4", "pi:spy")), "utf8"),
      Buffer.byteLength(JSON.stringify(turn("t5", "pi:spy")), "utf8"),
    ]);
  } finally {
    cleanup();
  }
});

test("a non-tail save rewrites the row whole and retires prior tail rows", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
  try {
    await wal.save("pi:edit", entry([turn("a", "pi:edit"), turn("b", "pi:edit")]));
    await wal.save("pi:edit", entry([turn("a", "pi:edit"), turn("b", "pi:edit"), turn("c", "pi:edit")]));
    // SAFETY: aggregate selects a single count column.
    const tailCount = () =>
      (db.prepare("SELECT COUNT(*) AS n FROM session_turns WHERE key = ?").get("pi:edit") as { n: number }).n;
    assert.equal(tailCount(), 1);
    // SAFETY: the prepared statement selects only `body`.
    const bodyBefore = (db.prepare("SELECT body FROM sessions WHERE key = ?").get("pi:edit") as { body: Buffer }).body;

    // Rewrite mid-prefix (same tail element, different middle): not a
    // verifiable append — the structural path must take over and the stale
    // tail row must retire, or its ord would collide on the next append.
    await wal.save("pi:edit", entry([turn("a", "pi:edit"), turn("B2", "pi:edit"), turn("c", "pi:edit")]));

    // SAFETY: same single-column `body` select as above.
    const bodyAfter = (db.prepare("SELECT body FROM sessions WHERE key = ?").get("pi:edit") as { body: Buffer }).body;
    assert.equal(bodyAfter.equals(bodyBefore), false, "a structural save rewrites the blob");
    assert.equal(tailCount(), 0, "structural rewrite clears superseded tail rows");
    const loaded = await wal.load();
    assert.deepEqual(loaded.entries?.["pi:edit"]?.turns.map((t) => t.content), ["a", "B2", "c"]);

    // Shrink also falls to the structural path.
    await wal.save("pi:edit", entry([turn("a", "pi:edit")]));
    assert.equal(tailCount(), 0);
    assert.equal((await wal.load()).entries?.["pi:edit"]?.turns.length, 1);
  } finally {
    db.close();
    cleanup();
  }
});

test("retained-turn growth appends tail rows too", async () => {
  const { wal, cleanup } = newWal();
  try {
    const withRetained = (turns: BufferTurn[], retainedTurns: BufferTurn[]): BufferEntryState => ({
      turns,
      lastExtractionAt: null,
      extractionCount: 1,
      retainedTurns,
    });
    const t = [turn("t1", "pi:ret")];
    const r1 = [turn("r1", "pi:ret")];
    await wal.save("pi:ret", withRetained(t, r1));
    await wal.save("pi:ret", withRetained([...t, turn("t2", "pi:ret")], [...r1, turn("r2", "pi:ret")]));

    const loaded = await wal.load();
    assert.deepEqual(loaded.entries?.["pi:ret"]?.turns.map((x) => x.content), ["t1", "t2"]);
    assert.deepEqual(loaded.entries?.["pi:ret"]?.retainedTurns?.map((x) => x.content), ["r1", "r2"]);
    const counts = await wal.peekCounts();
    assert.equal(counts.get("pi:ret")?.turns, 2);
    assert.equal(counts.get("pi:ret")?.retainedTurns, 2);
  } finally {
    cleanup();
  }
});

test("remove, reconcile and claim retirement all clear appended tail rows", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
  try {
    // SAFETY: aggregate selects a single count column.
    const tailRows = () =>
      (db.prepare("SELECT COUNT(*) AS n FROM session_turns").get() as { n: number }).n;

    // remove(): row + tail die together.
    await wal.save("pi:rm", entry([turn("a", "pi:rm")]));
    await wal.save("pi:rm", entry([turn("a", "pi:rm"), turn("b", "pi:rm")]));
    assert.equal(tailRows(), 1);
    await wal.remove("pi:rm");
    assert.equal(tailRows(), 0, "remove must clear the key's tail rows");

    // reconcile(): whole-state rewrite supersedes every tail.
    await wal.save("pi:re", entry([turn("a", "pi:re")]));
    await wal.save("pi:re", entry([turn("a", "pi:re"), turn("b", "pi:re")]));
    assert.equal(tailRows(), 1);
    await wal.reconcile({
      turns: [],
      lastExtractionAt: null,
      extractionCount: 0,
      entries: { "pi:re": entry([turn("z", "pi:re")]) },
    });
    assert.equal(tailRows(), 0, "reconcile clears tails for rewritten keys");
    assert.deepEqual((await wal.load()).entries?.["pi:re"]?.turns.map((t) => t.content), ["z"]);

    // claim retirement: appended turns stage into the claim body and the
    // row + tail retire together.
    await wal.save("pi:dr", entry([turn("a", "pi:dr")]));
    await wal.save("pi:dr", entry([turn("a", "pi:dr"), turn("b", "pi:dr"), turn("c", "pi:dr")]));
    assert.equal(tailRows(), 2);
    assert.equal(await wal.claims.claimFromSessionFile("pi:dr", lease()), "claimed");
    const claim = await wal.claims.load("pi:dr");
    assert.deepEqual(claim?.entry.turns.map((t) => t.content), ["a", "b", "c"], "claim staging must include appended tail turns");
    assert.equal(tailRows(), 0, "claim retirement clears the tail rows with the row");
    await wal.claims.releaseLease("pi:dr", "drain-1");
  } finally {
    db.close();
    cleanup();
  }
});

test("a gapped tail row truncates the merge instead of corrupting the prefix", async () => {
  const { wal, bufferDir, cleanup } = newWal();
  const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
  try {
    await wal.save("pi:gap", entry([turn("a", "pi:gap"), turn("b", "pi:gap")]));
    await wal.save("pi:gap", entry([turn("a", "pi:gap"), turn("b", "pi:gap"), turn("c", "pi:gap")]));
    // Corrupt the tail: renumber the real sealed row from ord 2 to ord 4 —
    // a genuine tail body at a position that cannot continue the embedded
    // 2-turn prefix. The merge must stop, not splice.
    db.prepare("UPDATE session_turns SET ord = 4 WHERE key = ? AND ord = 2").run("pi:gap");

    const loaded = await wal.load();
    assert.deepEqual(
      loaded.entries?.["pi:gap"]?.turns.map((t) => t.content),
      ["a", "b"],
      "a gapped tail contributes nothing; the embedded prefix stays authoritative",
    );
  } finally {
    db.close();
    cleanup();
  }
});

test("sealed tail rows stay ciphertext on disk and merge under the key", async () => {
  const key = Buffer.alloc(32, 9);
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-sealt-"));
  try {
    const wal = BufferSessionWal.open(stateDir, io, keyedCrypto(key, stateDir));
    await wal.save("pi:sealt", entry([turn("base", "pi:sealt")]));
    await wal.save("pi:sealt", entry([turn("base", "pi:sealt"), turn("tail-secret", "pi:sealt")]));

    const db = openBetterSqlite3(path.join(stateDir, "buffer", "sessions.sqlite"));
    // SAFETY: the prepared statement selects only `body`, so rows are { body }.
    const tail = db.prepare("SELECT body FROM session_turns WHERE key = ?").get("pi:sealt") as { body: Buffer };
    assert.ok(isEncryptedFile(tail.body), "tail rows seal like session bodies");
    assert.equal(tail.body.includes(Buffer.from("tail-secret")), false);
    db.close();

    const reopened = BufferSessionWal.open(stateDir, io, keyedCrypto(key, stateDir));
    assert.deepEqual((await reopened.load()).entries?.["pi:sealt"]?.turns.map((t) => t.content), ["base", "tail-secret"]);
    const keyless = BufferSessionWal.open(stateDir, io, keyedCrypto(null, stateDir));
    await assert.rejects(() => keyless.load(), SecureStoreLockedError);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a pre-tail-column database migrates: first save writes whole, next appends", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "remnic-wal-migt-"));
  try {
    const bufferDir = path.join(stateDir, "buffer");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bufferDir, { recursive: true });
    // The schema a pre-append writer left behind: sessions has the count
    // columns (#3886) but no tail-hash columns and no session_turns table.
    const db0 = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    db0.exec(`CREATE TABLE sessions (
      key TEXT PRIMARY KEY, updated_ms INTEGER NOT NULL, rev INTEGER NOT NULL, body BLOB NOT NULL,
      turn_count INTEGER, retained_turn_count INTEGER);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
      CREATE TABLE wal_seq (seq INTEGER NOT NULL);
      INSERT INTO wal_seq (seq) VALUES (1);`);
    db0.close();

    const wal = BufferSessionWal.open(stateDir, io, plaintextCrypto);
    const db = openBetterSqlite3(path.join(bufferDir, "sessions.sqlite"));
    // SAFETY: pragma("table_info") rows carry `name` column-name strings.
    const cols = db.pragma("table_info(sessions)") as { name: string }[];
    assert.ok(cols.some((c) => c.name === "turn_tail_sha"), "writer open must add the tail-hash columns");
    // SAFETY: the sqlite_master probe selects only `name`.
    const hasTailTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_turns'")
      .get() as { name: string } | undefined;
    assert.ok(hasTailTable, "writer open must create session_turns");

    await wal.save("pi:mig", entry([turn("a", "pi:mig"), turn("b", "pi:mig")]));
    await wal.save("pi:mig", entry([turn("a", "pi:mig"), turn("b", "pi:mig"), turn("c", "pi:mig")]));
    // SAFETY: count-only select.
    const tails = (db.prepare("SELECT COUNT(*) AS n FROM session_turns WHERE key = ?").get("pi:mig") as { n: number }).n;
    assert.equal(tails, 1, "the post-migration append writes one tail row");
    const loaded = await wal.load();
    assert.deepEqual(loaded.entries?.["pi:mig"]?.turns.map((t) => t.content), ["a", "b", "c"]);
    db.close();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
