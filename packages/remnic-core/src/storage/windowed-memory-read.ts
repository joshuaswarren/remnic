import { stat } from "node:fs/promises";
import path from "node:path";
import { throwIfAborted } from "../abort-error.js";
import { readMaybeEncryptedFile } from "../secure-store/secure-fs.js";
import { getCachedMemories } from "../memory-cache.js";
import { readRawMemoryDocument } from "./memory-frontmatter-metadata.js";
import type { MemoryFile } from "../types.js";
import type { MemoryReadStore } from "./memory-read-store.js";

export interface WindowedMemoryReadOptions {
  maxMemories?: number;
  batchSize?: number;
  updatedAfter?: Date;
  /** Require candidate paths so malformed files can be reported by governance. */
  includeMalformedPaths?: boolean;
  /**
   * Caller cancellation. The windowed scan stops at its next batch boundary
   * when this aborts, so a cancelled read leaves no work running behind it
   * (issue #3139).
   */
  abortSignal?: AbortSignal;
}

export interface WindowedMemoryReadResult {
  memories: MemoryFile[];
  filePaths: string[];
}

type WindowedMemoryReadStore = Pick<MemoryReadStore, "readMemoriesWindow">;

type HotMemoryCache = {
  enabled: boolean;
  baseDir: string;
  corpusVersion: number;
  cacheKeyId: string;
  ttlMs?: number;
};

/**
 * Serve the briefing-only updatedAfter shape from the warm corpus cache, then
 * delegate all other window reads to MemoryReadStore.
 */
export async function readWindowedMemories(
  store: WindowedMemoryReadStore,
  options: WindowedMemoryReadOptions,
  hotCache: HotMemoryCache,
  rememberMemorySnapshots: (memories: MemoryFile[]) => MemoryFile[]
): Promise<WindowedMemoryReadResult> {
  if (
    options.updatedAfter !== undefined &&
    (!(options.updatedAfter instanceof Date) || !Number.isFinite(options.updatedAfter.getTime()))
  ) {
    throw new TypeError("updatedAfter must be a valid Date");
  }
  if (
    hotCache.enabled &&
    options.updatedAfter !== undefined &&
    options.maxMemories === undefined &&
    options.batchSize === undefined &&
    options.includeMalformedPaths !== true
  ) {
    const cached = getCachedMemories(hotCache.baseDir, hotCache.corpusVersion, hotCache.cacheKeyId, hotCache.ttlMs);
    if (cached !== null) {
      const updatedAfterMs = options.updatedAfter.getTime();
      const selected = (
        await Promise.all(
          cached.map(async (memory) => {
            const timestampMs = await readWindowTimestamp(memory);
            return timestampMs === null || timestampMs >= updatedAfterMs ? memory : null;
          })
        )
      ).filter((memory): memory is MemoryFile => memory !== null);
      throwIfAborted(options.abortSignal, "windowed memory read aborted");
      const memories = orderWindowMemories(selected, hotCache.baseDir);
      return { memories: rememberMemorySnapshots(memories), filePaths: memories.map((memory) => memory.path) };
    }
  }
  const result = await store.readMemoriesWindow(options);
  return {
    ...result,
    memories: rememberMemorySnapshots(result.memories),
  };
}

async function readWindowTimestamp(memory: MemoryFile): Promise<number | null> {
  const rawDocument = readRawMemoryDocument(memory);
  const frontmatterBlock = rawDocument?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const rawTimestamp =
    frontmatterBlock?.match(/^[ \t]*updated:[ \t]*"?([^"\r\n]*)"?/m)?.[1] ||
    frontmatterBlock?.match(/^[ \t]*created:[ \t]*"?([^"\r\n]*)"?/m)?.[1] ||
    memory.frontmatter.updated ||
    memory.frontmatter.created;
  const timestampMs = typeof rawTimestamp === "string" ? Date.parse(rawTimestamp.trim()) : Number.NaN;
  if (Number.isFinite(timestampMs)) return timestampMs;
  try {
    return (await stat(memory.path)).mtimeMs;
  } catch {
    return null;
  }
}

function orderWindowMemories(memories: MemoryFile[], baseDir: string): MemoryFile[] {
  const correctionsRoot = path.join(baseDir, "corrections");
  const corrections = memories
    .filter((memory) => memory.path === correctionsRoot || memory.path.startsWith(`${correctionsRoot}${path.sep}`))
    .sort((left, right) => right.path.localeCompare(left.path));
  const facts = memories
    .filter((memory) => memory.path !== correctionsRoot && !memory.path.startsWith(`${correctionsRoot}${path.sep}`))
    .sort((left, right) => right.path.localeCompare(left.path));
  const ordered: MemoryFile[] = [];
  for (let index = 0; index < Math.max(corrections.length, facts.length); index += 1) {
    const correction = corrections[index];
    if (correction) ordered.push(correction);
    const fact = facts[index];
    if (fact) ordered.push(fact);
  }
  return ordered;
}

// ---------------------------------------------------------------------------
// Window PATH helpers (moved verbatim out of storage.ts — issue #1995 ceiling).
// ---------------------------------------------------------------------------

/**
 * Frontmatter block of `raw` — identical to the lazy
 * `/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/` capture, as a linear scan: the
 * shortest body ending at the first `\n---` terminator that is followed by a
 * newline or EOF, with a `\r` directly before the terminator left out of the
 * block. Written as a loop because the lazy any-quantifier shape is flagged
 * by the ReDoS gate (issue #2439) and this block is bounded by the file.
 */
function frontmatterBlockOf(raw: string): string | null {
  const open = /^---\r?\n/.exec(raw);
  if (!open) return null;
  const bodyStart = open[0].length;
  let idx = raw.indexOf("\n---", bodyStart);
  while (idx !== -1) {
    const after = idx + 4;
    const closed =
      after === raw.length || raw[after] === "\n" || (raw[after] === "\r" && raw[after + 1] === "\n");
    if (closed) {
      const bodyEnd = raw[idx - 1] === "\r" ? idx - 1 : idx;
      return raw.slice(bodyStart, bodyEnd);
    }
    idx = raw.indexOf("\n---", idx + 1);
  }
  return null;
}

/** Newest `updated` (fallback `created`) frontmatter stamp of one memory file; null when unparseable or unreadable. */
export async function readWindowUpdatedMs(
  filePath: string,
  secureStoreKey: Buffer | null,
  baseDir: string,
): Promise<number | null> {
  try {
    const raw = await readMaybeEncryptedFile(filePath, secureStoreKey, baseDir);
    const frontmatterBlock = frontmatterBlockOf(raw);
    if (!frontmatterBlock) return null;
    const rawUpdated =
      frontmatterBlock.match(/^[ \t]*updated:[ \t]*"?([^"\r\n]*)"?/m)?.[1] ||
      frontmatterBlock.match(/^[ \t]*created:[ \t]*"?([^"\r\n]*)"?/m)?.[1] ||
      null;
    const updatedMs = rawUpdated ? Date.parse(rawUpdated.trim()) : Number.NaN;
    return Number.isFinite(updatedMs) ? updatedMs : null;
  } catch {
    return null;
  }
}

/** Keep only paths whose frontmatter stamp (or mtime fallback) is at or after `updatedAfterMs`. */
export async function filterWindowPathsByUpdatedAfter(
  filePaths: string[],
  updatedAfterMs: number,
  secureStoreKey: Buffer | null,
  baseDir: string,
): Promise<string[]> {
  const results = await Promise.all(
    filePaths.map(async (filePath) => {
      const updatedMs = await readWindowUpdatedMs(filePath, secureStoreKey, baseDir);
      if (updatedMs !== null) {
        return updatedMs >= updatedAfterMs ? filePath : null;
      }
      try {
        const fileStat = await stat(filePath);
        return fileStat.mtimeMs >= updatedAfterMs ? filePath : null;
      } catch {
        return filePath;
      }
    })
  );
  return results.filter((filePath): filePath is string => filePath !== null);
}

const newestPathFirst = (left: string, right: string): number => right.localeCompare(left);

/**
 * The first `limit` paths in {@link newestPathFirst} order. Sorting every path of a 150k-file
 * store blocks the event loop for about half a second when the directory listing is unordered.
 */
function newestPaths(filePaths: string[], limit: number): string[] {
  let kept: string[] = [];
  let last: string | undefined;
  for (const filePath of filePaths) {
    if (last !== undefined && newestPathFirst(filePath, last) > 0) continue;
    kept.push(filePath);
    if (kept.length >= limit * 2) {
      kept = kept.sort(newestPathFirst).slice(0, limit);
      last = kept[limit - 1];
    }
  }
  return kept.sort(newestPathFirst).slice(0, limit);
}

/**
 * Newest paths first, with corrections and other memories taking turns, corrections first. With `limit`,
 * only the first `limit` entries are certain to be present; they match the full order.
 */
export function orderWindowPaths(
  filePaths: string[],
  correctionsDir: string,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const corrections: string[] = [];
  const facts: string[] = [];

  for (const filePath of filePaths) {
    if (filePath === correctionsDir || filePath.startsWith(`${correctionsDir}${path.sep}`)) {
      corrections.push(filePath);
    } else {
      facts.push(filePath);
    }
  }

  const correctionPaths = newestPaths(corrections, limit);
  const factPaths = newestPaths(facts, limit);

  if (correctionPaths.length === 0) return factPaths;
  if (factPaths.length === 0) return correctionPaths;

  const ordered: string[] = [];
  const maxLength = Math.max(correctionPaths.length, factPaths.length);
  for (let i = 0; i < maxLength; i += 1) {
    const correctionPath = correctionPaths[i];
    if (correctionPath) ordered.push(correctionPath);
    const factPath = factPaths[i];
    if (factPath) ordered.push(factPath);
  }
  return ordered;
}
