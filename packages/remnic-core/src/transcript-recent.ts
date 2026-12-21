/**
 * Tail reads of daily transcript files for the unscoped `readRecent` (COS-666c). Split out of
 * transcript.ts to keep that file under its size cap.
 */

import { open, stat } from "node:fs/promises";
import path from "node:path";
import { log } from "./logger.js";
import { dailyFileDate, isDailyFileDatedBefore } from "./storage-paths.js";
import type { TranscriptEntry } from "./types.js";

const RECENT_TAIL_CHUNK_BYTES = 1 << 18;
export const RECENT_SKEW_MS = 3_600_000;

const ISO_STAMP = /^\d{4}-\d\d-\d\dT/;

/** True when the first complete line in `chunk` (which starts mid-line) is stamped before `cutoffMs`. */
function firstLineBefore(chunk: Buffer, cutoffMs: number): boolean {
  const from = chunk.indexOf(0x0a) + 1;
  const to = chunk.indexOf(0x0a, from);
  if (from === 0 || to < 0) return false;
  try {
    // SAFETY: only `.timestamp` is read, and it is used only if it is an ISO string (the test coerces null, numbers
    // and other shapes to text that fails); new Date(null) is the epoch and would stop the scan early.
    const stamp = (JSON.parse(chunk.toString("utf-8", from, to)) as TranscriptEntry).timestamp;
    return ISO_STAMP.test(stamp) && new Date(stamp).getTime() < cutoffMs;
  } catch {
    return false;
  }
}

function countNewlines(chunk: Buffer): number {
  let n = 0;
  for (let i = chunk.indexOf(0x0a); i >= 0; i = chunk.indexOf(0x0a, i + 1)) n++;
  return n;
}

const FS_CONCURRENCY = 48;

/** `items.map(fn)` with at most FS_CONCURRENCY in flight (the libuv pool is shared); results keep input order. */
export async function mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(FS_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/**
 * Lines of a daily transcript file that can be stamped at or after `cutoffMs`.
 * Files are appended in write order, so the recent window is the file's tail:
 * read 256 KiB chunks from the end and stop once the first complete line in hand is
 * older than the cutoff, or (with `maxLines`) once `maxLines` complete lines are in hand,
 * returning at most the last `maxLines`. A file not modified since the cutoff holds nothing in the window.
 * shortcut: assumes a file's timestamps never run backwards by more than the
 * RECENT_SKEW_MS the caller subtracts, and that its last `maxLines` lines hold its newest
 * `maxLines` entries (the newest-N path has no skew margin: a writer stamping entries late can change which N are returned); widen the margin if writers can lag further.
 */
export async function readLinesSince(filePath: string, cutoffMs: number, maxLines = Infinity): Promise<string[]> {
  const { size, mtimeMs } = await stat(filePath);
  if (mtimeMs < cutoffMs) return [];
  const fh = await open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0) {
      const buf = Buffer.allocUnsafe(Math.min(RECENT_TAIL_CHUNK_BYTES, pos));
      pos -= buf.length;
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead !== buf.length) throw new Error(`short read on ${filePath}`); // a gap would silently drop lines
      chunks.unshift(buf);
      newlines += countNewlines(chunks[0]);
      // One newline ends the partial first line; each further one ends a complete line.
      if (pos > 0 && (newlines > maxLines || firstLineBefore(chunks[0], cutoffMs))) break;
    }
    let text = Buffer.concat(chunks).toString("utf-8");
    if (pos > 0) text = text.slice(text.indexOf("\n") + 1); // drop the partial first line
    // Blank lines stay (only the final terminator goes): they count toward `maxLines` like the chunk stop counts them, and a blank fails to parse like any bad line.
    return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").slice(-maxLines);
  } finally {
    await fh.close();
  }
}

/** The newest `limit` entries in `[start, end)` from the given daily files (paths relative to `transcriptsDir`). */
export async function readNewestFromFiles(
  transcriptsDir: string,
  files: string[],
  start: Date,
  end: Date,
  limit: number,
): Promise<TranscriptEntry[]> {
  const startMs = start.getTime();
  const stamped = await mapLimited(files, async (f) => {
    const filePath = path.join(transcriptsDir, f);
    return { filePath, mtimeMs: await stat(filePath).then((s) => s.mtimeMs, () => -Infinity) };
  });
  stamped.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let newest: TranscriptEntry[] = []; // ascending by timestamp, at most `limit`
  for (const { filePath, mtimeMs } of stamped) {
    // The Nth-newest timestamp so far; a file modified more than the skew before it holds nothing newer.
    const floorMs = newest.length >= limit ? new Date(newest[0].timestamp).getTime() : startMs;
    if (mtimeMs + RECENT_SKEW_MS < floorMs) break;
    let found: TranscriptEntry[] = [];
    // A bad line (torn append, no timestamp, future-dated) takes a slot without yielding an entry:
    // widen the tail until `limit` entries are found or the file's window is exhausted.
    for (let cap = limit; ; cap *= 2) {
      const lines = await readLinesSince(filePath, floorMs - RECENT_SKEW_MS, cap).catch(() => []);
      found = [];
      for (const line of lines) {
        try {
          // SAFETY: the same cast the full-window read made here; `timestamp` is validated on the next line.
          const entry = JSON.parse(line) as TranscriptEntry;
          const entryTime = new Date(entry.timestamp);
          if (entryTime >= start && entryTime < end) found.push(entry);
        } catch {
          log.debug(`skipped malformed transcript line in ${filePath}`);
        }
      }
      if (found.length >= limit || lines.length < cap) break;
    }
    newest = [...newest, ...found].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()).slice(-limit);
  }
  return newest;
}

/** Newest `limit` entries in `[start, end)` across every channel; daily files not dated since `start - 1d` are skipped. */
export async function readNewestTranscriptEntries(
  transcriptsDir: string,
  allFiles: string[],
  start: Date,
  end: Date,
  limit: number,
): Promise<TranscriptEntry[]> {
  const minDate = new Date(start.getTime() - 86_400_000).toISOString().slice(0, 10);
  try {
    const files = allFiles.filter((f) => !isDailyFileDatedBefore(f, minDate));
    return await readNewestFromFiles(transcriptsDir, files, start, end, limit);
  } catch (err) {
    log.error("failed to read newest transcript entries:", err);
    return [];
  }
}

/**
 * Cold-window fallback for `readRecent` (issue: ring miss in the first 24h
 * after restart, or for unseen/unkeyed sessions). The ring only proves
 * coverage from its hydration start; before that, a full `readRange` walk
 * over every transcript file (tens of thousands) is the 4-24s path this
 * replaces. This bounded fallback visits ONLY daily partitions whose date
 * overlaps `[start - 1d, end + 1d]` (the same one-day skew margin the rest of
 * the transcript read uses), reads each file's tail with `readLinesSince`
 * (never the whole file), and stops once `maxFiles` files have been
 * visited. Files are visited newest-modified first so the budget is spent
 * on the most recent data; non-dated (legacy) files are visited last and
 * only if budget remains. Returns the window's entries sorted by
 * timestamp, exactly like `readRange`, but the cost is bounded by the
 * budget rather than by the store size. `maxFiles` must be a positive
 * integer; the caller picks a budget that keeps the call sub-200ms.
 */
export async function readBoundedRecentEntries(
  transcriptsDir: string,
  allFiles: string[],
  start: Date,
  end: Date,
  maxFiles: number,
  // Test seam: lets tests count stat calls without patching node builtins.
  statFile: typeof stat = stat,
): Promise<TranscriptEntry[]> {
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new RangeError("readBoundedRecentEntries: maxFiles must be a positive integer");
  }
  const minDate = new Date(start.getTime() - 86_400_000).toISOString().slice(0, 10);
  const maxDate = new Date(end.getTime() + 86_400_000).toISOString().slice(0, 10);
  const startMs = start.getTime();
  const dated: string[] = [];
  const undated: string[] = [];
  for (const f of allFiles) {
    const date = dailyFileDate(f);
    if (date === undefined) {
      undated.push(f);
    } else if (date >= minDate && date <= maxDate) {
      dated.push(f);
    }
    // Dated files outside the window cannot hold a window entry (a file is
    // named for the date it was written on), so they are never visited.
  }
  const stamp = async (f: string) => {
    const filePath = path.join(transcriptsDir, f);
    return { filePath, mtimeMs: await statFile(filePath).then((s) => s.mtimeMs, () => -Infinity) };
  };
  const stampedDated = await mapLimited(dated, stamp);
  // Dated files first, newest-modified first: they are date-partitioned,
  // so the budget goes to the most recent files first. Undated files are
  // appended only after all dated files, and only if budget remains.
  stampedDated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // When the dated files already fill the budget the slice below drops
  // every undated file, so stat'ing them at all would be wasted I/O.
  const stampedUndated =
    stampedDated.length >= maxFiles ? [] : await mapLimited(undated, stamp);
  stampedUndated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const visited = [...stampedDated, ...stampedUndated].slice(0, maxFiles);
  // The budget picks which files are read, not their order: restore the
  // caller's allFiles order so the timestamp sort below breaks ties exactly
  // like readRange (which visits allFiles in its original order).
  const orderOf = new Map(allFiles.map((f, i) => [path.join(transcriptsDir, f), i] as const));
  const results = await mapLimited(
    [...visited].sort((a, b) => (orderOf.get(a.filePath) ?? 0) - (orderOf.get(b.filePath) ?? 0)),
    async ({ filePath }) => {
      const lines = await readLinesSince(filePath, startMs - RECENT_SKEW_MS).catch(() => []);
      const found: TranscriptEntry[] = [];
      for (const line of lines) {
        try {
          // SAFETY: same cast the full-window read made here; `timestamp` is validated next.
          const entry = JSON.parse(line) as TranscriptEntry;
          const entryTime = new Date(entry.timestamp);
          if (entryTime >= start && entryTime < end) found.push(entry);
        } catch {
          log.debug(`skipped malformed transcript line in ${filePath}`);
        }
      }
      return found;
    },
  );
  return results.flat().sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}
