/**
 * Buffer session-store selection + the per-dir registration the orchestrator
 * performs (issue #3867).
 *
 * `BufferSessionStore` is the public surface both backends share —
 * `BufferSessionFiles` (one JSON file per session, the default) and
 * `BufferSessionWal` (append-only SQLite WAL, `bufferSessionWalEnabled`).
 * The registry is keyed per memory root and resolved by ancestor walk so a
 * StorageManager over a namespace child dir inherits the root's mode
 * (okfConformance parity); unregistered dirs always get the file backend.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { log } from "../logger.js";
import {
  decryptFileBody,
  encryptFileBody,
  filePathAad,
  isEncryptedFile,
  readMaybeEncryptedFileChunks,
  SecureStoreLockedError,
  writeMaybeEncryptedFile,
  writeMaybeEncryptedFileChunks,
} from "../secure-store/secure-fs.js";
import type { BufferDrainClaims, BufferSessionSaveOutcome } from "./buffer-drain-claims.js";
import { BufferSessionFiles, type BufferFileIo } from "./buffer-session-files.js";
import { BufferSessionWal, WAL_DB_NAME, type BufferSessionWalCrypto } from "./buffer-session-wal.js";
import type { BufferEntryCounts } from "../buffer-turn-helpers.js";
import type { BufferEntryState, BufferState } from "../types.js";

export interface BufferSessionStore {
  readonly claims: BufferDrainClaims;
  isClaimed(key: string): boolean;
  save(key: string, entry: BufferEntryState): Promise<BufferSessionSaveOutcome>;
  remove(key: string): Promise<void>;
  load(): Promise<BufferState>;
  /** Read-only inspection (dry-run planning): never migrates, retires, or
   *  creates the WAL database. */
  loadReadOnly(): Promise<BufferState>;
  /** Count-only read-only inspection for backlog polling: per-key pending
   *  turn counts. The WAL backend answers without decrypting row bodies;
   *  the file backend counts the parsed entries. Optionally collect activity
   *  times (epoch ms) alongside counts for idle-aware discovery. */
  peekCounts(activity?: Map<string, number>): Promise<Map<string, BufferEntryCounts>>;
  reconcile(state: BufferState): Promise<void>;
  saveAdmissionIdempotency(state: BufferState): Promise<void>;
}

export type BufferSessionStoreMode = "files" | "wal";

/** The StorageManager internals the store IO needs. Kept structural so this
 *  module never imports the class (bundle-split statics hazard, #1809). */
export interface BufferSessionStoreHost {
  readonly baseDir: string;
  readonly stateDir: string;
  _secureStoreKey: Buffer | null;
  resolveWriteKey(forceEncrypt?: boolean): Buffer | null;
  readStorageSecureFile(filePath: string): Promise<string>;
  writeStorageSecureFile(filePath: string, content: string | Buffer): Promise<void>;
  appendStorageSecureFile(filePath: string, content: string): Promise<void>;
  notifyCatalogWriteForPath(filePath: string): void;
}

const modeByDir = new Map<string, BufferSessionStoreMode>();

/** Register the operator's `bufferSessionWalEnabled` choice for a memory
 *  root BEFORE any StorageManager is built over it. Unregistered dirs stay
 *  on the file backend; only an explicit `true` selects WAL. */
export function registerBufferSessionStoreMode(memoryDir: string, walEnabled: boolean | undefined): void {
  modeByDir.set(path.resolve(memoryDir), walEnabled === true ? "wal" : "files");
}

/** Resolve the registered mode for `dir` by walking ancestors — the root's
 *  registration covers `namespaces/<tok>` and cold-storage child dirs. */
export function resolveBufferSessionStoreMode(dir: string): BufferSessionStoreMode {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const registered = modeByDir.get(d);
    if (registered !== undefined) return registered;
    if (d === path.dirname(d)) return "files";
  }
}

function bufferFileIo(mgr: BufferSessionStoreHost): BufferFileIo {
  return {
    read: (p) => mgr.readStorageSecureFile(p),
    write: (p, c) => mgr.writeStorageSecureFile(p, c),
    stage: (p, content, aadFilePath) =>
      writeMaybeEncryptedFile(p, content, mgr.resolveWriteKey(), { aadFilePath }, mgr.baseDir),
    append: (p, c) => mgr.appendStorageSecureFile(p, c),
    readChunks: (p, onChunk) => readMaybeEncryptedFileChunks(p, mgr._secureStoreKey, mgr.baseDir, onChunk),
    writeChunks: (p, chunks) =>
      writeMaybeEncryptedFileChunks(p, chunks, mgr.resolveWriteKey(), mgr.baseDir).then(() =>
        mgr.notifyCatalogWriteForPath(p),
      ),
  };
}

/** Seal/open for WAL rows: identical key resolution to file writes (a paused
 *  encrypt-on-write stays plaintext; a required-but-locked store throws on
 *  write and refuses the read here), keyed by a per-row virtual path AAD. */
function walCrypto(mgr: BufferSessionStoreHost): BufferSessionWalCrypto {
  return {
    seal: (content, aadPath) => {
      const key = mgr.resolveWriteKey();
      return key === null
        ? Buffer.from(content)
        : encryptFileBody(content, key, filePathAad(aadPath, mgr.baseDir));
    },
    open: (blob, aadPath) => {
      if (!isEncryptedFile(blob)) return Buffer.from(blob);
      const key = mgr._secureStoreKey;
      if (key === null) {
        throw new SecureStoreLockedError(
          "secure-store is locked — cannot read encrypted buffer rows. " +
            "Run `remnic secure-store unlock` to decrypt, or restart the daemon after unlocking.",
        );
      }
      return decryptFileBody(blob, key, filePathAad(aadPath, mgr.baseDir));
    },
  };
}

/**
 * Build the session store for `mgr`. WAL mode falls back to the file backend
 * when better-sqlite3 is missing or the db refuses to open — a buffer that
 * cannot persist at all is worse than a slow one.
 */
export function createBufferSessionStore(
  mgr: BufferSessionStoreHost,
  opts?: { readOnly?: boolean },
): BufferSessionStore {
  const io = bufferFileIo(mgr);
  if (resolveBufferSessionStoreMode(mgr.baseDir) !== "wal") {
    // A WAL database already owns the buffered state: migration retired
    // the session files, so the file backend would read an empty buffer
    // and writes through it would be discarded as stale on the next WAL
    // open. Refuse the downgrade with an actionable error instead.
    if (existsSync(path.join(mgr.stateDir, "buffer", WAL_DB_NAME))) {
      throw new Error(
        `bufferSessionWalEnabled is off but ${WAL_DB_NAME} already exists in state/buffer; ` +
          "re-enable WAL (bufferSessionWalEnabled: true) to read the migrated session buffer",
      );
    }
    return new BufferSessionFiles(mgr.stateDir, io);
  }
  try {
    return opts?.readOnly === true
      ? BufferSessionWal.openReadOnly(mgr.stateDir, io, walCrypto(mgr))
      : BufferSessionWal.open(mgr.stateDir, io, walCrypto(mgr));
  } catch (err) {
    // An existing database owns buffered state: file fallback would hide
    // every WAL row, and writes made through it are discarded as stale on
    // the next successful WAL open (row wins, file retires). Only a
    // first-use failure — no db file yet — may degrade to files.
    if (existsSync(path.join(mgr.stateDir, "buffer", WAL_DB_NAME))) throw err;
    log.warn(
      `buffer: WAL session store unavailable (${err instanceof Error ? err.message : String(err)}); using per-session files`,
    );
    return new BufferSessionFiles(mgr.stateDir, io);
  }
}
