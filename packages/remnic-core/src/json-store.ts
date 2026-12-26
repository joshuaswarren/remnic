import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  utimes,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { isErrnoCode } from "./utils/errno.js";
import { mapInBatches } from "./map-in-batches.js";
import { isMacOsReplicationJunkBasename } from "./utils/macos-replication-junk.js";

async function listJsonFilesStrictInner(dir: string, allowMissingDirectory: boolean): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (allowMissingDirectory && isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (isMacOsReplicationJunkBasename(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listJsonFilesStrictInner(fullPath, false)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push(fullPath);
    }
  }
  return out.sort();
}

export async function listJsonFilesStrict(
  dir: string,
  options: { allowMissingDirectory?: boolean } = {}
): Promise<string[]> {
  return listJsonFilesStrictInner(dir, options.allowMissingDirectory === true);
}

export interface JsonFileStat {
  filePath: string;
  size: number;
  mtimeMs: number;
  /** Status-change time; catches content swaps that spoof mtime/size. */
  ctimeMs: number;
  dev: number;
  /** String so bigint ino survives JSON/compare without precision loss. */
  ino: string;
}

/**
 * Same recursive walk as `listJsonFilesStrict` but also stats each JSON file, so a
 * caller comparing file identity tuples sees in-place and atomic replacements that
 * preserve mtime/size. Stats are far cheaper than reading and parsing every file.
 */
async function listJsonFileStatsInner(
  dir: string,
  allowMissingDirectory: boolean,
  onStatFailure?: (filePath: string) => void,
): Promise<JsonFileStat[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (allowMissingDirectory && isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  const out: JsonFileStat[] = [];
  // Joined once: `path.join` per entry is most of the listing's CPU time in a 24k-file folder.
  const prefix = path.join(dir, path.sep);
  const filePaths: string[] = [];
  for (const entry of entries) {
    if (isMacOsReplicationJunkBasename(entry.name)) continue;
    const fullPath = prefix + entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listJsonFileStatsInner(fullPath, false, onStatFailure)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      filePaths.push(fullPath);
    }
  }
  // Batched: one await per file makes a 30k-file store take seconds, and starting every stat of a
  // 24k-file folder at once blocks the main thread for about 400 ms.
  const stats = await mapInBatches(filePaths, async (filePath) => {
    try {
      const fileStat = await lstat(filePath);
      return fileStat.isFile()
        ? {
            filePath,
            size: fileStat.size,
            mtimeMs: fileStat.mtimeMs,
            ctimeMs: fileStat.ctimeMs,
            dev: fileStat.dev,
            ino: String(fileStat.ino),
          }
        : null;
    } catch {
      // A file unlinked mid-walk simply does not take part in this snapshot;
      // a stat failure on a listed file is reported so callers can keep their
      // per-file diagnostics instead of silently dropping the record.
      onStatFailure?.(filePath);
      return null;
    }
  });
  for (const fileStat of stats) if (fileStat) out.push(fileStat);
  return out;
}

export async function listJsonFileStats(
  dir: string,
  options: {
    allowMissingDirectory?: boolean;
    /** Called once per listed file whose stat fails (e.g. access denied). */
    onStatFailure?: (filePath: string) => void;
  } = {}
): Promise<JsonFileStat[]> {
  const stats = await listJsonFileStatsInner(dir, options.allowMissingDirectory === true, options.onStatFailure);
  return stats.sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
}

export async function listJsonFiles(dir: string): Promise<string[]> {
  try {
    return await listJsonFilesStrict(dir);
  } catch {
    return [];
  }
}

export async function listNamedFiles(dir: string, fileName: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const entry of entries) {
      if (isMacOsReplicationJunkBasename(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await listNamedFiles(fullPath, fileName)));
      } else if (entry.isFile() && entry.name === fileName) {
        out.push(fullPath);
      }
    }
    return out.sort();
  } catch {
    return [];
  }
}

const jsonStoreMutationTails = new Map<string, Promise<void>>();

const JSON_STORE_LOCK_RETRY_MS = 25;
const JSON_STORE_LOCK_STALE_MS = 60_000;
const JSON_STORE_LOCK_TIMEOUT_MS = 10_000;

type JsonStoreMutationLockTestHooks = {
  beforeLockOwnerWrite?: (lockPath: string, ownerToken: string) => Promise<void> | void;
  beforeLockOwnershipConfirm?: (lockPath: string, ownerToken: string) => Promise<void> | void;
  afterReclaimGuardWrite?: (reclaimPath: string, ownerToken: string) => Promise<void> | void;
  retryMs?: number;
  staleLockMs?: number;
  timeoutMs?: number;
};

let jsonStoreMutationLockTestHooks: JsonStoreMutationLockTestHooks | null = null;

export function setJsonStoreMutationLockTestHooks(hooks: JsonStoreMutationLockTestHooks | null): void {
  jsonStoreMutationLockTestHooks = hooks;
}

function jsonStoreLockRetryMs(): number {
  return jsonStoreMutationLockTestHooks?.retryMs ?? JSON_STORE_LOCK_RETRY_MS;
}

function jsonStoreLockStaleMs(): number {
  return jsonStoreMutationLockTestHooks?.staleLockMs ?? JSON_STORE_LOCK_STALE_MS;
}

function jsonStoreLockTimeoutMs(): number {
  return jsonStoreMutationLockTestHooks?.timeoutMs ?? JSON_STORE_LOCK_TIMEOUT_MS;
}

async function closeAndRemoveJsonStoreReclaimGuard(reclaimPath: string, reclaimHandle: FileHandle): Promise<void> {
  await reclaimHandle.close().catch(() => undefined);
  await unlink(reclaimPath).catch((error) => {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  });
}

async function removeStaleJsonStoreReclaimGuard(reclaimPath: string): Promise<void> {
  let initial: JsonStoreLockState;
  try {
    initial = await readJsonStoreLockState(reclaimPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  if (Date.now() - initial.mtimeMs <= jsonStoreLockStaleMs()) return;

  let ownerPid: number | undefined;
  try {
    const metadata = JSON.parse(initial.content) as { pid?: unknown };
    ownerPid = typeof metadata.pid === "number" && Number.isInteger(metadata.pid) ? metadata.pid : undefined;
  } catch {
    ownerPid = undefined;
  }
  if (ownerPid !== undefined && processIsRunning(ownerPid)) return;

  let confirmed: JsonStoreLockState;
  try {
    confirmed = await readJsonStoreLockState(reclaimPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  if (!sameJsonStoreLockState(initial, confirmed)) return;
  await unlink(reclaimPath).catch((error) => {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  });
}

async function acquireJsonStoreReclaimGuard(reclaimPath: string): Promise<FileHandle | undefined> {
  try {
    return await open(reclaimPath, "wx", 0o600);
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) throw error;
    await removeStaleJsonStoreReclaimGuard(reclaimPath);
    try {
      return await open(reclaimPath, "wx", 0o600);
    } catch (retryError) {
      if (isErrnoCode(retryError, "EEXIST")) return undefined;
      throw retryError;
    }
  }
}

function waitForJsonStoreLock(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, jsonStoreLockRetryMs());
  return promise;
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrnoCode(error, "ESRCH");
  }
}

type JsonStoreLockState = {
  mtimeMs: number;
  size: number;
  ino: number | undefined;
  content: string;
};

async function readJsonStoreLockState(lockPath: string): Promise<JsonStoreLockState> {
  const lockStat = await lstat(lockPath);
  if (!lockStat.isFile()) {
    throw new Error(`JSON store mutation lock is not a regular file: ${lockPath}`);
  }
  return {
    mtimeMs: lockStat.mtimeMs,
    size: lockStat.size,
    ino: typeof lockStat.ino === "number" ? lockStat.ino : undefined,
    content: await readFile(lockPath, "utf8"),
  };
}

function sameJsonStoreLockState(left: JsonStoreLockState, right: JsonStoreLockState): boolean {
  return (
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size &&
    left.ino === right.ino &&
    left.content === right.content
  );
}

async function removeJsonStoreMutationLockIfOwned(lockPath: string, token: string): Promise<void> {
  try {
    const state = await readJsonStoreLockState(lockPath);
    const metadata = JSON.parse(state.content) as { token?: unknown };
    if (metadata.token === token) await unlink(lockPath);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
  }
}

async function removeStaleJsonStoreLock(lockPath: string): Promise<void> {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimHandle = await acquireJsonStoreReclaimGuard(reclaimPath);
  if (!reclaimHandle) return;
  try {
    await reclaimHandle.writeFile(JSON.stringify({ pid: process.pid }), "utf8");
    await jsonStoreMutationLockTestHooks?.afterReclaimGuardWrite?.(reclaimPath, String(process.pid));

    let initial: JsonStoreLockState;
    try {
      initial = await readJsonStoreLockState(lockPath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return;
      throw error;
    }
    if (Date.now() - initial.mtimeMs <= jsonStoreLockStaleMs()) return;
    let ownerPid: number | undefined;
    try {
      const metadata = JSON.parse(initial.content) as { pid?: unknown };
      ownerPid = typeof metadata.pid === "number" && Number.isInteger(metadata.pid) ? metadata.pid : undefined;
    } catch {
      ownerPid = undefined;
    }
    if (ownerPid !== undefined && processIsRunning(ownerPid)) return;

    let confirmed: JsonStoreLockState;
    try {
      confirmed = await readJsonStoreLockState(lockPath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return;
      throw error;
    }
    if (!sameJsonStoreLockState(initial, confirmed)) return;
    await unlink(lockPath).catch((error) => {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    });
  } finally {
    await closeAndRemoveJsonStoreReclaimGuard(reclaimPath, reclaimHandle);
  }
}

async function confirmJsonStoreMutationLockOwnership(
  lockPath: string,
  token: string,
  deadline: number
): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`;
  while (true) {
    const reclaimHandle = await acquireJsonStoreReclaimGuard(reclaimPath);
    if (!reclaimHandle) {
      if (Date.now() >= deadline) return false;
      await waitForJsonStoreLock();
      continue;
    }
    try {
      try {
        const state = await readJsonStoreLockState(lockPath);
        const metadata = JSON.parse(state.content) as { token?: unknown };
        return metadata.token === token;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT") || error instanceof SyntaxError) return false;
        throw error;
      }
    } finally {
      await closeAndRemoveJsonStoreReclaimGuard(reclaimPath, reclaimHandle);
    }
  }
}

async function acquireJsonStoreMutationFileLock(key: string): Promise<() => Promise<void>> {
  const lockPath = `${path.resolve(key)}.mutation.lock`;
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + jsonStoreLockTimeoutMs();
  while (true) {
    let handle: FileHandle;
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (!isErrnoCode(error, "EEXIST")) throw error;
      await removeStaleJsonStoreLock(lockPath).catch((staleError) => {
        if (!isErrnoCode(staleError, "ENOENT")) throw staleError;
      });
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring JSON store mutation lock: ${lockPath}`);
      }
      await waitForJsonStoreLock();
      continue;
    }
    try {
      await jsonStoreMutationLockTestHooks?.beforeLockOwnerWrite?.(lockPath, token);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }), "utf8");
    } finally {
      await handle.close().catch(() => undefined);
    }
    await jsonStoreMutationLockTestHooks?.beforeLockOwnershipConfirm?.(lockPath, token);

    if (!(await confirmJsonStoreMutationLockOwnership(lockPath, token, deadline))) {
      await removeJsonStoreMutationLockIfOwned(lockPath, token);
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring JSON store mutation lock: ${lockPath}`);
      }
      await waitForJsonStoreLock();
      continue;
    }

    const heartbeat = setInterval(
      () => {
        void readFile(lockPath, "utf8")
          .then((content) => {
            const metadata = JSON.parse(content) as { token?: unknown };
            if (metadata.token !== token) return;
            const now = new Date();
            return utimes(lockPath, now, now);
          })
          .catch(() => undefined);
      },
      Math.max(1, Math.floor(jsonStoreLockStaleMs() / 3))
    );
    heartbeat.unref();
    return async () => {
      clearInterval(heartbeat);
      try {
        const metadata = JSON.parse(await readFile(lockPath, "utf8")) as { token?: unknown };
        if (metadata.token === token) await unlink(lockPath);
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
    };
  }
}

export async function withJsonStoreMutationLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const normalizedKey = path.resolve(key);
  const previous = jsonStoreMutationTails.get(normalizedKey) ?? Promise.resolve();
  const { promise: current, resolve: release } = Promise.withResolvers<void>();
  const tail = previous.catch(() => undefined).then(() => current);
  jsonStoreMutationTails.set(normalizedKey, tail);
  await previous.catch(() => undefined);
  let releaseFileLock: (() => Promise<void>) | undefined;
  try {
    releaseFileLock = await acquireJsonStoreMutationFileLock(normalizedKey);
    return await operation();
  } finally {
    try {
      await releaseFileLock?.();
    } finally {
      release();
      if (jsonStoreMutationTails.get(normalizedKey) === tail) {
        jsonStoreMutationTails.delete(normalizedKey);
      }
    }
  }
}

type JsonStoreReadTestHooks = {
  /** Return false once to simulate a transient read failure without changing file metadata. */
  shouldReadJsonFile?: (filePath: string) => boolean;
};

let jsonStoreReadTestHooks: JsonStoreReadTestHooks | null = null;

export function setJsonStoreReadTestHooks(hooks: JsonStoreReadTestHooks | null): void {
  jsonStoreReadTestHooks = hooks;
}

export async function readJsonFile(filePath: string): Promise<unknown> {
  if (jsonStoreReadTestHooks?.shouldReadJsonFile?.(filePath) === false) {
    throw new Error("injected transient read failure");
  }
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

export async function writeJsonFileAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(value, null, 2), "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}
