/**
 * Append-only SQLite (WAL) backend for the per-session extraction buffer —
 * the `bufferSessionWalEnabled` opt-in replacing one-whole-JSON-file-per-
 * session rewrites under `state/buffer/` (issue #3867).
 *
 * `BufferSessionFiles` rewrites a session's ENTIRE turn array on every
 * observe-path save: at tens of MB per hot session that is the dominant
 * per-turn write cost and the allocator churn behind recall-path GC spikes.
 * Here each save is a single `INSERT OR REPLACE` inside a WAL commit — the
 * journal append is the durability barrier, no whole-file rewrite exists.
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
import { lstatSync, mkdirSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { openBetterSqlite3, type BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { log } from "../logger.js";
import {
  SecureStoreDecryptError,
  SecureStoreLockedError,
} from "../secure-store/secure-fs.js";
import type { BufferEntryState, BufferState, BufferTurn } from "../types.js";
import { subtractBufferTurnsByMarkers } from "../buffer-turn-helpers.js";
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

const WAL_DB_NAME = "sessions.sqlite";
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
  body: Buffer;
}

interface MetaRow {
  value: Buffer;
}

function isMissing(err: NodeJS.ErrnoException | null): boolean {
  return err?.code === "ENOENT";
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
      readEntry(key: string): Promise<BufferEntryState | null>;
      deleteEntry(key: string): Promise<void>;
    },
  ) {
    super(stateDir, io);
  }

  protected async stageSessionClaimContent(key: string): Promise<DrainClaimFile | null> {
    const entry = await this.rows.readEntry(key);
    if (entry === null) {
      // Legacy path: session files predating the WAL switch (or written by a
      // file-mode process mid-rollout) still claim by rename.
      return await super.stageSessionClaimContent(key);
    }
    if (entry.turns.length + (entry.retainedTurns?.length ?? 0) === 0) {
      await this.rows.deleteEntry(key);
      return null;
    }
    const claim: DrainClaimFile = { key, entry, claimedAt: new Date().toISOString() };
    await this.writeClaimBody(key, claim);
    await this.rows.deleteEntry(key);
    return claim;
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

  private constructor(
    private readonly stateDir: string,
    private readonly io: BufferFileIo,
    private readonly crypto: BufferSessionWalCrypto,
  ) {
    this.claimsStore = new WalBufferDrainClaims(stateDir, io, {
      readEntry: (key) => this.readEntryRow(key),
      deleteEntry: async (key) => {
        this.database().prepare("DELETE FROM sessions WHERE key = ?").run(key);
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
         body BLOB NOT NULL
       );
       CREATE TABLE IF NOT EXISTS meta (
         key TEXT PRIMARY KEY,
         value BLOB NOT NULL
       );`,
    );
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

  private putRow(key: string, entry: BufferEntryState): void {
    // Concat chunks as BUFFERS: never one string of a multi-MB session.
    const chunks: Buffer[] = [];
    for (const chunk of serializeSessionEntryChunks(key, entry)) {
      chunks.push(Buffer.from(chunk, "utf8"));
    }
    const body = this.crypto.seal(Buffer.concat(chunks), this.rowAadPath(bufferSessionFileName(key)));
    this.database()
      .prepare("INSERT OR REPLACE INTO sessions (key, updated_ms, body) VALUES (?, ?, ?)")
      .run(key, Date.now(), body);
  }

  /** Read one session row as a parsed entry (claim staging). A corrupt or
   *  shape-invalid row reads as absent — the claim falls through to the
   *  legacy file path like an unreadable session file does. */
  private async readEntryRow(key: string): Promise<BufferEntryState | null> {
    // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
    // statement selects only `body`, so the row is exactly { body }.
    const row = this.database()
      .prepare("SELECT body FROM sessions WHERE key = ?")
      .get(key) as { body: Buffer } | undefined;
    if (!row) return null;
    try {
      return this.entryFromBlob(key, row.body)?.entry ?? null;
    } catch (err) {
      // Locked/decrypt failures surface like the readAll path: a keyless
      // claim must not read a sealed row as "empty" and shed the work.
      if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
      return null;
    }
  }

  private entryFromBlob(key: string, blob: Buffer): { key: string; entry: BufferEntryState } | null {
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
    const entry: BufferEntryState = {
      turns: body.turns as BufferTurn[],
      lastExtractionAt: body.lastExtractionAt ?? null,
      extractionCount: Number.isFinite(body.extractionCount) ? Number(body.extractionCount) : 0,
    };
    if (retained !== undefined) entry.retainedTurns = retained;
    return { key: body.key, entry };
  }

  private readAllRows(): Map<string, BufferEntryState> {
    const entries = new Map<string, BufferEntryState>();
    // SAFETY: better-sqlite3 returns `unknown` for .all; the prepared
    // statement selects only `key` and `body`, so rows are SessionRows.
    const rows = this.database()
      .prepare("SELECT key, body FROM sessions")
      .all() as SessionRow[];
    for (const row of rows) {
      // A claim file owns this key's buffered content: ack() keeps the
      // claim body as a tombstone until the live owner consumes it, so a
      // crash between writeClaimBody and deleteEntry can leave the
      // pre-claim row behind. Reading it would resurrect turns the drain
      // already extracted.
      if (this.claimsStore.isClaimed(row.key)) continue;
      try {
        const parsed = this.entryFromBlob(row.key, row.body);
        if (!parsed) throw new Error("invalid buffer session row shape");
        entries.set(parsed.key, parsed.entry);
      } catch (err) {
        if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
        log.warn(
          `buffer: skipping unreadable WAL session row for key hash ${createHash("sha256").update(row.key).digest("hex").slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return entries;
  }

  private readAdmissionMeta(): z.infer<typeof walAdmissionMetaSchema> | null {
    // SAFETY: better-sqlite3 returns `unknown` for .get; the prepared
    // statement selects only `value`, so the row is exactly { value }.
    const row = this.database()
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

  private readAdmissionIdempotency(): Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder"> {
    const body = this.readAdmissionMeta();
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

  /** Remove one session's row. Idempotent: an absent row is fine. */
  async remove(key: string): Promise<void> {
    await this.assertDirSafe();
    this.database().prepare("DELETE FROM sessions WHERE key = ?").run(key);
  }

  /**
   * Load the whole buffer, folding in any leftover file state once. Rows are
   * authoritative (a row + file pair means a crash mid-migration; the row
   * wins), then imported files are retired so the fold never re-runs.
   */
  async load(): Promise<BufferState> {
    const entries = await this.readAllRows();
    const admission = await this.readAdmissionIdempotency();
    // One-shot import: BufferSessionFiles.load() performs the legacy
    // buffer.json -> session-file fold for us; whatever it surfaces as
    // still-live state becomes rows, then the .json files are retired.
    const legacy = await this.legacyFiles.load();
    let imported = false;
    for (const [key, entry] of Object.entries(legacy.entries ?? {})) {
      if (entries.has(key)) continue;
      entries.set(key, entry);
      // A claimed session's turns belong to the claim: writing a row would
      // resurrect them beside the claim the drain is consuming. The entry
      // still lands in the in-memory map (the claim protocol owns its
      // handoff on the next save).
      if (this.isClaimed(key)) continue;
      this.putRow(key, entry);
      imported = true;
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
        imported = true;
      }
    }
    // Retire leftover session files whenever their content is durable —
    // rows for unclaimed keys, drain claims for claimed ones. Gating on
    // `imported` alone misses the crash-after-putRow and rollback cases
    // (every key already had a row), which would re-read the same files
    // on every load.
    const leftovers = await this.sessionFileNames();
    if (imported || leftovers.length > 0) await this.retireSessionFiles(leftovers);
    const out: NonNullable<BufferState["entries"]> = Object.create(null);
    for (const [key, entry] of entries) out[key] = entry;
    const def = entries.get("default");
    return {
      turns: def?.turns ?? [],
      lastExtractionAt: def?.lastExtractionAt ?? null,
      extractionCount: def?.extractionCount ?? 0,
      entries: out,
      ...mergedAdmission,
    };
  }

  /** Names of `*.json` files directly under `state/buffer/` — the drain/
   *  subdirectory (claims) is a directory and never matches. */
  private async sessionFileNames(): Promise<string[]> {
    try {
      return (await readdir(this.dir, { withFileTypes: true }))
        .filter((d) => d.isFile() && d.name.endsWith(".json"))
        .map((d) => d.name);
    } catch (err) {
      if (err instanceof Error && isMissing(err)) return [];
      throw err;
    }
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
    const upsert = db.prepare("INSERT OR REPLACE INTO sessions (key, updated_ms, body) VALUES (?, ?, ?)");
    const deleteStale = db.prepare(
      "DELETE FROM sessions WHERE key NOT IN (SELECT value FROM json_each(?))",
    );
    const tx = db.transaction(() => {
      const live: string[] = [];
      for (const [key, entry] of entries) {
        const chunks: Buffer[] = [];
        for (const chunk of serializeSessionEntryChunks(key, entry)) {
          chunks.push(Buffer.from(chunk, "utf8"));
        }
        const body = this.crypto.seal(Buffer.concat(chunks), this.rowAadPath(bufferSessionFileName(key)));
        upsert.run(key, Date.now(), body);
        live.push(key);
      }
      deleteStale.run(JSON.stringify(live));
    });
    tx();
  }
}
