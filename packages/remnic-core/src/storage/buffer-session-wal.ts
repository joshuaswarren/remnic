/**
 * Append-only SQLite (WAL) backend for the per-session extraction buffer —
 * the `bufferSessionWalEnabled` opt-in replacing one-whole-JSON-file-per-
 * session rewrites under `state/buffer/` (issue #3867).
 *
 * `BufferSessionFiles` rewrites a session's ENTIRE turn array on every
 * observe-path save: at tens of MB per hot session that is the dominant
 * per-turn write cost and the allocator churn behind recall-path GC spikes.
 * (The first WAL cut still sealed+replaced the whole row body per save —
 * multi-second stalls on the biggest sessions — and any `UPDATE` on a
 * sessions row rewrites its BLOB's overflow chain, so mutable bookkeeping
 * cannot live there.) Here a save that only grows the turn list appends
 * the NEW turns as small `session_turns` rows and updates the small
 * `session_state` bookkeeping row only — the sealed body row is write-
 * once/delete-only, never re-touched. Append eligibility is proven two
 * ways: the in-memory write-mark (same-process object-identity prefix,
 * the steady state) or the stored `turn_chain`/`retained_chain` digest
 * folds (post-restart or another writer). Anything else — divergent
 * prefix, shrunk turns, changed retainedTurns — falls back to a
 * whole-body rewrite that compacts the turn rows in the same
 * transaction. Reads merge body + turn rows via a LEFT JOIN; a session
 * row with no `session_state` row is a pre-append legacy row, so old
 * databases read and drain with zero loss until their next save migrates
 * them.
 *
 * Contract preserved from BufferSessionFiles:
 * - Claims: drain-claim state stays in `state/buffer/drain/` FILES via
 *   `BufferDrainClaims` — that is the cross-process protocol the `remnic
 *   buffer drain` CLI and the daemon backlog scheduler both speak; only the
 *   session bodies move into SQLite.
 * - Sealed-at-rest: session/admission bodies pass through the same
 *   secure-store seal (encryptFileBody/filePathAad) as file writes, with a
 *   per-row virtual AAD path so a row cannot be transplanted.
 * - Corrupt rows are skipped+logged like corrupt files; locked/decrypt
 *   failures propagate so a keyless reader can never flatten state.
 * - Legacy migration: `buffer.json` and leftover `state/buffer/*.json`
 *   session files fold into rows on first load (rows win), then the files
 *   are retired — same writes-first-then-delete crash shape as the file
 *   store's own migration.
 */
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { lstat, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { openBetterSqlite3, type BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { log } from "../logger.js";
import {
  SecureStoreDecryptError,
  SecureStoreLockedError,
} from "../secure-store/secure-fs.js";
import type { BufferEntryState, BufferState, BufferTurn } from "../types.js";
import { subtractBufferTurnsByMarkers, type BufferEntryCounts } from "../buffer-turn-helpers.js";
import {
  appendedTurns,
  hasSessionState,
  readAppendStateRow,
  readEntryStamp,
  turnChainDigest,
} from "./buffer-session-wal-turns.js";
import { BufferDrainClaims, type BufferSessionSaveOutcome, type DrainClaimFile } from "./buffer-drain-claims.js";
import {
  BufferSessionFiles,
  bufferSessionFileName,
  legacyStateToEntries,
  serializeSessionEntryChunks,
  type BufferFileIo,
} from "./buffer-session-files.js";

/** Seal/open port the owning StorageManager provides so WAL rows carry the
 *  same encryption-at-rest semantics as secure-store file writes. `aadPath`
 *  is a VIRTUAL per-row path (never touched on disk) feeding filePathAad. */
export interface BufferSessionWalCrypto {
  seal(content: Buffer, aadPath: string): Buffer;
  open(blob: Buffer, aadPath: string): Buffer;
}

export const WAL_DB_NAME = "sessions.sqlite";
const ADMISSION_META_KEY = "_admission-idempotency";

/** Row-body wire shape: the same document `serializeSessionEntryChunks`
 *  emits — the turns themselves are opaque to this boundary (the module's
 *  own writer produced them; the claim/file readers re-validate per turn). */
const walEntryBodySchema = z.object({
  key: z.string().min(1),
  turns: z.array(z.unknown()),
  retainedTurns: z.array(z.unknown()).optional(),
  lastExtractionAt: z.string().nullable().optional(),
  extractionCount: z.number().optional(),
});

/** Meta-table payload for admission idempotency: a record of finite turn
 *  counts plus the optional admission order. */
const walAdmissionMetaSchema = z.object({
  keys: z.record(z.string(), z.number()).optional(),
  order: z.array(z.string()).optional(),
});

interface SessionRow {
  key: string;
  updated_ms: number;
  body: Buffer;
  turn_count: number | null;
  last_extraction_at: string | null;
  extraction_count: number | null;
}

interface MetaRow {
  value: Buffer;
}

interface CountRow {
  key: string;
  updated_ms: number;
  turn_count: number | null;
  retained_turn_count: number | null;
}

function isMissing(err: NodeJS.ErrnoException | null): boolean {
  return err?.code === "ENOENT";
}

/** Element-wise object identity for turn arrays (undefined ≡ empty). */
function sameTurnObjects(
  a: readonly BufferTurn[] | undefined,
  b: readonly BufferTurn[] | undefined,
): boolean {
  if (a === undefined || a.length === 0) return b === undefined || b.length === 0;
  if (b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Row/claim bridge: WAL-backed claims stage their content from the session
 *  row (the file path has nothing to rename). The claim body is written and
 *  durable BEFORE the row retires — buffered turns exist in at least one
 *  store at all times, same crash contract as the file rename. */
class WalBufferDrainClaims extends BufferDrainClaims {
  constructor(
    stateDir: string,
    io: BufferFileIo,
    private readonly rows: {
      readEntry(
        key: string,
      ): Promise<{ entry: BufferEntryState; rev: number } | null>;
      /** Delete the row only while it still carries `expectedRev` — a
       *  monotonic write revision, not a timestamp, so a concurrent
       *  same-millisecond save still fails the compare (omit to delete
       *  unconditionally). Returns false when the row changed underneath —
       *  a concurrent save won and must be restaged. */
      deleteEntry(key: string, expectedRev?: number): Promise<boolean>;
    },
  ) {
    super(stateDir, io);
  }

  protected async stageSessionClaimContent(key: string): Promise<DrainClaimFile | null> {
    let staged = await this.rows.readEntry(key);
    if (staged === null) {
      // Legacy path: session files predating the WAL switch (or written by a
      // file-mode process mid-rollout) still claim by rename.
      return await super.stageSessionClaimContent(key);
    }
    // The claim lock does not cover an unclaimed save(): between readEntry
    // and deleteEntry another process can putRow a newer entry. The claim
    // body write makes later saves route into the claim, so restaging from
    // the freshest row before each CAS delete closes the loss window — a
    // save that lands after the claim file exists merges into the claim
    // instead of writing a row.
    let lastClaim: DrainClaimFile | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { entry, rev } = staged;
      if (entry.turns.length + (entry.retainedTurns?.length ?? 0) === 0) {
        if (await this.rows.deleteEntry(key, rev)) return null;
        staged = await this.rows.readEntry(key);
        if (staged === null) return null;
        continue;
      }
      const claim: DrainClaimFile = { key, entry, claimedAt: new Date().toISOString() };
      await this.writeClaimBody(key, claim);
      lastClaim = claim;
      if (await this.rows.deleteEntry(key, rev)) return claim;
      staged = await this.rows.readEntry(key);
      if (staged === null) return claim;
    }
    // Retries exhausted: the claim body already holds the last staged
    // entry, and its claimedAt postdates every row write, so load() treats
    // any surviving row as the stale pre-claim copy it is.
    return lastClaim;
  }
}

/**
 * SQLite-WAL session store with the BufferSessionFiles public surface.
 * better-sqlite3 calls are synchronous and every save is already serialized
 * by SmartBuffer's mutation chain, so the async signatures exist only to
 * match the store contract.
 */
export class BufferSessionWal {
  private readonly claimsStore: BufferDrainClaims;
  private readonly legacyFiles: BufferSessionFiles;
  private dirVerified = false;
  private db: BetterSqlite3Database | null = null;
  /** Last-write watermark per key: the state this process most recently
   *  committed for the row. An append save is allowed only while the row
   *  still carries our revision (`rev` is a global counter, so equality
   *  proves no other writer touched it) AND the caller's entry extends
   *  that exact state — verified by object identity on the written turn
   *  prefix (the buffer appends BufferTurn values in place). Anything
   *  else falls back to a whole-row rewrite. `retained` is a snapshot
   *  slice because callers may push to the live retained array without
   *  replacing it. */
  private readonly writeMarks = new Map<
    string,
    {
      rev: number;
      turnCount: number;
      turns: readonly BufferTurn[];
      retained: readonly BufferTurn[] | undefined;
    }
  >();

  private constructor(
    private readonly stateDir: string,
    private readonly io: BufferFileIo,
    private readonly crypto: BufferSessionWalCrypto,
  ) {
    this.claimsStore = new WalBufferDrainClaims(stateDir, io, {
      readEntry: (key) => this.readEntryStamp(key),
      deleteEntry: async (key, expectedRev) => {
        // Whatever happens, the mark is stale: the row either retired or
        // moved to a revision we did not write.
        this.writeMarks.delete(key);
        const db = this.database();
        const del = db.transaction(() => {
          // The CAS compares the EFFECTIVE revision — session_state.rev
          // bumps on every append save, so a post-staging append still
          // fails the compare exactly like a rewrite would.
          if (expectedRev !== undefined) {
            // SAFETY: better-sqlite3 returns `unknown` for .get; selects
            // exactly the effective rev.
            const cur = db
              .prepare(
                "SELECT COALESCE(ss.rev, s.rev) AS rev FROM sessions s LEFT JOIN session_state ss ON ss.key = s.key WHERE s.key = ?",
              )
              .get(key) as { rev: number } | undefined;
            if (cur === undefined || cur.rev !== expectedRev) return false;
          }
          // Compaction: session row, bookkeeping row and appended turn
          // rows retire in the same transaction or they would leak.
          const result = db.prepare("DELETE FROM sessions WHERE key = ?").run(key);
          db.prepare("DELETE FROM session_state WHERE key = ?").run(key);
          db.prepare("DELETE FROM session_turns WHERE key = ?").run(key);
          return result.changes > 0;
        });
        return del();
      },
    });
    // Reused for the one-shot import of leftover session files/legacy
    // buffer.json; its claims surface is ignored (claim files are shared).
    this.legacyFiles = new BufferSessionFiles(stateDir, io);
  }

  /**
   * Open (and schema-init) the WAL store, or throw — callers fall back to
   * the file backend when better-sqlite3 is unavailable or the db refuses
   * to open. Eager open keeps a silently-degraded lazy failure off the
   * observe path.
   */
  static open(
    stateDir: string,
    io: BufferFileIo,
    crypto: BufferSessionWalCrypto,
  ): BufferSessionWal {
    const store = new BufferSessionWal(stateDir, io, crypto);
    store.database();
    return store;
  }

  /**
   * Open WITHOUT the eager database() — for read-only inspection
   * (loadReadOnly) where creating the db file would itself be a write.
   * Mutating methods still lazily open the read-write handle if called.
   */
  static openReadOnly(
    stateDir: string,
    io: BufferFileIo,
    crypto: BufferSessionWalCrypto,
  ): BufferSessionWal {
    return new BufferSessionWal(stateDir, io, crypto);
  }

  /** The drain-claim store for this state dir (CLI scan + claim ops). */
  get claims(): BufferDrainClaims {
    return this.claimsStore;
  }

  isClaimed(key: string): boolean {
    return this.claimsStore.isClaimed(key);
  }

  private get dir(): string {
    return path.join(this.stateDir, "buffer");
  }

  private get dbPath(): string {
    return path.join(this.dir, WAL_DB_NAME);
  }

  /** Per-row AAD anchor: a virtual "file" inside the db named by the same
   *  hash the file backend uses, so seal/open bind each row to its key. */
  private rowAadPath(name: string): string {
    return path.join(this.dbPath, name);
  }

  /** Per-turn AAD anchor: binds an appended turn row to its session key AND
   *  its ordinal, so a sealed turn cannot be replayed at another position
   *  or under another session. */
  private turnAadPath(key: string, ord: number): string {
    return this.rowAadPath(`${bufferSessionFileName(key)}.turn.${ord}`);
  }

  private database(): BetterSqlite3Database {
    if (this.db) return this.db;
    // Sync twin of assertDirSafe: the eager open runs before any async op,
    // so the containment check must happen here too — a symlinked buffer
    // dir or db file must not pull a database open outside the root.
    let stat: Stats | null = null;
    try {
      stat = lstatSync(this.dir);
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(err)) throw err;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new Error(`buffer session directory must be a real directory, not a symlink or file: ${this.dir}`);
    }
    mkdirSync(this.dir, { recursive: true });
    try {
      const dbStat = lstatSync(this.dbPath);
      if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new Error(`buffer WAL store must be a regular file, not a symlink or directory: ${this.dbPath}`);
      }
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(err)) throw err;
    }
    const db = openBetterSqlite3(this.dbPath);
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    // A second process (CLI drain, worker) may hold the writer slot briefly.
    db.pragma("busy_timeout = 5000");
    db.exec(
      `CREATE TABLE IF NOT EXISTS sessions (
         key TEXT PRIMARY KEY,
         updated_ms INTEGER NOT NULL,
         rev INTEGER NOT NULL,
         body BLOB NOT NULL
       );
       CREATE TABLE IF NOT EXISTS session_turns (
         key TEXT NOT NULL,
         ord INTEGER NOT NULL,
         body BLOB NOT NULL,
         PRIMARY KEY (key, ord)
       );
       CREATE TABLE IF NOT EXISTS session_state (
         key TEXT PRIMARY KEY,
         updated_ms INTEGER NOT NULL,
         rev INTEGER NOT NULL,
         turn_count INTEGER NOT NULL,
         turn_chain TEXT NOT NULL,
         retained_chain TEXT NOT NULL,
         last_extraction_at TEXT,
         extraction_count INTEGER NOT NULL DEFAULT 0
       );
       CREATE TABLE IF NOT EXISTS meta (
         key TEXT PRIMARY KEY,
         value BLOB NOT NULL
       );
       CREATE TABLE IF NOT EXISTS wal_seq (
         seq INTEGER NOT NULL
       );`,
    );
    // Pre-rev dbs: add the column and give existing rows their rowid as a
    // starting revision — only distinctness matters for staged CAS, and the
    // seeded counter below starts above every backfilled value.
    // SAFETY: pragma("table_info") returns row objects whose `name` is the
    // column name string; only `name` is read here.
    const cols = db.pragma("table_info(sessions)") as { name: string }[];
    if (!cols.some((c) => c.name === "rev")) {
      db.exec("ALTER TABLE sessions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE sessions SET rev = rowid");
    }
    // Count columns back peekCounts() so backlog polling never decrypts a
    // session body. Pre-migration rows keep NULL until their next write —
    // peekCounts falls back to decrypting just those rows' bodies.
    if (!cols.some((c) => c.name === "turn_count")) {
      db.exec("ALTER TABLE sessions ADD COLUMN turn_count INTEGER");
      db.exec("ALTER TABLE sessions ADD COLUMN retained_turn_count INTEGER");
    }
    // Single-row global write counter. It never resets on row delete, so a
    // CAS revision can never be recycled by a delete+recreate cycle — unlike
    // a per-key counter or MAX(rev)+1, which can reissue a staged value.
    // Guard with EXISTS: an aggregate INSERT..SELECT runs even when the
    // WHERE filters everything out, so an unguarded form would insert a
    // second seq=0 row on every open.
    // SAFETY: better-sqlite3 returns `unknown` for .get; this probe selects
    // a constant 1, so any returned value means the counter row exists.
    if (!(db.prepare("SELECT 1 FROM wal_seq LIMIT 1").get() as unknown)) {
      db.exec(
        `INSERT INTO wal_seq (seq)
         SELECT COALESCE(MAX(rev), 0) FROM sessions;`,
      );
    }
    this.db = db;
    return db;
  }

  /** Refuse a symlinked buffer dir or db file — same containment rule as the
   *  file backend (buffered conversation data must not escape the root). */
  private async assertDirSafe(): Promise<void> {
    if (this.dirVerified) return;
    let stat: Stats | null = null;
    try {
      stat = await lstat(this.dir);
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(err)) throw err;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new Error(`buffer session directory must be a real directory, not a symlink or file: ${this.dir}`);
    }
    try {
      const dbStat = await lstat(this.dbPath);
      if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
        throw new Error(`buffer WAL store must be a regular file, not a symlink or directory: ${this.dbPath}`);
      }
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(err)) throw err;
    }
    this.dirVerified = stat !== null;
  }

  /** Draw the next write revision from the global `wal_seq` counter. Every
   *  row write carries a distinct rev, so a staged CAS delete can never
   *  match a row that was rewritten — not even by a same-millisecond
   *  concurrent save, which the old `updated_ms` equality compare could
   *  not tell apart. */
  private nextRev(db: BetterSqlite3Database): number {
    db.prepare("UPDATE wal_seq SET seq = seq + 1").run();
    // SAFETY: wal_seq is seeded with exactly one row at database() init.
    return (db.prepare("SELECT seq FROM wal_seq").get() as { seq: number }).seq;
  }

  private putRow(key: string, entry: BufferEntryState): void {
    const db = this.database();
    try {
      if (!this.appendTurnRows(db, key, entry)) {
        this.rewriteRow(db, key, entry);
      }
    } catch (err) {
      // A failed write leaves the row's true state unknown to this process:
      // the mark could claim a revision the row no longer holds.
      this.writeMarks.delete(key);
      throw err;
    }
  }

  /**
   * Whole-row write: seal the complete session body and stamp the
   * append-table columns, dropping any appended turn rows first — a row
   * that moved to new shape writes its entire turn list back into the
   * body, so stale turn rows must never merge over it.
   */
  private rewriteRow(db: BetterSqlite3Database, key: string, entry: BufferEntryState): void {
    // Concat chunks as BUFFERS: never one string of a multi-MB session.
    const chunks: Buffer[] = [];
    for (const chunk of serializeSessionEntryChunks(key, entry)) {
      chunks.push(Buffer.from(chunk, "utf8"));
    }
    const body = this.crypto.seal(Buffer.concat(chunks), this.rowAadPath(bufferSessionFileName(key)));
    const turnChain = turnChainDigest(entry.turns);
    const retainedChain = turnChainDigest(entry.retainedTurns ?? []);
    const write = db.transaction(() => {
      db.prepare("DELETE FROM session_turns WHERE key = ?").run(key);
      const rev = this.nextRev(db);
      db.prepare(
        // The small count columns stay on sessions for the no-decrypt
        // readRowCounts fast path; the bookkeeping row in session_state is
        // the append path's CAS target.
        "INSERT OR REPLACE INTO sessions (key, updated_ms, rev, body, turn_count, retained_turn_count) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(key, Date.now(), rev, body, entry.turns.length, entry.retainedTurns?.length ?? 0);
      db.prepare(
        "INSERT OR REPLACE INTO session_state (key, updated_ms, rev, turn_count, turn_chain, retained_chain, last_extraction_at, extraction_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        key,
        Date.now(),
        rev,
        entry.turns.length,
        turnChain,
        retainedChain,
        entry.lastExtractionAt ?? null,
        entry.extractionCount ?? 0,
      );
      return rev;
    });
    const rev = write();
    this.writeMarks.set(key, {
      rev,
      turnCount: entry.turns.length,
      turns: entry.turns.slice(),
      retained: entry.retainedTurns === undefined ? undefined : entry.retainedTurns.slice(),
    });
  }

  /**
   * Observe-path fast write: append only the NEW turn tail. Two proofs
   * show the caller's entry extends the stored state by appended turns
   * alone — identical turn objects on the written prefix when this
   * process's watermark still matches the row's revision (microsecond
   * object-identity scan, the steady state), or matching identity-digest
   * chains when the mark is absent or stale (post-restart or another
   * writer; costs one digest pass, never a body re-seal). Either way the
   * write is one small sealed row per new turn plus a column update.
   */
  private appendTurnRows(
    db: BetterSqlite3Database,
    key: string,
    entry: BufferEntryState,
  ): boolean {
    const turns = entry.turns;
    // The state read, the prefix proofs and the tail write all live INSIDE
    // the transaction: reading the row outside and writing later would be
    // a TOCTOU — a concurrent deleteEntry/rewrite could slip between them.
    const append = db.transaction((): number | null => {
      // The state row joins sessions so an orphan state row (no body) can
      // never reach the append path.
      const row = readAppendStateRow(db, key);
      const turnCount = row?.turn_count;
      if (row === undefined || turnCount === undefined || turns.length < turnCount) return null;
      const mark = this.writeMarks.get(key);
      let prefixMatches: boolean;
      if (mark !== undefined && row.rev === mark.rev && turnCount === mark.turnCount) {
        // Warm path: the row holds exactly what this process last wrote —
        // identical turn objects on that prefix means pure extension.
        prefixMatches = sameTurnObjects(mark.retained, entry.retainedTurns);
        for (let i = 0; prefixMatches && i < turnCount; i += 1) {
          if (turns[i] !== mark.turns[i]) prefixMatches = false;
        }
      } else {
        // Cold path: the stored digest chains are the content proof — the
        // caller's first turnCount turns are exactly the stored state iff
        // the folded digests match (same for retainedTurns).
        prefixMatches =
          turnChainDigest(turns.slice(0, turnCount)) === row.turn_chain &&
          turnChainDigest(entry.retainedTurns ?? []) === row.retained_chain;
      }
      if (!prefixMatches) return null;
      const rev = this.nextRev(db);
      // CAS the bookkeeping row BEFORE writing the tail: the append may
      // commit only while the row still holds the rev it was proven
      // against. A concurrent deleteEntry/rewrite changes rev or removes
      // the row — .changes 0 aborts the append (rollback leaves no orphan
      // turn rows) and the caller falls back to a full rewrite, so a
      // racing delete/rewrite can never lose turns or corrupt
      // session_state. Mutable bookkeeping lives on this small row: an
      // UPDATE on the sessions row itself would rewrite the whole sealed
      // BLOB (the multi-second stall this path exists to remove).
      const cas = db
        .prepare(
          `UPDATE session_state SET turn_count = ?, turn_chain = ?, last_extraction_at = ?, extraction_count = ?, updated_ms = ?, rev = ? WHERE key = ? AND rev = ?`,
        )
        .run(
          turns.length,
          turnChainDigest(turns.slice(turnCount), row.turn_chain),
          entry.lastExtractionAt ?? null,
          entry.extractionCount ?? 0,
          Date.now(),
          rev,
          key,
          row.rev,
        );
      if (cas.changes !== 1) return null;
      const insert = db.prepare("INSERT INTO session_turns (key, ord, body) VALUES (?, ?, ?)");
      for (let i = turnCount; i < turns.length; i += 1) {
        insert.run(
          key,
          i,
          this.crypto.seal(Buffer.from(JSON.stringify(turns[i]), "utf8"), this.turnAadPath(key, i)),
        );
      }
      return rev;
    });
    let rev: number | null;
    try {
      rev = append();
    } catch (err) {
      // A concurrent writer holding the WAL write lock aborts the CAS —
      // the structural rewrite path re-reads and retries cleanly.
      if (err instanceof Error && "code" in err && err.code === "SQLITE_BUSY") return false;
      throw err;
    }
    if (rev === null) return false;
    this.writeMarks.set(key, {
      rev,
      turnCount: turns.length,
      turns: turns.slice(),
      retained: entry.retainedTurns === undefined ? undefined : entry.retainedTurns.slice(),
    });
    return true;
  }

  /** Read one session row as a parsed entry (claim staging). A corrupt or
   *  shape-invalid row reads as absent — the claim falls through to the
   *  legacy file path like an unreadable session file does. */
  private async readEntryStamp(
    key: string,
  ): Promise<{ entry: BufferEntryState; rev: number } | null> {
    return readEntryStamp(this.database(), key, (d, k, b, s) => this.entryFromBlob(d, k, b, s));
  }

  private entryFromBlob(
    db: BetterSqlite3Database,
    key: string,
    blob: Buffer,
    stamp?: { turnCount: number | null; lastExtractionAt: string | null; extractionCount: number | null },
  ): { key: string; entry: BufferEntryState } | null {
    const plain = this.crypto.open(blob, this.rowAadPath(bufferSessionFileName(key)));
    let body: z.infer<typeof walEntryBodySchema>;
    try {
      body = walEntryBodySchema.parse(JSON.parse(plain.toString("utf8")));
    } catch {
      return null;
    }
    if (body.key !== key) {
      // A row whose embedded key disagrees with its row key is corrupt —
      // refuse it like the file backend refuses a malformed file.
      return null;
    }
    // SAFETY: the schema parsed turns as an array of unknown; the row body
    // is written only by this module's putRow/reconcile, so the entries are
    // BufferTurn values.
    let retained: BufferTurn[] | undefined;
    if (body.retainedTurns !== undefined) {
      // SAFETY: same boundary as turns above (this module writes the row).
      retained = body.retainedTurns as BufferTurn[];
    }
    // SAFETY: same boundary as turns above (this module writes the row).
    const baseTurns = body.turns as BufferTurn[];
    // SAFETY: same boundary as turns above (this module writes the row).
    const entry: BufferEntryState = {
      turns: baseTurns,
      lastExtractionAt: body.lastExtractionAt ?? null,
      extractionCount: Number.isFinite(body.extractionCount) ? Number(body.extractionCount) : 0,
    };
    if (retained !== undefined) entry.retainedTurns = retained;
    // New-shape rows: appended turn rows extend the body's turn list, and
    // the row's meta columns (which the append path keeps current without
    // touching the body) outrank the body's embedded meta.
    if (stamp !== undefined && stamp.turnCount !== null) {
      const appended = appendedTurns(db, key, baseTurns.length, stamp.turnCount, this.crypto, (k, o) => this.turnAadPath(k, o));
      if (appended === null) return null;
      if (appended.length > 0) entry.turns = [...baseTurns, ...appended];
      entry.lastExtractionAt = stamp.lastExtractionAt;
      entry.extractionCount = stamp.extractionCount ?? 0;
    }
    return { key: body.key, entry };
  }

  /** Which row keys a live claim tombstone hides, and the claimedAt the
   *  survivor's updated_ms must beat. An unloadable claim still owns the
   *  key: without a timestamp the row cannot be proven fresh, so it stays
   *  hidden like a stale row. */
  private async claimedRowFreshness(rows: { key: string }[]): Promise<{
    claimedKeys: Set<string>;
    claimedAt: Map<string, number>;
  }> {
    const claimedAt = new Map<string, number>();
    const claimedKeys = new Set<string>();
    for (const row of rows) {
      if (!this.claimsStore.isClaimed(row.key)) continue;
      claimedKeys.add(row.key);
      const claim = await this.claimsStore.load(row.key);
      claimedAt.set(row.key, claim ? Date.parse(claim.claimedAt) : Number.POSITIVE_INFINITY);
    }
    return { claimedKeys, claimedAt };
  }

  private async readAllRows(db: BetterSqlite3Database): Promise<{
    entries: Map<string, BufferEntryState>;
    updatedMs: Map<string, number>;
  }> {
    const entries = new Map<string, BufferEntryState>();
    const updatedMs = new Map<string, number>();
    // Effective updated_ms is session_state's when the row is
    // append-shaped — appends bump it without touching the body row, and
    // it is what must order a post-claim save against the claim's
    // claimedAt tombstone.
    // SAFETY: better-sqlite3 returns `unknown` for .all; both prepared
    // statements select exactly the SessionRow fields (the LEFT JOIN's
    // bookkeeping columns are NULL for a pre-append row), so rows are
    // SessionRows.
    const rows = hasSessionState(db)
      ? (db
          .prepare(
            `SELECT s.key AS key, COALESCE(ss.updated_ms, s.updated_ms) AS updated_ms, s.body AS body,
                    ss.turn_count AS turn_count, ss.last_extraction_at AS last_extraction_at, ss.extraction_count AS extraction_count
             FROM sessions s LEFT JOIN session_state ss ON ss.key = s.key`,
          )
          .all() as SessionRow[])
      : (db.prepare("SELECT key, updated_ms, body FROM sessions").all() as SessionRow[]);
    // Claim tombstones keep their body after ack, so isClaimed alone cannot
    // tell a stale pre-claim row from a fresh row written by the drained
    // path (putRow then release). The row's updated_ms orders them: a row
    // newer than the claim's claimedAt holds turns the drain never saw.
    const { claimedKeys, claimedAt } = await this.claimedRowFreshness(rows);
    for (const row of rows) {
      // A claim file owns this key's buffered content: ack() keeps the
      // claim body as a tombstone until the live owner consumes it, so a
      // crash between writeClaimBody and deleteEntry can leave the
      // pre-claim row behind. Reading it would resurrect turns the drain
      // already extracted. A row written AFTER the claim (the drained
      // save path) is fresh work and must still load.
      if (claimedKeys.has(row.key) && !(row.updated_ms > (claimedAt.get(row.key) ?? 0))) continue;
      updatedMs.set(row.key, row.updated_ms);
      try {
        const parsed = this.entryFromBlob(db, row.key, row.body, {
          turnCount: row.turn_count ?? null,
          lastExtractionAt: row.last_extraction_at ?? null,
          extractionCount: row.extraction_count ?? null,
        });
        if (!parsed) throw new Error("invalid buffer session row shape");
        entries.set(parsed.key, parsed.entry);
      } catch (err) {
        if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
        log.warn(
          `buffer: skipping unreadable WAL session row for key hash ${createHash("sha256").update(row.key).digest("hex").slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { entries, updatedMs };
  }

  /** Per-key pending turn counts WITHOUT touching row bodies: the count
   *  columns written by putRow/reconcile answer directly, and the claim
   *  tombstone filter needs only key + updated_ms. A pre-migration row
   *  (NULL counts, from before the columns existed) is the one exception —
   *  its body is fetched and decrypted just for the count; the next save
   *  populates the columns and the row leaves the fallback forever. */
  private async readRowCounts(db: BetterSqlite3Database): Promise<Map<string, BufferEntryCounts>> {
    // SAFETY: pragma("table_info") returns row objects whose `name` is the
    // column name string; only `name` is read here.
    const cols = db.pragma("table_info(sessions)") as { name: string }[];
    const hasCounts = cols.some((c) => c.name === "turn_count");
    // Append-shaped rows leave sessions.turn_count and sessions.updated_ms
    // stale (the append path updates only session_state) — read the
    // effective values through the same LEFT JOIN readAllRows uses.
    // Retained counts stay on s: appends never touch retainedTurns.
    const joinState = hasCounts && hasSessionState(db);
    // SAFETY: better-sqlite3 returns `unknown` for .all; the prepared
    // statement selects only the columns declared on CountRow (count
    // columns are NULL on pre-migration dbs that lack them).
    const rows = db
      .prepare(
        joinState
          ? `SELECT s.key AS key, COALESCE(ss.updated_ms, s.updated_ms) AS updated_ms,
                    COALESCE(ss.turn_count, s.turn_count) AS turn_count, s.retained_turn_count AS retained_turn_count
             FROM sessions s LEFT JOIN session_state ss ON ss.key = s.key`
          : hasCounts
            ? "SELECT key, updated_ms, turn_count, retained_turn_count FROM sessions"
            : "SELECT key, updated_ms, NULL AS turn_count, NULL AS retained_turn_count FROM sessions",
      )
      .all() as CountRow[];
    const { claimedKeys, claimedAt } = await this.claimedRowFreshness(rows);
    const bodyProbe = db.prepare("SELECT body FROM sessions WHERE key = ?");
    const counts = new Map<string, BufferEntryCounts>();
    for (const row of rows) {
      if (claimedKeys.has(row.key) && !(row.updated_ms > (claimedAt.get(row.key) ?? 0))) continue;
      if (row.turn_count !== null) {
        counts.set(row.key, {
          turns: row.turn_count,
          retainedTurns: row.retained_turn_count ?? 0,
        });
        continue;
      }
      // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
      // statement selects only `body`, so the row is { body } or undefined.
      const blob = (bodyProbe.get(row.key) as { body: Buffer } | undefined)?.body;
      if (!blob) continue;
      try {
        const parsed = this.entryFromBlob(db, row.key, blob);
        if (!parsed) throw new Error("invalid buffer session row shape");
        counts.set(row.key, {
          turns: parsed.entry.turns.length,
          retainedTurns: parsed.entry.retainedTurns?.length ?? 0,
        });
      } catch (err) {
        if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
        log.warn(
          `buffer: skipping unreadable WAL session row for key hash ${createHash("sha256").update(row.key).digest("hex").slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return counts;
  }

  private readAdmissionMeta(db: BetterSqlite3Database): z.infer<typeof walAdmissionMetaSchema> | null {
    // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
    // statement selects only `value`, so the row is exactly { value }.
    const row = db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(ADMISSION_META_KEY) as MetaRow | undefined;
    if (!row) return null;
    try {
      const plain = this.crypto.open(row.value, this.rowAadPath(`meta-${ADMISSION_META_KEY}.json`));
      const parsed = walAdmissionMetaSchema.safeParse(
        JSON.parse(plain.toString("utf8")));
      if (parsed.success) return parsed.data;
      log.warn("buffer: WAL admission meta row failed schema; treating as absent");
    } catch (err) {
      if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
      log.warn(`buffer: unreadable WAL admission meta row; treating as absent (${err instanceof Error ? err.message : String(err)})`);
    }
    return null;
  }

  private writeAdmissionMeta(keys: Record<string, number>, order: string[]): void {
    if (Object.keys(keys).length === 0) {
      this.database().prepare("DELETE FROM meta WHERE key = ?").run(ADMISSION_META_KEY);
      return;
    }
    const sealed = this.crypto.seal(
      Buffer.from(JSON.stringify({ keys, order }), "utf8"),
      this.rowAadPath(`meta-${ADMISSION_META_KEY}.json`),
    );
    this.database()
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")
      .run(ADMISSION_META_KEY, sealed);
  }

  private readAdmissionIdempotency(
    db: BetterSqlite3Database,
  ): Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder"> {
    const body = this.readAdmissionMeta(db);
    const rawKeys = body?.keys;
    if (rawKeys == null || Object.keys(rawKeys).length === 0) return {};
    // SAFETY: freshly created null-prototype map; only schema-validated
    // finite counts are inserted.
    const map = Object.create(null) as Record<string, number>;
    for (const [key, count] of Object.entries(rawKeys)) {
      if (Number.isFinite(count)) map[key] = count;
    }
    let loaded: Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder"> = {
      admissionIdempotency: map,
    };
    const slots = (body?.order ?? []).filter((slot) => Object.hasOwn(map, slot));
    if (slots.length > 0) loaded.admissionIdempotencyOrder = slots;
    return loaded;
  }

  async saveAdmissionIdempotency(state: BufferState): Promise<void> {
    await this.assertDirSafe();
    const keys: Record<string, number> = state.admissionIdempotency ?? {};
    this.writeAdmissionMeta(keys, state.admissionIdempotencyOrder ?? Object.keys(keys));
  }

  /** Persist ONE session atomically. A drain-claimed session is handed over
   *  instead — identical claim protocol to the file backend. */
  async save(key: string, entry: BufferEntryState): Promise<BufferSessionSaveOutcome> {
    if (this.isClaimed(key)) {
      if (await this.claimsStore.isDrained(key)) {
        const drained = await this.claimsStore.drainedTurns(key);
        const fresh: BufferEntryState = { ...entry, turns: subtractBufferTurnsByMarkers(entry.turns, drained.turns) };
        if (entry.retainedTurns && entry.retainedTurns.length > 0) {
          fresh.retainedTurns = subtractBufferTurnsByMarkers(entry.retainedTurns, drained.retainedTurns);
          if (fresh.retainedTurns.length === 0) delete fresh.retainedTurns;
        }
        await this.assertDirSafe();
        this.putRow(key, fresh);
        await this.claimsStore.release(key);
        return { status: "saved", drainedTurns: drained };
      }
      await this.claimsStore.mergeIntoClaim(key, entry);
      return { status: "handed_over" };
    }
    await this.assertDirSafe();
    this.putRow(key, entry);
    return { status: "saved" };
  }

  /** Remove one session's rows (body, bookkeeping, appended turns).
   *  Idempotent: an absent row is fine. */
  async remove(key: string): Promise<void> {
    await this.assertDirSafe();
    this.writeMarks.delete(key);
    const db = this.database();
    const del = db.transaction(() => {
      db.prepare("DELETE FROM sessions WHERE key = ?").run(key);
      db.prepare("DELETE FROM session_state WHERE key = ?").run(key);
      db.prepare("DELETE FROM session_turns WHERE key = ?").run(key);
    });
    del();
  }

  /**
   * Load the whole buffer, folding in any leftover file state once. Rows are
   * authoritative (a row + file pair means a crash mid-migration; the row
   * wins), then imported files are retired so the fold never re-runs.
   */
  async load(): Promise<BufferState> {
    const db = this.database();
    const { entries, updatedMs: rowUpdatedMs } = await this.readAllRows(db);
    const preexistingRows = new Set(entries.keys());
    const admission = this.readAdmissionIdempotency(db);
    // One-shot import: BufferSessionFiles.load() performs the legacy
    // buffer.json -> session-file fold for us; whatever it surfaces as
    // still-live state becomes rows, then the .json files are retired.
    const legacy = await this.legacyFiles.load();
    const importedKeys = new Set<string>();
    for (const [key, entry] of Object.entries(legacy.entries ?? {})) {
      if (entries.has(key)) continue;
      // Re-check the key against the database at import time, not the
      // snapshot taken before the legacy load: a concurrent save that
      // landed a fresh row while we were reading files must win, or the
      // import would overwrite it with older file content.
      const fresh = await this.readEntryStamp(key);
      if (fresh !== null) {
        entries.set(key, fresh.entry);
        preexistingRows.add(key);
        continue;
      }
      entries.set(key, entry);
      // A claimed session's turns belong to the claim: writing a row would
      // resurrect them beside the claim the drain is consuming. The entry
      // still lands in the in-memory map (the claim protocol owns its
      // handoff on the next save).
      if (this.isClaimed(key)) continue;
      this.putRow(key, entry);
      importedKeys.add(key);
    }
    let mergedAdmission = admission;
    if (legacy.admissionIdempotency && Object.keys(legacy.admissionIdempotency).length > 0) {
      if (!admission.admissionIdempotency || Object.keys(admission.admissionIdempotency).length === 0) {
        this.writeAdmissionMeta(
          legacy.admissionIdempotency,
          legacy.admissionIdempotencyOrder ?? Object.keys(legacy.admissionIdempotency),
        );
        mergedAdmission = {
          admissionIdempotency: legacy.admissionIdempotency,
          admissionIdempotencyOrder: legacy.admissionIdempotencyOrder,
        };
        // Retire the legacy file once the meta row holds the same keys:
        // otherwise a later saveAdmissionIdempotency() clearing the WAL
        // meta would resurrect these keys from the retained file.
        try {
          await unlink(path.join(this.dir, "_admission-idempotency.json"));
        } catch (err) {
          if (!(err instanceof Error) || !isMissing(err)) throw err;
        }
      }
    }
    // Retire only file versions whose content is provably durable — never
    // a later directory listing. Per legacy key: claimed keys keep their
    // file (the claim snapshot may predate it); keys just written to a row
    // retire; keys whose row pre-existed retire only when the file is
    // provably older — at least 1 ms below the row's updated_ms. Timestamps
    // are not comparable inside that window: updated_ms is integer-ms while
    // mtime carries sub-ms precision, so a same-tick file can read a
    // microsecond either side of the row. Ambiguous files are kept (a
    // file-mode writer during rollout may have appended turns the row
    // never saw). Files created after the legacy load or skipped as
    // unreadable are not in legacy.entries and survive.
    const retire: string[] = [];
    for (const key of Object.keys(legacy.entries ?? {})) {
      if (this.isClaimed(key)) continue;
      const name = bufferSessionFileName(key);
      if (importedKeys.has(key)) {
        retire.push(name);
        continue;
      }
      if (!preexistingRows.has(key)) continue;
      const rowMs = rowUpdatedMs.get(key);
      if (rowMs === undefined) continue;
      try {
        const stat = await lstat(path.join(this.dir, name));
        if (rowMs - stat.mtimeMs >= 1) retire.push(name);
      } catch (err) {
        if (!(err instanceof Error) || !isMissing(err)) throw err;
      }
    }
    if (retire.length > 0) await this.retireSessionFiles(retire);
    return this.toBufferState(entries, mergedAdmission);
  }

  /**
   * Read-only twin of load() for dry-run planning: rows + legacy files
   * merged in memory with NO migration — no row writes, no admission-meta
   * write, no session-file retirement, and no database creation (an absent
   * db simply contributes no rows). Claim tombstones hide stale pre-claim
   * rows exactly like load() does.
   */
  async loadReadOnly(): Promise<BufferState> {
    const insp = this.inspectionDatabase();
    const entries = new Map<string, BufferEntryState>();
    let admission: Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder"> = {};
    if (insp !== null) {
      try {
        const rows = await this.readAllRows(insp);
        for (const [key, entry] of rows.entries) entries.set(key, entry);
        admission = this.readAdmissionIdempotency(insp);
      } finally {
        insp.close();
      }
    }
    const legacy = await this.legacyFiles.loadReadOnly();
    for (const [key, entry] of Object.entries(legacy.entries ?? {})) {
      if (!entries.has(key)) entries.set(key, entry);
    }
    let mergedAdmission = admission;
    if (
      legacy.admissionIdempotency &&
      Object.keys(legacy.admissionIdempotency).length > 0 &&
      (!admission.admissionIdempotency || Object.keys(admission.admissionIdempotency).length === 0)
    ) {
      mergedAdmission = {
        admissionIdempotency: legacy.admissionIdempotency,
        admissionIdempotencyOrder: legacy.admissionIdempotencyOrder,
      };
    }
    return this.toBufferState(entries, mergedAdmission);
  }

  /**
   * Count-only read-only inspection for backlog polling: per-key pending
   * turn counts with NO row-body decrypt on migrated rows (readAllRows
   * decrypts every body every call — seconds of CPU + full heap traffic on
   * a large store, every poll tick). Same read-only contract as
   * loadReadOnly: no migration, no retirement, no db creation, claim
   * tombstones hide stale pre-claim rows, and unmigrated legacy files still
   * contribute keys the WAL does not have.
   */
  async peekCounts(): Promise<Map<string, BufferEntryCounts>> {
    const counts = new Map<string, BufferEntryCounts>();
    const insp = this.inspectionDatabase();
    if (insp !== null) {
      try {
        for (const [key, c] of await this.readRowCounts(insp)) counts.set(key, c);
      } finally {
        insp.close();
      }
    }
    const legacy = await this.legacyFiles.loadReadOnly();
    for (const [key, entry] of Object.entries(legacy.entries ?? {})) {
      if (!counts.has(key)) {
        counts.set(key, {
          turns: entry.turns.length,
          retainedTurns: entry.retainedTurns?.length ?? 0,
        });
      }
    }
    return counts;
  }

  private toBufferState(
    entries: Map<string, BufferEntryState>,
    admission: Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder">,
  ): BufferState {
    const out: NonNullable<BufferState["entries"]> = Object.create(null);
    for (const [key, entry] of entries) out[key] = entry;
    const def = entries.get("default");
    return {
      turns: def?.turns ?? [],
      lastExtractionAt: def?.lastExtractionAt ?? null,
      extractionCount: def?.extractionCount ?? 0,
      entries: out,
      ...admission,
    };
  }

  /**
   * A throwaway connection for read-only inspection, in SQLite's readonly
   * mode — `loadReadOnly` is the `--dry-run` path, so a readonly-open
   * failure must surface to the caller rather than fall back to the
   * read-write handle: `database()` runs schema DDL and could create the
   * file, either of which is a write a dry run must never perform. Null
   * when no database file exists yet (no rows are possible). The caller
   * owns the connection and must close it.
   */
  private inspectionDatabase(): BetterSqlite3Database | null {
    if (!existsSync(this.dbPath)) return null;
    return openBetterSqlite3(this.dbPath, { readonly: true, fileMustExist: true });
  }

  /** Delete retired per-session files after a successful import — `*.json`
   *  under `state/buffer/` only; the drain/ subdirectory (claims) is never
   *  touched. */
  private async retireSessionFiles(names: string[]): Promise<void> {
    for (const name of names) {
      try {
        await unlink(path.join(this.dir, name));
      } catch (err) {
        if (!(err instanceof Error) || !isMissing(err)) throw err;
      }
    }
  }

  /**
   * Reconcile rows with a WHOLE buffer state: upsert every entry, then delete
   * rows for keys no longer present — one transaction, so a crash cannot
   * leave a half-pruned buffer. Not on the observe hot path.
   */
  async reconcile(state: BufferState): Promise<void> {
    await this.assertDirSafe();
    const entries = legacyStateToEntries(state);
    const db = this.database();
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO sessions (key, updated_ms, rev, body, turn_count, retained_turn_count) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const upsertState = db.prepare(
      "INSERT OR REPLACE INTO session_state (key, updated_ms, rev, turn_count, turn_chain, retained_chain, last_extraction_at, extraction_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const deleteStale = db.prepare(
      "DELETE FROM sessions WHERE key NOT IN (SELECT value FROM json_each(?))",
    );
    const deleteStaleState = db.prepare(
      "DELETE FROM session_state WHERE key NOT IN (SELECT value FROM json_each(?))",
    );
    const deleteStaleTurns = db.prepare(
      "DELETE FROM session_turns WHERE key NOT IN (SELECT value FROM json_each(?))",
    );
    const deleteTurns = db.prepare("DELETE FROM session_turns WHERE key = ?");
    const written = new Map<string, { rev: number; entry: BufferEntryState }>();
    const tx = db.transaction(() => {
      const live: string[] = [];
      for (const [key, entry] of entries) {
        const chunks: Buffer[] = [];
        for (const chunk of serializeSessionEntryChunks(key, entry)) {
          chunks.push(Buffer.from(chunk, "utf8"));
        }
        const body = this.crypto.seal(Buffer.concat(chunks), this.rowAadPath(bufferSessionFileName(key)));
        deleteTurns.run(key);
        const rev = this.nextRev(db);
        const now = Date.now();
        upsert.run(key, now, rev, body, entry.turns.length, entry.retainedTurns?.length ?? 0);
        upsertState.run(
          key,
          now,
          rev,
          entry.turns.length,
          turnChainDigest(entry.turns),
          turnChainDigest(entry.retainedTurns ?? []),
          entry.lastExtractionAt ?? null,
          entry.extractionCount ?? 0,
        );
        live.push(key);
        written.set(key, { rev, entry });
      }
      deleteStale.run(JSON.stringify(live));
      deleteStaleState.run(JSON.stringify(live));
      deleteStaleTurns.run(JSON.stringify(live));
    });
    tx();
    // Only mark after the transaction committed — a failed reconcile must
    // not leave marks claiming revisions that were rolled back.
    this.writeMarks.clear();
    for (const [key, { rev, entry }] of written) {
      this.writeMarks.set(key, {
        rev,
        turnCount: entry.turns.length,
        turns: entry.turns.slice(),
        retained: entry.retainedTurns === undefined ? undefined : entry.retainedTurns.slice(),
      });
    }
  }
}
