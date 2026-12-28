/**
 * Drain-claim inbox (hand-in log) parsing, shared by the claim store and the
 * rollback fold. One `\n`-PREFIXED JSON record per line, appended by a live
 * buffer owner (see `buffer-drain-claims.ts` for the file layout). Records are
 * read as a line STREAM: inboxes reached hundreds of MB in production, past
 * V8's max string length, where a whole-string read can never succeed.
 */

import { z } from "zod";

import type { BufferFileIo } from "./buffer-session-files.js";
import type { BufferEntryState, BufferTurn } from "../types.js";

/** Hand-in log beside a claim body; `.jsonl`, so claim-directory scans (`.json`) never mistake it for a claim. */
export const INBOX_SUFFIX = ".inbox.jsonl";
/** Above this, a listing does not parse an inbox while the body still has pending turns (COS-666i). */
export const INBOX_LISTING_PARSE_LIMIT = 1_048_576;
/** Node cannot build a string longer than this; an inbox this big can never be read whole. */
// shortcut: counts bytes, so a multi-byte-heavy inbox just over this is skipped though readable; fold it by hand then.
export const INBOX_UNREADABLE_BYTES = 0x1fffffe8;

/** One hand-in appended to the claim's inbox by a live buffer owner. */
export interface InboxRecord {
  id: string;
  entry: BufferEntryState;
}

const inboxRecordSchema = z.object({
  id: z.string().min(1),
  turns: z.array(z.unknown()),
  retainedTurns: z.array(z.unknown()).optional(),
  lastExtractionAt: z.string().nullable().optional(),
  extractionCount: z.number().optional(),
});

/** One inbox line → record, or null when it does not parse (a torn tail from a kill mid-append). */
export function parseInboxRecord(line: string): InboxRecord | null {
  let record: z.infer<typeof inboxRecordSchema>;
  try {
    record = inboxRecordSchema.parse(JSON.parse(line));
  } catch {
    return null;
  }
  // SAFETY: the inbox is written only by mergeIntoClaim from a BufferEntryState, same boundary as claim bodies.
  const turns = record.turns as BufferTurn[];
  const entry: BufferEntryState = {
    turns,
    lastExtractionAt: record.lastExtractionAt ?? null,
    extractionCount: Number.isFinite(record.extractionCount) ? Number(record.extractionCount) : 0,
  };
  if (record.retainedTurns) {
    // SAFETY: same boundary as the turns above.
    entry.retainedTurns = record.retainedTurns as BufferTurn[];
  }
  return { id: record.id, entry };
}

/**
 * Incremental line splitter for streamed inbox text: `push` returns every
 * complete line the chunk completed; `flush` returns the trailing partial
 * line (a record with no closing newline is COMPLETE — records are
 * newline-prefixed — and a torn tail fails record parsing later).
 */
export class InboxLineSplitter {
  private tail = "";

  push(chunk: string): string[] {
    const parts = (this.tail + chunk).split("\n");
    this.tail = parts.pop() ?? "";
    return parts;
  }

  flush(): string | null {
    const tail = this.tail;
    this.tail = "";
    return tail.length > 0 ? tail : null;
  }
}

/**
 * Every inbox record, oldest first, read through `io.readChunks` when the io
 * provides it (never one string, however big the file) and through a plain
 * `io.read` otherwise (custom io doubles; such an inbox must fit in a string
 * anyway). Only "no inbox" reads as empty: any other failure (a locked or
 * undecryptable store) propagates, because a compaction that mistook an
 * unreadable inbox for an empty one would delete the handed-in turns.
 */
export async function readInboxRecords(io: BufferFileIo, inboxPath: string): Promise<InboxRecord[]> {
  const records: InboxRecord[] = [];
  const accept = (line: string | null) => {
    if (line === null || line.length === 0) return;
    const record = parseInboxRecord(line);
    if (record) records.push(record);
  };
  if (io.readChunks) {
    const splitter = new InboxLineSplitter();
    await io.readChunks(inboxPath, (chunk) => {
      for (const line of splitter.push(chunk)) accept(line);
    });
    accept(splitter.flush());
    return records;
  }
  for (const line of (await io.read(inboxPath)).split("\n")) accept(line);
  return records;
}
