import { mkdir, open, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { sleep } from "./utils/sleep.js";

type AccessIdempotencyEntry = {
  recordedAt: string;
  requestHash: string;
  response: unknown;
};

type AccessIdempotencyTestHooks = {
  beforeFlushWrite?: () => Promise<void> | void;
  lockTimeoutMs?: number;
  staleLockMs?: number;
  lockHeartbeatMs?: number;
  beforeLockOwnerWrite?: (lockPath: string, ownerToken: string) => Promise<void> | void;
  beforeStaleLockUnlink?: () => Promise<void> | void;
  /** Test seam: called immediately before reload() actually reads the state file. */
  onReloadRead?: () => void;
};

let testHooks: AccessIdempotencyTestHooks | null = null;

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      return candidate;
    }
    return Object.keys(candidate)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = (candidate as Record<string, unknown>)[key];
        return acc;
      }, {});
  });
}

export function hashAccessIdempotencyPayload(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

export function setAccessIdempotencyTestHooks(hooks: AccessIdempotencyTestHooks | null): void {
  testHooks = hooks;
}

type AccessIdempotencyFileSnapshot = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  dev: number;
  ino: string;
};

function sameAccessIdempotencySnapshot(
  left: AccessIdempotencyFileSnapshot,
  right: AccessIdempotencyFileSnapshot,
): boolean {
  return (
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size &&
    left.ctimeMs === right.ctimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

export class AccessIdempotencyStore {
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly keyLockDir: string;
  private loadedSnapshot: AccessIdempotencyFileSnapshot | null = null;
  private state: Record<string, AccessIdempotencyEntry> = {};
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(memoryDir: string) {
    this.statePath = path.join(memoryDir, "state", "access-idempotency.json");
    this.lockPath = `${this.statePath}.lock`;
    this.keyLockDir = path.join(memoryDir, "state", "access-idempotency-locks");
  }

  async get(key: string, requestHash: string): Promise<{ response?: unknown; conflict: boolean }> {
    await this.writeQueue.catch(() => {});
    await this.reload({ forceRefresh: true });
    const entry = this.state[key];
    if (!entry) return { conflict: false };
    if (entry.requestHash !== requestHash) {
      return { conflict: true };
    }
    return {
      conflict: false,
      response: JSON.parse(JSON.stringify(entry.response)),
    };
  }

  async put(key: string, requestHash: string, response: unknown): Promise<void> {
    await this.withWriteQueue(async () => {
      await this.reload({ forceRefresh: true });
      // Invalidate the snapshot before mutating state: if flush() fails, the
      // file on disk is unchanged but this.state already holds the new key and
      // any capacity pruning. A still-warm loadedSnapshot would make the next
      // forced reload skip the disk read and serve (or drop) entries that were
      // never persisted.
      this.loadedSnapshot = null;
      this.state[key] = {
        recordedAt: new Date().toISOString(),
        requestHash,
        response: JSON.parse(JSON.stringify(response)),
      };
      await this.prune();
      await this.flush();
    });
  }

  async withKeyLock<T>(key: string, callback: () => Promise<T>): Promise<T> {
    const keyHash = createHash("sha256").update(key).digest("hex");
    const keyLockPath = path.join(this.keyLockDir, `${keyHash}.lock`);
    return this.withExclusiveFileLock(keyLockPath, callback);
  }

  private async reload(options: { forceRefresh?: boolean } = {}): Promise<void> {
    const fileStat = await this.readStat();
    if (fileStat === null) {
      this.state = {};
      this.loadedSnapshot = null;
      return;
    }
    // An unchanged on-disk inode (mtime, size, ctime, dev/ino) keeps the in-memory
    // snapshot: every keyed observe used to re-read and JSON.parse the whole state
    // file here, which is what pegged the event loop on the live host (P0 2026-12-20,
    // 382 KB / 512 entries, ~16 ms of synchronous parse per request). A write by
    // this process updates loadedSnapshot in flush(); a peer's atomic rename at
    // equal mtime/size still changes inode/ctime and must re-read.
    if (
      options.forceRefresh === true &&
      this.loadedSnapshot !== null &&
      sameAccessIdempotencySnapshot(fileStat, this.loadedSnapshot)
    ) {
      return;
    }
    try {
      testHooks?.onReloadRead?.();
      const raw = await readFile(this.statePath, "utf-8");
      const parsed = JSON.parse(raw) as Record<string, AccessIdempotencyEntry>;
      if (parsed && typeof parsed === "object") {
        this.state = parsed;
        this.loadedSnapshot = fileStat;
        return;
      }
    } catch {
      // Missing or malformed state should fail open to an empty store.
    }
    this.state = {};
    this.loadedSnapshot = null;
  }

  private async prune(): Promise<void> {
    const entries = Object.entries(this.state);
    if (entries.length <= 512) return;
    entries
      .sort((left, right) => right[1].recordedAt.localeCompare(left[1].recordedAt))
      .slice(512)
      .forEach(([key]) => {
        delete this.state[key];
      });
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    await this.withExclusiveFileLock(this.lockPath, async () => {
      try {
        const raw = await readFile(this.statePath, "utf-8");
        const parsed = JSON.parse(raw) as Record<string, AccessIdempotencyEntry>;
        if (parsed && typeof parsed === "object") {
          this.state = {
            ...parsed,
            ...this.state,
          };
          await this.prune();
        }
      } catch {
        // Fail open when there is no pre-existing shared state to merge.
      }

      await testHooks?.beforeFlushWrite?.();

      const tempPath = `${this.statePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        await writeFile(tempPath, JSON.stringify(this.state, null, 2), "utf-8");
        await rename(tempPath, this.statePath);
      } finally {
        await unlink(tempPath).catch(() => undefined);
      }
      const written = await this.readStat();
      this.loadedSnapshot = written;
    });
  }

  private async readStat(): Promise<AccessIdempotencyFileSnapshot | null> {
    try {
      const fileStat = await stat(this.statePath);
      return {
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
        ctimeMs: fileStat.ctimeMs,
        dev: fileStat.dev,
        ino: String(fileStat.ino),
      };
    } catch {
      return null;
    }
  }

  private async withExclusiveFileLock<T>(lockPath: string, callback: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(lockPath), { recursive: true });
    const timeoutMs = testHooks?.lockTimeoutMs ?? 5_000;
    const staleLockMs = testHooks?.staleLockMs ?? 30_000;
    const lockHeartbeatMs = testHooks?.lockHeartbeatMs ?? Math.max(1_000, Math.floor(staleLockMs / 3));
    const startedAt = Date.now();

    while (true) {
      const ownerToken = `${process.pid}:${randomUUID()}`;
      try {
        const handle = await open(lockPath, "wx");
        try {
          await testHooks?.beforeLockOwnerWrite?.(lockPath, ownerToken);
          await handle.writeFile(ownerToken, "utf-8");
        } catch (error) {
          await handle.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
          throw error;
        }
        let heartbeat: NodeJS.Timeout | null = null;
        if (lockHeartbeatMs > 0) {
          heartbeat = setInterval(() => {
            void utimes(lockPath, new Date(), new Date()).catch(() => undefined);
          }, lockHeartbeatMs);
          heartbeat.unref?.();
        }
        try {
          return await callback();
        } finally {
          if (heartbeat) {
            clearInterval(heartbeat);
          }
          await handle.close().catch(() => undefined);
          await unlinkLockIfOwner(lockPath, ownerToken, staleLockMs);
        }
      } catch (error) {
        if (!isAlreadyExistsError(error)) throw error;
        try {
          const lockStat = await stat(lockPath);
          const lockOwner = await readLockOwner(lockPath);
          if (Date.now() - lockStat.mtimeMs > staleLockMs) {
            await testHooks?.beforeStaleLockUnlink?.();
            const removed = await unlinkStaleLockIfUnchanged({
              lockPath,
              observedOwner: lockOwner,
              observedMtimeMs: lockStat.mtimeMs,
              staleLockMs,
            });
            if (!removed) {
              await sleep(10);
            }
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() - startedAt > timeoutMs) {
          throw new Error("timed out acquiring access idempotency lock");
        }
        await sleep(10);
      }
    }
  }

  private async withWriteQueue<T>(callback: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await callback();
    } finally {
      release();
    }
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

async function readLockOwner(lockPath: string): Promise<string | null> {
  try {
    return await readFile(lockPath, "utf-8");
  } catch {
    return null;
  }
}

async function unlinkLockIfOwner(lockPath: string, ownerToken: string, staleLockMs: number): Promise<void> {
  const reclaimHandle = await openStaleReclaimLock(`${lockPath}.reclaim`, staleLockMs);
  if (!reclaimHandle) return;
  try {
    await reclaimHandle.writeFile(`${process.pid}:${Date.now()}`, "utf-8");
    await unlinkLockIfOwnerWhileReclaimHeld(lockPath, ownerToken);
  } finally {
    await reclaimHandle.close().catch(() => undefined);
    await unlink(`${lockPath}.reclaim`).catch(() => undefined);
  }
}

async function unlinkLockIfOwnerWhileReclaimHeld(lockPath: string, ownerToken: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(lockPath, "r");
  } catch {
    return;
  }
  try {
    const openedStat = await handle.stat();
    const currentOwner = await handle.readFile("utf-8");
    if (currentOwner !== ownerToken) return;
    let currentStat: Awaited<ReturnType<typeof stat>>;
    try {
      currentStat = await stat(lockPath);
    } catch {
      return;
    }
    if (!isSameFileIdentity(openedStat, currentStat)) return;
  } finally {
    await handle.close().catch(() => undefined);
  }
  await unlink(lockPath).catch(() => undefined);
}

function isSameFileIdentity(left: Awaited<ReturnType<typeof stat>>, right: Awaited<ReturnType<typeof stat>>): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function unlinkStaleLockIfUnchanged(options: {
  lockPath: string;
  observedOwner: string | null;
  observedMtimeMs: number;
  staleLockMs: number;
}): Promise<boolean> {
  const reclaimPath = `${options.lockPath}.reclaim`;
  const reclaimHandle = await openStaleReclaimLock(reclaimPath, options.staleLockMs);
  if (!reclaimHandle) return false;
  try {
    await reclaimHandle.writeFile(`${process.pid}:${Date.now()}`, "utf-8");
    return await unlinkStaleLockIfStillOwned(options);
  } finally {
    await reclaimHandle.close().catch(() => undefined);
    await unlink(reclaimPath).catch(() => undefined);
  }
}

async function openStaleReclaimLock(
  reclaimPath: string,
  staleLockMs: number,
): Promise<Awaited<ReturnType<typeof open>> | null> {
  try {
    return await open(reclaimPath, "wx");
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error;
  }

  try {
    const reclaimStat = await stat(reclaimPath);
    if (Date.now() - reclaimStat.mtimeMs <= staleLockMs) return null;
    await unlink(reclaimPath);
  } catch {
    return null;
  }

  try {
    return await open(reclaimPath, "wx");
  } catch (error) {
    if (isAlreadyExistsError(error)) return null;
    throw error;
  }
}

async function unlinkStaleLockIfStillOwned(options: {
  lockPath: string;
  observedOwner: string | null;
  observedMtimeMs: number;
  staleLockMs: number;
}): Promise<boolean> {
  let currentStat: Awaited<ReturnType<typeof stat>>;
  try {
    currentStat = await stat(options.lockPath);
  } catch {
    return true;
  }
  if (currentStat.mtimeMs !== options.observedMtimeMs) return false;
  if (Date.now() - currentStat.mtimeMs <= options.staleLockMs) return false;
  const currentOwner = await readLockOwner(options.lockPath);
  if (currentOwner !== options.observedOwner) return false;
  await unlink(options.lockPath);
  return true;
}
