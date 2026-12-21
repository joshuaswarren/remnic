/**
 * session_turns/session_state helpers for buffer-session-wal — the append
 * tail + bookkeeping row machinery (issue #3867 sub-1s observe blocker #3).
 * Held in a sibling module so buffer-session-wal.ts stays under the
 * 1200-LOC structural cap; nothing here rewrites the sealed sessions.body
 * row — that is exactly the write these tables exist to avoid.
 */
import { createHash } from "node:crypto";

import type { BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { bufferTurnDigest } from "../buffer-turn-helpers.js";
import {
  SecureStoreDecryptError,
  SecureStoreLockedError,
} from "../secure-store/secure-fs.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

/** Seal/open port the WAL row crypto provides (kept structural so the
 *  sibling module never imports the class and its statics). */
export interface WalTurnRowCrypto {
  seal(content: Buffer, aadPath: string): Buffer;
  open(blob: Buffer, aadPath: string): Buffer;
}

export interface SessionStateStamp {
  turnCount: number | null;
  lastExtractionAt: string | null;
  extractionCount: number | null;
}

export type EntryFromBlobFn = (
  db: BetterSqlite3Database,
  key: string,
  blob: Buffer,
  stamp?: SessionStateStamp,
) => { key: string; entry: BufferEntryState } | null;

/** Folded digest over a turn list — the content proof a cold append uses to
 *  verify the caller's prefix really is the stored session without
 *  decrypting the body. `seed` chains a prior fold so the appended tail's
 *  digest extends the stored chain instead of re-folding the prefix. */
export function turnChainDigest(turns: readonly BufferTurn[], seed = ""): string {
  let chain = seed;
  for (const turn of turns) {
    chain = createHash("sha256").update(chain).update("|").update(bufferTurnDigest(turn)).digest("base64");
  }
  return chain;
}

/** True when the open db carries the session_state table — a pre-upgrade
 *  database opened readonly (dry-run inspection) can never gain it, so
 *  every read must stay whole-body compatible. */
export function hasSessionState(db: BetterSqlite3Database): boolean {
  // SAFETY: better-sqlite3 returns `unknown` for .get; the probe selects
  // a constant 1 against the schema catalog.
  return db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_state'")
    .get() !== undefined;
}

/** The CAS read for the append path: the bookkeeping row joined to its
 *  session (the JOIN drops orphaned state rows). Undefined on a pre-append
 *  row — the caller falls back to a whole-body rewrite. */
export function readAppendStateRow(
  db: BetterSqlite3Database,
  key: string,
): { rev: number; turn_count: number; turn_chain: string; retained_chain: string } | undefined {
  // SAFETY: better-sqlite3 returns `unknown` for .get; the statement selects
  // exactly the session_state bookkeeping columns (a joined row always has
  // them — the columns are NOT NULL).
  return db
    .prepare(
      `SELECT ss.rev AS rev, ss.turn_count AS turn_count, ss.turn_chain AS turn_chain, ss.retained_chain AS retained_chain
       FROM session_state ss JOIN sessions s ON s.key = ss.key WHERE ss.key = ?`,
    )
    .get(key) as
    | { rev: number; turn_count: number; turn_chain: string; retained_chain: string }
    | undefined;
}

/**
 * Turns appended past the body's own turn list: `session_turns` rows at
 * ordinals `baseCount..turnCount-1`, opened with their per-ordinal AAD.
 * Null when the stored tail is incomplete or corrupt — the whole entry
 * then reads as corrupt, the same posture as a corrupt session body.
 * Locked/decrypt failures propagate like the base body's open() does.
 */
export function appendedTurns(
  db: BetterSqlite3Database,
  key: string,
  baseCount: number,
  turnCount: number,
  crypto: WalTurnRowCrypto,
  turnAadPath: (key: string, ord: number) => string,
): BufferTurn[] | null {
  // SAFETY: better-sqlite3 returns `unknown` for .all; the prepared
  // statement selects only `ord` and `body`, so rows are {ord, body}.
  const rows = db
    .prepare("SELECT ord, body FROM session_turns WHERE key = ? AND ord >= ? ORDER BY ord ASC")
    .all(key, baseCount) as { ord: number; body: Buffer }[];
  if (rows.length !== turnCount - baseCount) return null;
  const out: BufferTurn[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    // Ords must be exactly the consecutive tail — a gap means a turn was
    // lost mid-append (impossible inside one transaction ⇒ corruption).
    if (rows[i]!.ord !== baseCount + i) return null;
    const plain = crypto.open(rows[i]!.body, turnAadPath(key, rows[i]!.ord));
    let parsed: unknown;
    try {
      parsed = JSON.parse(plain.toString("utf8"));
    } catch {
      return null;
    }
    // SAFETY: same boundary as the body turns — this module wrote the row.
    out.push(parsed as BufferTurn);
  }
  return out;
}

/** Read one session row as a parsed entry (claim staging). A corrupt or
 *  shape-invalid row reads as absent — the claim falls through to the
 *  legacy file path like an unreadable session file does. */
export async function readEntryStamp(
  db: BetterSqlite3Database,
  key: string,
  entryFromBlob: EntryFromBlobFn,
): Promise<{ entry: BufferEntryState; rev: number } | null> {
  // Effective revision: session_state.rev when the row is append-shaped
  // (it bumps on every append save), else the body row's own rev.
  let body: Buffer;
  let rev: number;
  let stamp: SessionStateStamp | undefined;
  if (hasSessionState(db)) {
    // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
    // statement selects body, the effective rev and the LEFT-JOINed
    // bookkeeping columns (NULL for a pre-append row), so the row is
    // exactly the asserted shape.
    const row = db
      .prepare(
        `SELECT s.body AS body, COALESCE(ss.rev, s.rev) AS rev, ss.turn_count AS turn_count, ss.last_extraction_at AS last_extraction_at, ss.extraction_count AS extraction_count
         FROM sessions s LEFT JOIN session_state ss ON ss.key = s.key WHERE s.key = ?`,
      )
      .get(key) as
      | {
          body: Buffer;
          rev: number;
          turn_count: number | null;
          last_extraction_at: string | null;
          extraction_count: number | null;
        }
      | undefined;
    if (row === undefined) return null;
    body = row.body;
    rev = row.rev;
    stamp = {
      turnCount: row.turn_count,
      lastExtractionAt: row.last_extraction_at,
      extractionCount: row.extraction_count,
    };
  } else {
    // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
    // statement selects only `rev` and `body`, so the row is exactly
    // { rev, body }.
    const row = db
      .prepare("SELECT rev, body FROM sessions WHERE key = ?")
      .get(key) as { rev: number; body: Buffer } | undefined;
    if (row === undefined) return null;
    body = row.body;
    rev = row.rev;
  }
  try {
    const entry = entryFromBlob(db, key, body, stamp)?.entry ?? null;
    return entry === null ? null : { entry, rev };
  } catch (err) {
    // Locked/decrypt failures surface like the readAll path: a keyless
    // claim must not read a sealed row as "empty" and shed the work.
    if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
    return null;
  }
}
