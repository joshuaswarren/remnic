/**
 * Transparent file-level encryption for the secure-store module.
 *
 * Issue #690 (PR 3/4) — storage.ts integration layer.
 *
 * This module sits between the raw filesystem and StorageManager.
 * Every memory file is either:
 *   - a plain UTF-8 text file (legacy, back-compat), or
 *   - a REMNIC-ENC sealed file (AES-256-GCM, see format below).
 *
 * On-disk format
 * --------------
 * Encrypted files begin with a 9-byte magic header:
 *
 *   REMNIC-ENC  (7 ASCII bytes)
 *   VER         (1 byte, currently 0x01)
 *   FLAGS       (1 byte, reserved, must be 0x00)
 *
 * Followed immediately by a `seal()` envelope from `cipher.ts`:
 *
 *   [VERSION:1][SALT:16][IV:12][AUTHTAG:16][CIPHERTEXT:...]
 *
 * The magic header makes encrypted files sniffable without attempting
 * a full `open()` call and gives operators a clear signal that the
 * file cannot be read by opening it in an editor.
 *
 * AAD
 * ---
 * The file path relative to the memory root is bound as Associated
 * Authenticated Data (AAD) on both encrypt and decrypt. This means
 * moving or renaming an encrypted file without re-encrypting it will
 * cause auth-tag failure on the next read — the file is tied to its
 * path. Callers that move files must re-encrypt them.
 *
 * Back-compat
 * -----------
 * `readMaybeEncryptedFile` transparently handles both formats: if the
 * file does NOT start with the magic bytes, it is returned as-is (plain
 * text). This lets an operator migrate incrementally: newly-written
 * files are encrypted while existing files continue to be read in plain
 * form until `migrateMemoryDirToEncrypted` is run.
 *
 * Naming: `secure-fs.ts` (not `vault-fs.ts`) — see `kdf.ts` naming note.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open as openFile, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** Decoded-chunk size for {@link readMaybeEncryptedFileChunks} (1 MiB). */
const CHUNK_DECODE_BYTES = 1 << 20;

import {
  AUTH_TAG_LENGTH,
  ENVELOPE_HEADER_SIZE,
  ENVELOPE_LAYOUT,
  ENVELOPE_SALT_LENGTH,
  ENVELOPE_VERSION,
  IV_LENGTH,
  generateSalt,
  open as openEnvelope,
  parseEnvelope,
  seal,
} from "./cipher.js";
import { RECALL_FALLBACK_DIRS } from "../utils/category-dir.js";
import { isErrnoCode } from "../utils/errno.js";
import { readStoreFileBufferTolerant as readStoreFileBuffer } from "./entity-file-read.js";

// ---------------------------------------------------------------------------
// Error classes
// ---------------------------------------------------------------------------

/**
 * Thrown when a read is attempted but the keyring entry for this
 * store is absent (i.e. `secure-store unlock` has not been run
 * since the last daemon start).
 */
export class SecureStoreLockedError extends Error {
  constructor(message = "secure-store is locked — run `remnic secure-store unlock` to decrypt") {
    super(message);
    this.name = "SecureStoreLockedError";
  }
}

/**
 * Thrown when `open()` fails because the auth tag does not validate.
 * This covers both wrong-key and tampered-ciphertext scenarios —
 * intentionally indistinguishable from the caller's perspective.
 */
export class SecureStoreDecryptError extends Error {
  constructor(message = "secure-store decryption failed — wrong key or tampered ciphertext") {
    super(message);
    this.name = "SecureStoreDecryptError";
  }
}

/** An encrypted file has a valid file header but an incomplete envelope header. */
export class SecureStoreTruncatedEnvelopeError extends Error {
  constructor(length: number) {
    super(`envelope too short: need ≥ ${ENVELOPE_HEADER_SIZE} bytes, got ${length}`);
    this.name = "SecureStoreTruncatedEnvelopeError";
  }
}

// ---------------------------------------------------------------------------
// Magic header
// ---------------------------------------------------------------------------

/** Magic bytes: the ASCII string "REMNIC-ENC" (10 bytes). */
export const MAGIC_BYTES = Buffer.from("REMNIC-ENC", "ascii");

/** Current on-disk version byte. */
export const FILE_FORMAT_VERSION = 0x01;

/** Reserved flags byte — must be 0x00. */
export const FILE_FORMAT_FLAGS = 0x00;

/** Total size of the magic header prefix (magic + version + flags). */
export const MAGIC_HEADER_SIZE = MAGIC_BYTES.length + 2; // 12 bytes

/**
 * Exact, deterministic bytes `writeMaybeEncryptedFile` adds to an encrypted
 * file beyond its plaintext body: the magic header prefix plus the fixed
 * envelope header (version + salt + IV + auth tag). AES-256-GCM ciphertext
 * matches the plaintext length and the state-file write path applies no
 * compression, so an encrypted state file is exactly `plaintext +
 * SECURE_STORE_ENVELOPE_OVERHEAD_BYTES` on disk. Compaction reserves this so an
 * encrypted ledger lands strictly below the reader's whole-file decrypt cap
 * (issue #2033).
 */
export const SECURE_STORE_ENVELOPE_OVERHEAD_BYTES = MAGIC_HEADER_SIZE + ENVELOPE_HEADER_SIZE;

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Return true iff `buf` begins with the REMNIC-ENC magic header.
 * Does not validate the envelope; just identifies the format.
 */
export function isEncryptedFile(buf: Uint8Array): boolean {
  if (buf.length < MAGIC_HEADER_SIZE) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.subarray(0, MAGIC_BYTES.length).equals(MAGIC_BYTES);
}

type PositionedFileReader = {
  read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
};

async function readPositionedPrefix(handle: PositionedFileReader, buffer: Buffer): Promise<number> {
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
    if (result.bytesRead === 0) break;
    bytesRead += result.bytesRead;
  }
  return bytesRead;
}

/**
 * True when the REGULAR file at `probePath` is encrypted at rest (its first
 * bytes are the REMNIC-ENC magic header). ENOENT resolves to false — an absent
 * file has nothing to probe. A symlink, FIFO, device, or any other non-regular
 * path is REFUSED with a throw rather than opened: opening a FIFO blocks until a
 * writer appears and a symlink would redirect the probe outside our tree. The
 * ledgers and per-event spills we manage are always regular files, so a
 * non-regular path is an anomaly the caller must treat as unsafe, never follow
 * (#2033). Shared by the CLI ledger recovery probe and the auto-compaction probe
 * so both enforce identical open safety.
 */
export async function probeEncryptedRegularFileHeader(probePath: string): Promise<boolean> {
  let entryStat;
  try {
    entryStat = await lstat(probePath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return false;
    throw err;
  }
  if (!entryStat.isFile()) {
    throw new Error(
      `refusing to probe non-regular state path ${probePath} ` +
        `(symlink/FIFO/device); opening it could block or escape containment (#2033)`
    );
  }
  const handle = await openFile(probePath, "r");
  try {
    const header = Buffer.alloc(MAGIC_HEADER_SIZE);
    const bytesRead = await readPositionedPrefix(handle, header);
    return isEncryptedFile(header.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Encrypt / decrypt file body
// ---------------------------------------------------------------------------

/**
 * Encrypt `plain` (UTF-8 content of a memory file) and return a
 * Buffer ready to write to disk.
 *
 * @param plain  Plain-text file content (UTF-8 string or Buffer).
 * @param key    32-byte AES-256 key from the keyring.
 * @param aad    Optional associated data — defaults to empty if omitted.
 *               Callers should pass the file path relative to memoryDir
 *               so the ciphertext is bound to its location.
 */
export function encryptFileBody(plain: string | Buffer, key: Buffer, aad?: Buffer): Buffer {
  const plainBuf = typeof plain === "string" ? Buffer.from(plain, "utf8") : plain;
  const salt = generateSalt();
  const envelope = seal(key, salt, plainBuf, aad ? { aad } : {});

  const header = Buffer.alloc(MAGIC_HEADER_SIZE);
  MAGIC_BYTES.copy(header, 0);
  header.writeUInt8(FILE_FORMAT_VERSION, MAGIC_BYTES.length);
  header.writeUInt8(FILE_FORMAT_FLAGS, MAGIC_BYTES.length + 1);

  return Buffer.concat([header, envelope]);
}

/**
 * Decrypt a buffer produced by `encryptFileBody` and return the
 * original UTF-8 content.
 *
 * Throws `SecureStoreDecryptError` on auth failure (wrong key or tampered
 * ciphertext), and `SecureStoreTruncatedEnvelopeError` on a short envelope.
 * Other format errors (e.g. unsupported versions) still throw plain `Error`.
 */
export function decryptFileBody(buf: Buffer, key: Buffer, aad?: Buffer): Buffer {
  if (!isEncryptedFile(buf)) {
    throw new Error("decryptFileBody: buffer does not start with REMNIC-ENC magic header");
  }
  const version = buf.readUInt8(MAGIC_BYTES.length);
  if (version !== FILE_FORMAT_VERSION) {
    throw new Error(
      `decryptFileBody: unsupported file format version ${version} (this build supports ${FILE_FORMAT_VERSION})`
    );
  }
  const flags = buf.readUInt8(MAGIC_BYTES.length + 1);
  if (flags !== FILE_FORMAT_FLAGS) {
    throw new Error(`decryptFileBody: unknown flags byte 0x${flags.toString(16).padStart(2, "0")}`);
  }
  const envelope = buf.subarray(MAGIC_HEADER_SIZE);
  if (envelope.length < ENVELOPE_HEADER_SIZE) {
    throw new SecureStoreTruncatedEnvelopeError(envelope.length);
  }
  parseEnvelope(envelope);
  try {
    return openEnvelope(key, envelope, aad ? { aad } : {});
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SecureStoreDecryptError(`secure-store decryption failed: ${msg}`);
  }
}

function buildHeaderAad(salt: Uint8Array): Buffer {
  const out = Buffer.alloc(1 + ENVELOPE_SALT_LENGTH);
  out.writeUInt8(ENVELOPE_VERSION, 0);
  Buffer.from(salt).copy(out, 1);
  return out;
}

// ---------------------------------------------------------------------------
// Path → AAD helper
// ---------------------------------------------------------------------------

/**
 * Build the AAD buffer for a file at `filePath` relative to
 * `memoryDir`. The AAD binds the ciphertext to its path so a
 * file cannot be silently relocated without re-encryption.
 *
 * When `memoryDir` is supplied and `filePath` is absolute, the
 * relative sub-path is used. Otherwise `filePath` is used verbatim.
 */
export function filePathAad(filePath: string, memoryDir?: string): Buffer {
  let rel = filePath;
  if (memoryDir && path.isAbsolute(filePath)) {
    rel = path.relative(memoryDir, filePath);
  }
  return Buffer.from(rel, "utf8");
}

// ---------------------------------------------------------------------------
// High-level read / write helpers
// ---------------------------------------------------------------------------

/**
 * Read a file from `filePath`.
 *
 * - If the file is plaintext (no magic header), return its content
 *   as-is — back-compat with unencrypted stores.
 * - If the file is encrypted AND `key` is provided, decrypt and return
 *   the plaintext content.
 * - If the file is encrypted AND `key` is null, throw
 *   `SecureStoreLockedError`.
 *
 * @param filePath  Absolute path to the file.
 * @param key       32-byte AES-256 key, or null when the store is locked.
 * @param memoryDir Memory root for path-bound AAD.  Should be absolute.
 */
export async function readMaybeEncryptedFileBuffer(
  filePath: string,
  key: Buffer | null,
  memoryDir?: string,
  opts?: { aadFilePath?: string }
): Promise<Buffer> {
  const buf = memoryDir ? await readStoreFileBuffer(filePath, memoryDir) : await readFile(filePath);
  if (!isEncryptedFile(buf)) {
    // Plain file — legacy or unencrypted store.
    return buf;
  }
  // Encrypted — key required.
  if (key === null) {
    throw new SecureStoreLockedError(
      `secure-store is locked — cannot read encrypted file at ${filePath}. Run \`remnic secure-store unlock\` to decrypt.`
    );
  }
  return decryptFileBodyForPath(buf, key, filePath, memoryDir, opts?.aadFilePath);
}

export async function readMaybeEncryptedFile(
  filePath: string,
  key: Buffer | null,
  memoryDir?: string
): Promise<string> {
  return (await readMaybeEncryptedFileBuffer(filePath, key, memoryDir)).toString("utf8");
}

/**
 * Read `filePath` as decoded UTF-8 TEXT CHUNKS (plain: streamed straight off
 * disk; encrypted: decrypted to a Buffer, then decoded slice by slice), so a
 * consumer never materializes the whole content as one string. V8 caps string
 * length at ~536 MB, so any file that big (e.g. a runaway drain-claim inbox)
 * is unreadable through {@link readMaybeEncryptedFile} forever, even though
 * its bytes are perfectly addressable. Chunk order preserves file order; the
 * final chunk flushes any pending multi-byte sequence. Throws the same errors
 * as {@link readMaybeEncryptedFileBuffer} (ENOENT, locked store, unsafe path).
 */
export async function readMaybeEncryptedFileChunks(
  filePath: string,
  key: Buffer | null,
  memoryDir: string | undefined,
  onChunk: (chunk: string) => void | Promise<void>
): Promise<void> {
  if (await probeEncryptedRegularFileHeader(filePath)) {
    if (key === null) {
      throw new SecureStoreLockedError(
        `secure-store is locked — cannot read encrypted file at ${filePath}. Run \`remnic secure-store unlock\` to decrypt.`
      );
    }
    const buf = memoryDir
      ? await readStoreFileBuffer(filePath, memoryDir)
      : await readFile(filePath);
    const plain = decryptFileBodyForPath(buf, key, filePath, memoryDir);
    const decoder = new TextDecoder("utf-8");
    for (let offset = 0; offset < plain.length; offset += CHUNK_DECODE_BYTES) {
      await onChunk(decoder.decode(plain.subarray(offset, offset + CHUNK_DECODE_BYTES), { stream: true }));
    }
    await onChunk(decoder.decode());
    return;
  }
  const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: CHUNK_DECODE_BYTES });
  for await (const chunk of stream) await onChunk(chunk);
}

/**
 * Write text CHUNKS in order to `filePath` without ever building one string:
 * the whole point is content that must not exist as a single string (V8 caps
 * strings at ~536.87 MB; a bigger claim body was unwritable and unreadable —
 * 2026-12-08 P0). Encrypted stores have no streaming cipher, so the chunks
 * are accumulated as BYTES and sealed by the whole-buffer writer; plain
 * stores are written chunk by chunk to a temp file, fsynced, renamed —
 * the same atomic temp+rename contract as {@link writeMaybeEncryptedFile}.
 */
export async function writeMaybeEncryptedFileChunks(
  filePath: string,
  chunks: Iterable<string>,
  key: Buffer | null,
  memoryDir?: string
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  if (key !== null) {
    const parts: Buffer[] = [];
    for (const chunk of chunks) parts.push(Buffer.from(chunk, "utf8"));
    await writeMaybeEncryptedFile(filePath, Buffer.concat(parts), key, {}, memoryDir);
    return;
  }
  const temp = uniqueAtomicTempPath(filePath, "chunks");
  // 0o600 like every other store write (writeMaybeEncryptedFile's default): the
  // content is buffered conversation text and must not fall back to a umask-widened mode.
  const handle = await openFile(temp, "w", 0o600);
  try {
    for (const chunk of chunks) {
      // A single write() may write fewer bytes than the chunk: always finish
      // the chunk before advancing (a short write followed by sync+rename
      // would land truncated JSON and writeClaimBody would then delete the inbox).
      const data = Buffer.from(chunk, "utf8");
      let offset = 0;
      while (offset < data.length) {
        const { bytesWritten } = await handle.write(data, offset);
        if (bytesWritten <= 0) throw new Error(`short write to ${temp}`);
        offset += bytesWritten;
      }
    }
    await handle.sync();
    await handle.close();
  } catch (err) {
    // An aborted chunk stream (e.g. the body-bound refusal) leaks no fd and
    // leaves no temp behind: close FIRST, then remove.
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw err;
  }
  try {
    // Rename only after the handle is closed and the data is synced; a failed
    // rename removes the temp like every other atomic writer here.
    await rename(temp, filePath);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

export interface WriteMaybeEncryptedFileOptions {
  /**
   * File mode bits. Default 0o600 (owner read/write only).
   * Applied only on create; existing files inherit their existing mode.
   */
  mode?: number;
  /**
   * If true, write atomically via a temp file + rename (CLAUDE.md gotcha #54).
   * Default true.
   */
  atomic?: boolean;
  /**
   * ABSOLUTE final path whose canonical AAD (via {@link filePathAad})
   * replaces the physical `filePath`'s. Used by the offline-sync generation
   * transaction: staged ciphertext physically lives under a staging
   * directory but must decrypt at its FINAL published path after the
   * staging directory is swapped into place by rename. Deriving the AAD
   * from the absolute final path through the SAME filePathAad logic as
   * ordinary reads keeps write and read derivations identical on every
   * platform (POSIX and Windows separators alike). (issue #3148, round 4/5)
   */
  aadFilePath?: string;
}

/**
 * Write `content` to `filePath`.
 *
 * - If `key` is provided and non-null, encrypt the content first.
 * - If `key` is null, write the content as plain UTF-8 (unencrypted store).
 *
 * Writes atomically: content is written to a unique temp file
 * first, then renamed into place (CLAUDE.md gotcha #54 — never delete
 * before write).
 */
export async function writeMaybeEncryptedFile(
  filePath: string,
  content: string | Buffer,
  key: Buffer | null,
  options: WriteMaybeEncryptedFileOptions = {},
  memoryDir?: string
): Promise<void> {
  const { mode = 0o600, atomic = true, aadFilePath } = options;
  await mkdir(path.dirname(filePath), { recursive: true });

  let data: Buffer | string;
  if (key !== null) {
    const aad = aadFilePath !== undefined ? filePathAad(aadFilePath, memoryDir) : filePathAad(filePath, memoryDir);
    data = encryptFileBody(content, key, aad);
  } else {
    data = content;
  }

  if (atomic) {
    const tempPath = uniqueAtomicTempPath(filePath, "tmp");
    try {
      await writeFile(tempPath, data, { mode });
      await rename(tempPath, filePath);
    } catch (err) {
      // Best-effort cleanup of the temp file.
      try {
        await unlink(tempPath);
      } catch {
        // ignore
      }
      throw err;
    }
  } else {
    await writeFile(filePath, data, { mode });
  }
}

export async function writeMaybeEncryptedFileFromChunks(
  filePath: string,
  chunks: AsyncIterable<Buffer>,
  key: Buffer | null,
  options: WriteMaybeEncryptedFileOptions = {},
  memoryDir?: string
): Promise<void> {
  const { mode = 0o600, atomic = true } = options;
  await mkdir(path.dirname(filePath), { recursive: true });
  const writePath = atomic ? `${filePath}.tmp-${process.pid}-${Date.now()}` : filePath;
  let completed = false;
  try {
    const handle = await openFile(writePath, "w", mode);
    try {
      if (key !== null) {
        const salt = generateSalt();
        const iv = randomBytes(IV_LENGTH);
        const header = Buffer.alloc(MAGIC_HEADER_SIZE + ENVELOPE_HEADER_SIZE);
        MAGIC_BYTES.copy(header, 0);
        header.writeUInt8(FILE_FORMAT_VERSION, MAGIC_BYTES.length);
        header.writeUInt8(FILE_FORMAT_FLAGS, MAGIC_BYTES.length + 1);
        const envelopeOffset = MAGIC_HEADER_SIZE;
        header.writeUInt8(ENVELOPE_VERSION, envelopeOffset + ENVELOPE_LAYOUT.version);
        salt.copy(header, envelopeOffset + ENVELOPE_LAYOUT.salt);
        iv.copy(header, envelopeOffset + ENVELOPE_LAYOUT.iv);
        await handle.write(header);

        const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
        const aad = filePathAad(filePath, memoryDir);
        cipher.setAAD(Buffer.concat([buildHeaderAad(salt), aad]));
        for await (const chunk of chunks) {
          if (chunk.length === 0) continue;
          const encrypted = cipher.update(chunk);
          if (encrypted.length > 0) await handle.write(encrypted);
        }
        const final = cipher.final();
        if (final.length > 0) await handle.write(final);
        const authTag = cipher.getAuthTag();
        await handle.write(authTag, 0, authTag.length, MAGIC_HEADER_SIZE + ENVELOPE_LAYOUT.authTag);
      } else {
        for await (const chunk of chunks) {
          if (chunk.length > 0) await handle.write(chunk);
        }
      }
    } finally {
      await handle.close();
    }
    if (atomic) {
      await rename(writePath, filePath);
    }
    completed = true;
  } finally {
    if (!completed && atomic) {
      await unlink(writePath).catch(() => {});
    }
  }
}

/**
 * Stream a file through the secure-store reader without buffering the whole
 * payload. Plaintext files are passed through unchanged; encrypted files are
 * authenticated and decrypted incrementally.
 */
export async function* readMaybeEncryptedFileFromChunks(
  filePath: string,
  key: Buffer | null,
  memoryDir?: string,
  chunkSize = 64 * 1024
): AsyncIterable<Buffer> {
  const handle = await openFile(filePath, "r");
  const headerSize = MAGIC_HEADER_SIZE + ENVELOPE_HEADER_SIZE;
  try {
    const prefix = Buffer.alloc(headerSize);
    const prefixBytes = await readPositionedPrefix(handle, prefix);
    const prefixView = prefix.subarray(0, prefixBytes);
    if (!isEncryptedFile(prefixView)) {
      if (prefixBytes > 0) yield Buffer.from(prefixView);
      let position = prefixBytes;
      const buffer = Buffer.alloc(chunkSize);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        yield Buffer.from(buffer.subarray(0, bytesRead));
      }
      return;
    }
    if (prefixBytes < headerSize) {
      throw new Error(`encrypted file header is truncated: ${filePath}`);
    }
    if (key === null) {
      throw new SecureStoreLockedError(
        `secure-store is locked — cannot read encrypted file at ${filePath}. ` +
          "Run `remnic secure-store unlock` to decrypt."
      );
    }
    const envelope = prefix.subarray(MAGIC_HEADER_SIZE);
    const version = envelope.readUInt8(ENVELOPE_LAYOUT.version);
    if (version !== ENVELOPE_VERSION) {
      throw new Error(`secure-store: unsupported envelope version ${version}`);
    }
    const salt = envelope.subarray(ENVELOPE_LAYOUT.salt, ENVELOPE_LAYOUT.salt + ENVELOPE_SALT_LENGTH);
    const iv = envelope.subarray(ENVELOPE_LAYOUT.iv, ENVELOPE_LAYOUT.iv + IV_LENGTH);
    const authTag = envelope.subarray(ENVELOPE_LAYOUT.authTag, ENVELOPE_LAYOUT.authTag + AUTH_TAG_LENGTH);
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAAD(Buffer.concat([buildHeaderAad(salt), filePathAad(filePath, memoryDir)]));
    decipher.setAuthTag(authTag);
    let position = headerSize;
    const buffer = Buffer.alloc(chunkSize);
    try {
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const plain = decipher.update(buffer.subarray(0, bytesRead));
        if (plain.length > 0) yield plain;
      }
      const final = decipher.final();
      if (final.length > 0) yield final;
    } catch (err) {
      if (err instanceof SecureStoreDecryptError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new SecureStoreDecryptError(`secure-store decryption failed: ${message}`);
    }
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

export interface MigrateResult {
  /** Number of files successfully encrypted. */
  encrypted: number;
  /** Number of files already encrypted (skipped). */
  skipped: number;
  /** Files that failed to encrypt (path → error message). */
  errors: Array<{ filePath: string; error: string }>;
}

export interface DecryptResult {
  /** Number of files successfully decrypted back to plaintext. */
  decrypted: number;
  /** Number of files already plaintext (skipped). */
  skipped: number;
  /** Files that failed to decrypt (path → error message). */
  errors: Array<{ filePath: string; error: string }>;
}

/**
 * Walk `dir` recursively, find encryptable storage-managed files that are not
 * yet encrypted, and re-write them as encrypted files under `key`.
 *
 * Safety rules per CLAUDE.md gotchas #54 and #25:
 *   1. A page-version snapshot is taken (via `createVersion`) BEFORE
 *      each overwrite so the plaintext version is preserved in history.
 *      Since this module has no direct access to `page-versioning.ts`
 *      internals, callers who have page-versioning configured should
 *      pass `onBeforeEncrypt` to take the snapshot.
 *   2. The new encrypted content is written to a temp file first,
 *      then renamed atomically — never deleted before written.
 *   3. If encryption of any file fails, the error is recorded and the
 *      original file is left intact (partial migration is safe).
 *
 * @param dir              Absolute path to the memory directory.
 * @param key              32-byte AES-256 key.
 * @param onBeforeEncrypt  Optional callback invoked before encrypting
 *                         each file. Can be used to take page-version
 *                         snapshots. Errors here are non-fatal.
 */
export async function migrateMemoryDirToEncrypted(
  dir: string,
  key: Buffer,
  onBeforeEncrypt?: (filePath: string) => Promise<void>
): Promise<MigrateResult> {
  const result: MigrateResult = { encrypted: 0, skipped: 0, errors: [] };

  const files = await collectEncryptableStorageFiles(dir);
  for (const filePath of files) {
    try {
      const buf = await readFile(filePath);
      if (isEncryptedFile(buf)) {
        result.skipped++;
        continue;
      }
      // Call optional pre-encryption hook (e.g. page-version snapshot).
      if (onBeforeEncrypt) {
        try {
          await onBeforeEncrypt(filePath);
        } catch {
          // Non-fatal — continue with encryption even if snapshot fails.
        }
      }
      const content = buf.toString("utf8");
      const aad = filePathAad(filePath, dir);
      const encrypted = encryptFileBody(content, key, aad);

      // Atomic write: temp → rename (gotcha #54).
      const tempPath = uniqueAtomicTempPath(filePath, "enc-tmp");
      try {
        await writeFile(tempPath, encrypted, { mode: 0o600 });
        await rename(tempPath, filePath);
        result.encrypted++;
      } catch (writeErr) {
        // Clean up temp file, leave original intact.
        try {
          const { unlink } = await import("node:fs/promises");
          await unlink(tempPath);
        } catch {
          // ignore
        }
        throw writeErr;
      }
    } catch (err) {
      result.errors.push({
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

/**
 * Walk `dir` recursively, find storage-managed encrypted files, and
 * re-write them as plaintext under the same paths.
 *
 * This is the reversible counterpart to {@link migrateMemoryDirToEncrypted}.
 * It only touches files under the same storage-managed roots, skips
 * plaintext files, skips symlinks, excludes `.secure-store/`, and writes
 * each plaintext replacement via temp-file + rename so a per-file failure
 * leaves the ciphertext intact.
 */
export async function decryptMemoryDirToPlaintext(dir: string, key: Buffer): Promise<DecryptResult> {
  const result: DecryptResult = { decrypted: 0, skipped: 0, errors: [] };

  const files = await collectStorageManagedFiles(dir, isDecryptableStoragePath);
  for (const filePath of files) {
    try {
      const buf = await readFile(filePath);
      if (!isEncryptedFile(buf)) {
        result.skipped++;
        continue;
      }

      const plaintext = decryptFileBodyForPath(buf, key, filePath, dir);
      const tempPath = uniqueAtomicTempPath(filePath, "dec-tmp");
      try {
        await writeFile(tempPath, plaintext, { mode: 0o600 });
        await rename(tempPath, filePath);
        result.decrypted++;
      } catch (writeErr) {
        try {
          await unlink(tempPath);
        } catch {
          // ignore cleanup errors; original ciphertext is still intact.
        }
        throw writeErr;
      }
    } catch (err) {
      result.errors.push({
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function uniqueAtomicTempPath(filePath: string, label: string): string {
  return `${filePath}.${label}-${process.pid}-${Date.now()}-${randomUUID()}`;
}

function decryptFileBodyForPath(
  buf: Buffer,
  key: Buffer,
  filePath: string,
  memoryDir?: string,
  aadFilePath?: string
): Buffer {
  // A canonical-AAD stage read (offline-sync generation transaction) binds
  // the FINAL published path, not the physical staging path.
  const aad = aadFilePath !== undefined ? filePathAad(aadFilePath, memoryDir) : filePathAad(filePath, memoryDir);
  try {
    return decryptFileBody(buf, key, aad);
  } catch (err) {
    if (!(err instanceof SecureStoreDecryptError)) {
      throw err;
    }
    const legacyRoot = legacyNamespaceAadRootForFile(filePath, memoryDir);
    if (legacyRoot) {
      try {
        return decryptFileBody(buf, key, filePathAad(filePath, legacyRoot));
      } catch {
        // Fall through to the namespace-reader fallback below.
      }
    }

    const topLevelRoot = topLevelAadRootForNamespaceReader(filePath, memoryDir);
    if (topLevelRoot) {
      try {
        return decryptFileBody(buf, key, filePathAad(filePath, topLevelRoot));
      } catch {
        // Preserve the caller-facing error from the canonical decrypt attempt.
      }
    }

    throw err;
  }
}

function topLevelAadRootForNamespaceReader(filePath: string, memoryDir?: string): string | null {
  if (!memoryDir || !path.isAbsolute(filePath)) return null;
  const resolvedMemoryDir = path.resolve(memoryDir);
  const rel = path.relative(resolvedMemoryDir, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = resolvedMemoryDir.split(path.sep);
  if (parts.length < 3 || parts.at(-2) !== "namespaces" || !parts.at(-1)) return null;
  const topLevelRoot = parts.slice(0, -2).join(path.sep) || path.sep;
  const topRel = path.relative(topLevelRoot, filePath);
  if (topRel === "" || topRel.startsWith("..") || path.isAbsolute(topRel)) {
    return null;
  }
  const topParts = topRel.split(path.sep);
  if (topParts[0] !== "namespaces" || topParts[1] !== parts.at(-1)) {
    return null;
  }
  return topLevelRoot;
}

function legacyNamespaceAadRootForFile(filePath: string, memoryDir?: string): string | null {
  if (!memoryDir || !path.isAbsolute(filePath)) return null;
  const rel = path.relative(memoryDir, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts[0] === "namespaces" && parts.length >= 3 && parts[1]) {
    return path.join(memoryDir, "namespaces", parts[1]);
  }
  return null;
}

/**
 * Recursively collect files under `dir` that are read through the
 * storage-layer secure-store helpers, excluding symlinked entries and
 * `.secure-store/` metadata.
 */
async function collectEncryptableStorageFiles(dir: string, rootDir = dir): Promise<string[]> {
  return collectStorageManagedFiles(dir, isEncryptableStoragePath, rootDir);
}

/**
 * Recursively collect regular files under storage-managed roots, excluding
 * symlinked entries and `.secure-store/` metadata. This broader collector is
 * used by the decrypt/disable path so future encrypted sidecars can be
 * restored without requiring extension-specific logic.
 */
async function collectStorageManagedFiles(
  dir: string,
  includeFile: (filePath: string, rootDir: string) => boolean,
  rootDir = dir
): Promise<string[]> {
  const results: string[] = [];
  let scanDir = dir;
  let scanRootDir = rootDir;
  if (path.resolve(dir) === path.resolve(rootDir)) {
    const normalizedRoot = await resolveStorageManagedRootForScan(dir);
    if (!normalizedRoot) return results;
    scanDir = normalizedRoot;
    scanRootDir = normalizedRoot;
  }
  let names: string[];
  try {
    names = await readdir(scanDir, { encoding: "utf8" });
  } catch {
    return results;
  }
  for (const name of names) {
    if (name.startsWith(".secure-store")) continue;
    const full = path.join(scanDir, name);
    let isDir = false;
    let isFile = false;
    try {
      const s = await lstat(full);
      if (s.isSymbolicLink()) continue;
      isDir = s.isDirectory();
      isFile = s.isFile();
    } catch {
      continue;
    }
    if (isDir) {
      const sub = await collectStorageManagedFiles(full, includeFile, scanRootDir);
      results.push(...sub);
    } else if (isFile && includeFile(full, scanRootDir)) {
      results.push(full);
    }
  }
  return results;
}

async function resolveStorageManagedRootForScan(dir: string): Promise<string | null> {
  const lstatPath = normalizePathForLstat(dir);
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(lstatPath);
  } catch (error) {
    if (isFsErrorWithCode(error, "ENOENT")) return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`secure-store migration root must not be a symlink: ${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`secure-store migration root must be a directory: ${dir}`);
  }
  return lstatPath;
}

function normalizePathForLstat(filePath: string): string {
  return stripTrailingPathSeparators(path.normalize(filePath));
}

function isFsErrorWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

function stripTrailingPathSeparators(filePath: string): string {
  const root = path.parse(filePath).root;
  let end = filePath.length;
  while (
    end > root.length &&
    (filePath[end - 1] === path.sep || filePath[end - 1] === path.posix.sep || filePath[end - 1] === path.win32.sep)
  ) {
    end -= 1;
  }
  return end === filePath.length ? filePath : filePath.slice(0, end);
}

function isEncryptableStoragePath(filePath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const normalized = normalizeStorageRelativePath(rel);
  if (normalized === "profile.md") return true;
  if (isEncryptableStateSidecar(normalized)) return true;
  if (isEncryptableBufferSessionFile(normalized)) return true;
  if (isEncryptableSummarySidecar(normalized)) return true;
  const firstSegment = normalized.split("/", 1)[0];
  return ENCRYPTABLE_MARKDOWN_STORAGE_ROOTS.has(firstSegment) && normalized.endsWith(".md");
}

function isDecryptableStoragePath(filePath: string, rootDir: string): boolean {
  if (isEncryptableStoragePath(filePath, rootDir)) return true;
  const rel = path.relative(rootDir, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const normalized = normalizeStorageRelativePath(rel);
  const firstSegment = normalized.split("/", 1)[0];
  return DECRYPTABLE_SIDECAR_ROOTS.has(firstSegment);
}

function normalizeStorageRelativePath(rel: string): string {
  const normalized = rel.split(path.sep).join("/");
  const parts = normalized.split("/");
  if (parts[0] === "namespaces" && parts.length >= 3) {
    return parts.slice(2).join("/");
  }
  return normalized;
}

// Every recall MEMORY category directory (facts/ + the CATEGORY_DIR_MAP memory
// dirs) must be encryptable at rest — #1546 routes decision/preference/moment/...
// memories into their own dirs, so hardcoding only facts/corrections/procedures/
// reasoning-traces would silently write those categories in plaintext on
// encrypted stores. RECALL_FALLBACK_DIRS is the single source of truth for that
// set; the extra non-category markdown roots (artifacts/archive/entities/
// identity) are appended.
//
// questions/ is deliberately EXCLUDED (RECALL_FALLBACK_DIRS omits the non-memory
// queue dirs): the question queue is written/resolved through plain readFile/
// writeFile (StorageManager.writeQuestion/resolveQuestion), NOT the secure-file
// helpers. Encrypting questions/ here would make migration seal those files,
// after which resolveQuestion() would read ciphertext as UTF-8, fail to update
// the frontmatter, and overwrite/corrupt the file while returning success
// (codex #1563 review). Keeping questions/ plaintext preserves the queue's
// existing behavior; #1546 does not change question encryption.
const ENCRYPTABLE_MARKDOWN_STORAGE_ROOTS = new Set<string>([
  ...RECALL_FALLBACK_DIRS,
  "artifacts",
  "archive",
  "entities",
  "identity",
]);

const ENCRYPTABLE_STATE_SIDECARS = new Set([
  "state/behavior-signals.jsonl",
  "state/buffer-surprise-ledger.jsonl",
  "state/buffer.json",
  "state/compression-guideline-draft-state.json",
  "state/compression-guideline-state.json",
  "state/compression-guidelines.draft.md",
  "state/compression-guidelines.md",
  "state/entity-synthesis-queue.json",
  "state/fact-hashes.txt",
  "state/memory-actions.jsonl",
  "state/memory-lifecycle-ledger.jsonl",
  "state/meta.json",
  "state/reextract-jobs.jsonl",
  "state/topics.json",
]);

function isEncryptableStateSidecar(normalized: string): boolean {
  // state/dropped/ holds copies of extraction-buffer turns dropped after
  // repeated extraction failures — same content sensitivity as buffer.json.
  return ENCRYPTABLE_STATE_SIDECARS.has(normalized) || normalized.startsWith("state/dropped/");
}

/**
 * Per-session buffer state files (`state/buffer/<session>.json`) hold the same
 * buffered turns the legacy `state/buffer.json` held, so they are encryptable
 * state sidecars too — otherwise enabling the secure store would leave the
 * daemon's buffered turns in plaintext on disk.
 */
function isEncryptableBufferSessionFile(normalized: string): boolean {
  return normalized.startsWith("state/buffer/") && normalized.endsWith(".json");
}

function isEncryptableSummarySidecar(normalized: string): boolean {
  return normalized.startsWith("summaries/") && normalized.endsWith(".json");
}

const DECRYPTABLE_SIDECAR_ROOTS = new Set(["state", "indexes", "index", "provenance"]);
