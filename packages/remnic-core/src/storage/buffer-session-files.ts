import { BufferDrainClaims, type BufferSessionSaveOutcome } from "./buffer-drain-claims.js";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { bufferEntryCounts, subtractBufferTurns, subtractBufferTurnsByMarkers, type BufferEntryCounts } from "../buffer-turn-helpers.js";
import { log } from "../logger.js";
import { SecureStoreDecryptError, SecureStoreLockedError } from "../secure-store/secure-fs.js";
import type { BufferEntryState, BufferState, BufferTurn } from "../types.js";

/** The secure-store file I/O the owning StorageManager already provides. */
export interface BufferFileIo {
  read(filePath: string): Promise<string>;
  write(filePath: string, content: string): Promise<void>;
  /** Write a private replacement that will decrypt at its final path after rename. */
  stage?(filePath: string, content: string, finalPath: string): Promise<void>;
  /** Durable append (drain-claim inboxes). Implementations must persist
   * `content` before resolving; a whole-file read+concat+write rewrite is
   * acceptable — inbox files stay small between drainer compactions. */
  append(filePath: string, content: string): Promise<void>;
  /**
   * Read decoded UTF-8 TEXT CHUNKS in file order without ever building one
   * string of the whole file (secure-store: decrypts, then decodes slices;
   * plain store: streams off disk). Optional: readers fall back to `read`,
   * which cannot exceed V8's ~536 MB string limit — exactly the wall the
   * runaway drain-claim inboxes hit (wFN 2026-12-08).
   */
  readChunks?(filePath: string, onChunk: (chunk: string) => void | Promise<void>): Promise<void>;
  /**
   * Write text chunks in order without ever building one string of the whole
   * content (secure-store: accumulates BYTES, seals whole-buffer; plain:
   * temp file + fsync + rename). Optional: writers fall back to `write`,
   * which cannot exceed V8's ~536 MB string limit — the wall a folded claim
   * body hit in production (2026-12-08 P0). Writers bound content size
   * themselves (`boundedClaimBody`), so an aborted stream leaves the old
   * file in place; implementers must keep that atomicity (temp + rename).
   */
  writeChunks?(filePath: string, chunks: Iterable<string>): Promise<void>;
}

type FsError = NodeJS.ErrnoException;

function isMissing(err: FsError | null): boolean {
  return err?.code === "ENOENT";
}

function asFsError(err: Error): FsError {
  return err;
}

/**
 * Case-independent, collision-free file name for a buffer key: the lowercase
 * hex SHA-256 of the key under a fixed prefix. Hex has no case and no path
 * characters, so `Session-A` and `session-a` get different names even on
 * case-insensitive filesystems, every key (short or long) lives in the same
 * naming domain, and the key itself is stored inside the file (loading never
 * inverts the hash).
 */
export function bufferSessionFileName(key: string): string {
  return `s-${createHash("sha256").update(key).digest("hex")}.json`;
}

/** Flatten a legacy BufferState into per-session entries (top-level fields
 * are the legacy mirror of the "default" entry). */
export function legacyStateToEntries(state: BufferState): Map<string, BufferEntryState> {
  const entries = new Map<string, BufferEntryState>();
  for (const [key, value] of Object.entries(state.entries ?? {})) {
    if (value && Array.isArray(value.turns)) entries.set(key, value);
  }
  if (!entries.has("default")) {
    entries.set("default", {
      turns: Array.isArray(state.turns) ? state.turns : [],
      lastExtractionAt: state.lastExtractionAt ?? null,
      extractionCount: Number.isFinite(state.extractionCount) ? state.extractionCount : 0,
    });
  }
  return entries;
}

/** What a per-session file contains once parsed (written only by this module). */
interface SessionFileBody {
  key?: string;
  turns?: BufferTurn[];
  retainedTurns?: BufferTurn[];
  lastExtractionAt?: string | null;
  extractionCount?: number;
}

const ADMISSION_IDEMPOTENCY_FILE = "_admission-idempotency.json";

interface AdmissionIdempotencyFileBody {
  keys?: Record<string, number>;
  order?: string[];
}

// Session-file JSON is untyped; this predicate IS the boundary parser for the
// required BufferTurn fields. Unknown optional fields pass through unchanged.
// oxlint-disable-next-line anti-slop/no-unknown-parameters
function isStoredBufferTurn(value: unknown): value is BufferTurn {
  // SAFETY: the object/non-array check is exactly the JSON object shape a
  // stored turn must have before property validation can run.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (!("role" in value) || !("content" in value) || !("timestamp" in value)) return false;
  // SAFETY: BufferTurn.content is declared string; this is the JSON boundary check for that contract.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const contentValid = typeof value.content === "string";
  // SAFETY: BufferTurn.timestamp is declared string; this is the JSON boundary check for that contract.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  const timestampValid = typeof value.timestamp === "string";
  return (value.role === "user" || value.role === "assistant") && contentValid && timestampValid;
}

function entryFromBody(body: SessionFileBody): { key: string; entry: BufferEntryState } | null {
  if (!body || !Array.isArray(body.turns) || (body.key?.length ?? 0) === 0) return null;
  if (!body.turns.every(isStoredBufferTurn)) return null;
  if (body.retainedTurns !== undefined && (!Array.isArray(body.retainedTurns) || !body.retainedTurns.every(isStoredBufferTurn))) {
    return null;
  }
  const entry: BufferEntryState = {
    turns: body.turns,
    lastExtractionAt: body.lastExtractionAt ?? null,
    extractionCount: Number.isFinite(body.extractionCount) ? Number(body.extractionCount) : 0,
  };
  if (Array.isArray(body.retainedTurns)) entry.retainedTurns = body.retainedTurns;
  return { key: String(body.key), entry };
}

/** Coalescing bound for streamed session-file writes: chunks handed to
 *  `BufferFileIo.writeChunks` stay at or under this size unless one turn's
 *  own JSON is larger (a turn is necessarily one string). */
export const SESSION_STREAM_CHUNK_BYTES = 1 << 20;

/**
 * Serialize a session file body as an iterable of UTF-8 string chunks, one
 * turn at a time — never one string of the whole entry. A 139k-turn session
 * is tens of MB, and `JSON.stringify` of it allocates that as ONE string on
 * every durability barrier (wFN 2026-12-08). Bytes match
 * `JSON.stringify({ key, ...entry })` for every entry shape the reader
 * (entryFromBody) consumes: key, turns, lastExtractionAt, extractionCount,
 * retainedTurns when present. Extra unknown fields an entry may carry are
 * dropped — entryFromBody ignores them on read.
 */
export function* serializeSessionEntryChunks(
  key: string,
  entry: BufferEntryState,
  chunkBytes = SESSION_STREAM_CHUNK_BYTES,
): Generator<string> {
  const pending: string[] = [];
  let pendingBytes = 0;
  function* enqueueChecked(text: string): Generator<string> {
    if (pendingBytes > 0 && pendingBytes + Buffer.byteLength(text, "utf8") > chunkBytes) {
      yield pending.join("");
      pending.length = 0;
      pendingBytes = 0;
    }
    pending.push(text);
    pendingBytes += Buffer.byteLength(text, "utf8");
    if (pendingBytes >= chunkBytes) {
      yield pending.join("");
      pending.length = 0;
      pendingBytes = 0;
    }
  }
  yield* enqueueChecked(`{"key":${JSON.stringify(key)},"turns":[`);
  let first = true;
  for (const turn of entry.turns) {
    yield* enqueueChecked(`${first ? "" : ","}${JSON.stringify(turn)}`);
    first = false;
  }
  yield* enqueueChecked(`]`);
  if (entry.lastExtractionAt !== undefined) {
    yield* enqueueChecked(`,"lastExtractionAt":${JSON.stringify(entry.lastExtractionAt)}`);
  }
  if (entry.extractionCount !== undefined) {
    yield* enqueueChecked(`,"extractionCount":${JSON.stringify(entry.extractionCount)}`);
  }
  if (Array.isArray(entry.retainedTurns)) {
    yield* enqueueChecked(`,"retainedTurns":[`);
    first = true;
    for (const turn of entry.retainedTurns) {
      yield* enqueueChecked(`${first ? "" : ","}${JSON.stringify(turn)}`);
      first = false;
    }
    yield* enqueueChecked(`]`);
  }
  yield* enqueueChecked(`}`);
  if (pending.length > 0) yield pending.join("");
}

/**
 * One file per buffer session under `<stateDir>/buffer/`, so the observe hot
 * path persists only the session that changed. All writes happen under
 * SmartBuffer's serialized mutation chain (one writer per process).
 *
 * Sessions claimed by `remnic buffer drain` (see buffer-drain-claims.ts) are
 * owned by the drain: `save` hands the in-memory entry INTO the claim
 * (identity-deduped merge) instead of writing a session file, so a live
 * buffer owner can never resurrect claimed turns.
 */
export class BufferSessionFiles {
  private dirVerified = false;
  private readonly claimsStore: BufferDrainClaims;

  constructor(
    private readonly stateDir: string,
    private readonly io: BufferFileIo,
  ) {
    this.claimsStore = new BufferDrainClaims(stateDir, io);
  }

  /** The drain-claim store for this state dir (CLI scan + claim ops). */
  get claims(): BufferDrainClaims {
    return this.claimsStore;
  }

  /** Sync gate check: is this session claimed by a buffer drain? */
  isClaimed(key: string): boolean {
    return this.claimsStore.isClaimed(key);
  }

  private get dir(): string {
    return path.join(this.stateDir, "buffer");
  }

  private fileFor(key: string): string {
    return path.join(this.dir, bufferSessionFileName(key));
  }

  private admissionMetaPath(): string {
    return path.join(this.dir, ADMISSION_IDEMPOTENCY_FILE);
  }

  private async readAdmissionIdempotency(): Promise<Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder">> {
    let raw: string;
    try {
      raw = await this.io.read(this.admissionMetaPath());
    } catch (err) {
      if (err instanceof Error && isMissing(asFsError(err))) return {};
      throw err;
    }
    try {
      const body: AdmissionIdempotencyFileBody = JSON.parse(raw);
      const rawKeys = body.keys;
      if (rawKeys == null || Array.isArray(rawKeys)) return {};
      // SAFETY: admission file contract — keys is a plain record of finite turn counts.
      const map = Object.create(null) as Record<string, number>;
      for (const [key, value] of Object.entries(rawKeys)) {
        const count = Number(value);
        if (Number.isFinite(count)) map[key] = count;
      }
      const loaded: Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder"> = {
        admissionIdempotency: map,
      };
      if (Array.isArray(body.order) && body.order.length > 0) {
        const order: string[] = [];
        for (const entry of body.order) {
          const slot = String(entry);
          if (Object.hasOwn(map, slot)) order.push(slot);
        }
        if (order.length > 0) loaded.admissionIdempotencyOrder = order;
      }
      return loaded;
    } catch (err) {
      log.warn(
        `buffer: unreadable admission idempotency file; starting empty (${err instanceof Error ? err.message : String(err)})`,
      );
      return {};
    }
  }

  /** Persist observe-buffer idempotency metadata (production storage path). */
  async saveAdmissionIdempotency(state: BufferState): Promise<void> {
    const keys = state.admissionIdempotency;
    if (!keys || Object.keys(keys).length === 0) {
      await this.assertDirSafe();
      try {
        await unlink(this.admissionMetaPath());
      } catch (err) {
        if (!(err instanceof Error) || !isMissing(asFsError(err))) throw err;
      }
      return;
    }
    await this.assertDirSafe();
    const order = state.admissionIdempotencyOrder ?? Object.keys(keys);
    await this.io.write(
      this.admissionMetaPath(),
      JSON.stringify({ keys, order }),
    );
  }

  /**
   * Refuse a symlinked buffer directory: following it would send buffered
   * conversation data (and deletions) outside the memory root. One lstat of
   * one directory, cached after it passes, so the observe path pays nothing
   * per write; the cache is dropped on any failure.
   */
  private async assertDirSafe(): Promise<void> {
    if (this.dirVerified) return;
    let stat: Stats | null = null;
    try {
      stat = await lstat(this.dir);
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(asFsError(err))) throw err;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw new Error(`buffer session directory must be a real directory, not a symlink or file: ${this.dir}`);
    }
    this.dirVerified = stat !== null;
  }

  /**
   * Write the session body: streamed chunk by chunk when the io supports it
   * (never one string of the whole entry), whole-string fallback otherwise.
   * Atomicity (temp + rename) is the io implementation's contract.
   */
  private async writeEntryFile(key: string, entry: BufferEntryState): Promise<void> {
    await this.assertDirSafe();
    if (this.io.writeChunks) {
      await this.io.writeChunks(this.fileFor(key), serializeSessionEntryChunks(key, entry));
      return;
    }
    await this.io.write(this.fileFor(key), JSON.stringify({ key, ...entry }));
  }

  /** Persist ONE session atomically. Compact JSON: machine-read state, and
   * pretty-printing a large buffer costs CPU and bytes on every observe.
   * A drain-claimed session is handed over instead (see class doc). */
  async save(key: string, entry: BufferEntryState): Promise<BufferSessionSaveOutcome> {
    if (this.isClaimed(key)) {
      // Consume the tombstone ONLY when the drain finished (acked: extracted
      // turns recorded, nothing pending, no lease). Partial `drained` just
      // means chunks completed — the drainer may still be running, and
      // releasing here would unlink its claim and turn its later writes into
      // no-ops.
      if (await this.claimsStore.isDrained(key)) {
        const drained = await this.claimsStore.drainedTurns(key);
        // The drain finished this session: the claim is a tombstone. Write
        // the owner's fresh remainder back as a session file (the drained
        // turns are subtracted here too, so a caller that did not subtract
        // them cannot resurrect them) and release the tombstone.
        const fresh: BufferEntryState = { ...entry, turns: subtractBufferTurnsByMarkers(entry.turns, drained.turns) };
        if (entry.retainedTurns && entry.retainedTurns.length > 0) {
          fresh.retainedTurns = subtractBufferTurnsByMarkers(entry.retainedTurns, drained.retainedTurns);
          if (fresh.retainedTurns.length === 0) delete fresh.retainedTurns;
        }
        await this.writeEntryFile(key, fresh);
        await this.claimsStore.release(key);
        return { status: "saved", drainedTurns: drained };
      }
      await this.claimsStore.mergeIntoClaim(key, entry);
      return { status: "handed_over" };
    }
    await this.writeEntryFile(key, entry);
    return { status: "saved" };
  }

  /** Remove one session's file. Idempotent: an absent file is fine. */
  async remove(key: string): Promise<void> {
    await this.assertDirSafe();
    try {
      await unlink(this.fileFor(key));
    } catch (err) {
      if (!(err instanceof Error) || !isMissing(asFsError(err))) throw err;
    }
  }

  private async listFiles(): Promise<string[]> {
    await this.assertDirSafe();
    try {
      const dirents = await readdir(this.dir, { withFileTypes: true });
      // Regular files only: a symlink inside the directory is never followed.
      return dirents.filter((d) => d.isFile() && d.name.endsWith(".json")).map((d) => d.name);
    } catch (err) {
      if (err instanceof Error && isMissing(asFsError(err))) return [];
      throw err;
    }
  }

  /** Read every per-session file. Corrupt files are skipped (and logged) so
   * one bad file cannot nuke the other sessions' buffered turns. */
  private async readAll(): Promise<{ entries: Map<string, BufferEntryState>; fileCount: number }> {
    const names = await this.listFiles();
    const entries = new Map<string, BufferEntryState>();
    for (const name of names) {
      try {
        const body: SessionFileBody = JSON.parse(await this.io.read(path.join(this.dir, name)));
        const parsed = entryFromBody(body);
        if (!parsed) throw new Error("invalid buffer session file shape");
        if (entries.has(parsed.key)) {
          log.warn(`buffer: duplicate session file for key ${parsed.key} (${name}); keeping the first`);
          continue;
        }
        entries.set(parsed.key, parsed.entry);
      } catch (err) {
        // A locked store or a wrong key is not a corrupt file: reading it as empty would let
        // later saves replace the real encrypted session.
        if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
        log.warn(`buffer: skipping unreadable per-session buffer file ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { entries, fileCount: names.length };
  }

  /**
   * Read the legacy single-file buffer.json for migration. Null when absent,
   * or unreadable while session files exist (they are authoritative; a
   * corrupt leftover must not block startup). With no session files a corrupt
   * legacy file THROWS, preserving the old contract so callers can reset it.
   */
  private async readLegacy(hasSessionFiles: boolean): Promise<BufferState | null> {
    let raw: string;
    try {
      raw = await this.io.read(path.join(this.stateDir, "buffer.json"));
    } catch (err) {
      if (err instanceof SecureStoreLockedError) throw err;
      if (err instanceof Error && isMissing(asFsError(err))) return null;
      throw err;
    }
    try {
      const legacy: BufferState = JSON.parse(raw);
      return legacy;
    } catch (err) {
      if (!hasSessionFiles) throw err;
      log.warn(
        `buffer: legacy buffer.json is unreadable but per-session buffer files exist; ` +
          `ignoring the legacy file (${err instanceof Error ? err.message : String(err)})`,
      );
      return null;
    }
  }

  /**
   * Load the whole buffer, migrating a legacy buffer.json once. A per-session
   * file that parsed wins over the legacy snapshot (a crash mid-migration
   * leaves exactly that pair); legacy entries without a usable file are
   * written out, then the legacy file is retired. Both steps are idempotent.
   */
  async load(): Promise<BufferState> {
    const { entries, fileCount } = await this.readAll();
    const legacy = await this.readLegacy(fileCount > 0);
    if (legacy !== null) {
      for (const [key, entry] of legacyStateToEntries(legacy)) {
        if (entries.has(key)) continue;
        entries.set(key, entry);
        await this.save(key, entry);
      }
      try {
        await unlink(path.join(this.stateDir, "buffer.json"));
      } catch (err) {
        if (!(err instanceof Error) || !isMissing(asFsError(err))) throw err;
      }
    }
    return this.toBufferState(entries);
  }

  /**
   * Read-only twin of load() for dry-run planning: merges a legacy
   * buffer.json in memory WITHOUT writing session files or retiring
   * buffer.json — the command's "change nothing" promise.
   */
  async loadReadOnly(): Promise<BufferState> {
    const { entries, fileCount } = await this.readAll();
    const legacy = await this.readLegacy(fileCount > 0);
    if (legacy !== null) {
      for (const [key, entry] of legacyStateToEntries(legacy)) {
        if (!entries.has(key)) entries.set(key, entry);
      }
    }
    return this.toBufferState(entries);
  }

  /** Count-only twin of loadReadOnly for backlog polling: the file backend
   *  keeps turn counts only inside each session document, so it reads the
   *  same files and counts the parsed turns — interface parity with the
   *  WAL backend, which answers this without decrypting row bodies. */
  async peekCounts(activity?: Map<string, number>): Promise<Map<string, BufferEntryCounts>> {
    return bufferEntryCounts(await this.loadReadOnly(), activity);
  }

  private async toBufferState(entries: Map<string, BufferEntryState>): Promise<BufferState> {
    const out: NonNullable<BufferState["entries"]> = Object.create(null);
    for (const [key, entry] of entries) out[key] = entry;
    const def = entries.get("default");
    const admission = await this.readAdmissionIdempotency();
    return {
      turns: def?.turns ?? [],
      lastExtractionAt: def?.lastExtractionAt ?? null,
      extractionCount: def?.extractionCount ?? 0,
      entries: out,
      ...admission,
    };
  }

  /**
   * Reconcile the files with a WHOLE buffer state: write every entry, then
   * delete files for keys no longer present. Writes first, deletes last: a
   * crash leaves stale extra files (removed by the next reconcile) but never
   * loses sessions the state says exist. Not on the observe hot path.
   */
  async reconcile(state: BufferState): Promise<void> {
    const entries = legacyStateToEntries(state);
    const existing = await this.listFiles();
    for (const [key, entry] of entries) await this.save(key, entry);
    const live = new Set([...entries.keys()].map((key) => bufferSessionFileName(key)));
    for (const name of existing) {
      if (live.has(name)) continue;
      try {
        await unlink(path.join(this.dir, name));
      } catch (err) {
        if (!(err instanceof Error) || !isMissing(asFsError(err))) throw err;
      }
    }
  }
}
