/**
 * Observe admission-idempotency ring for buffer-session-wal: one small sealed
 * row per key, in ring order. The ring changes by one key per observe, so a
 * save writes only what changed. The previous format kept the whole ring in
 * one ~1.16 MB `meta` blob; rewriting it per observe filled the WAL every few
 * saves and ran the checkpoint on the server's main thread.
 */
import { randomUUID } from "node:crypto";

import { z } from "zod";

import { log } from "../logger.js";
import type { BetterSqlite3Database } from "../runtime/better-sqlite.js";
import { SecureStoreDecryptError, SecureStoreLockedError } from "../secure-store/secure-fs.js";
import type { BufferState } from "../types.js";
import type { WalTurnRowCrypto } from "./buffer-session-wal-turns.js";

type AdmissionRing = Pick<BufferState, "admissionIdempotency" | "admissionIdempotencyOrder">;

/** Previous format. A build from before the rows still writes it after a rollback. */
const BLOB_META_KEY = "_admission-idempotency";
/** Changes on every save, so a process can tell its view of the rows is still current. */
const STAMP_META_KEY = "_admission-stamp";

export const ADMISSION_KEYS_DDL = `CREATE TABLE IF NOT EXISTS admission_keys (
  ord INTEGER PRIMARY KEY,
  body BLOB NOT NULL
);`;

const blobSchema = z.object({
  keys: z.record(z.string(), z.number()).optional(),
  order: z.array(z.string()).optional(),
});
const rowSchema = z.object({ key: z.string(), count: z.number() });

type SavedKey = { ord: number; count: number };

export class WalAdmissionRing {
  /** What the rows held after this process's last save. */
  private saved: { stamp: string; keys: Map<string, SavedKey> } | null = null;

  constructor(
    private readonly crypto: WalTurnRowCrypto,
    private readonly aadPath: (name: string) => string,
  ) {}

  read(db: BetterSqlite3Database): AdmissionRing {
    const map: Record<string, number> = Object.create(null);
    const order: string[] = [];
    const blob = this.readBlob(db);
    if (blob) {
      for (const [key, count] of Object.entries(blob.keys ?? {})) map[key] = count;
      for (const key of blob.order ?? []) if (Object.hasOwn(map, key)) order.push(key);
    } else {
      for (const { key, count } of this.readRows(db)) {
        map[key] = count;
        order.push(key);
      }
    }
    if (Object.keys(map).length === 0) return {};
    return { admissionIdempotency: map, ...(order.length > 0 && { admissionIdempotencyOrder: order }) };
  }

  save(db: BetterSqlite3Database, ring: AdmissionRing): void {
    const counts = ring.admissionIdempotency ?? {};
    // The order may predate some map keys after a restore; the map is authoritative.
    const keys = new Set([...(ring.admissionIdempotencyOrder ?? []), ...Object.keys(counts)]);
    const stamp = randomUUID();
    const put = db.prepare("INSERT OR REPLACE INTO admission_keys (ord, body) VALUES (?, ?)");
    const drop = db.prepare("DELETE FROM admission_keys WHERE ord = ?");
    const next = new Map<string, SavedKey>();
    const write = db.transaction(() => {
      let prior = this.saved?.keys;
      if (!prior || !this.isCurrent(db) || !isAppendOnly(prior, keys, counts)) {
        db.exec("DELETE FROM admission_keys");
        prior = new Map();
      }
      db.prepare("DELETE FROM meta WHERE key = ?").run(BLOB_META_KEY);
      let last = 0;
      for (const { ord } of prior.values()) last = Math.max(last, ord);
      for (const [key, { ord }] of prior) if (!Object.hasOwn(counts, key)) drop.run(ord);
      for (const key of keys) {
        if (!Object.hasOwn(counts, key)) continue;
        const count = counts[key]!;
        const old = prior.get(key);
        const ord = old?.ord ?? ++last;
        if (old?.count !== count) put.run(ord, this.seal(ord, key, count));
        next.set(key, { ord, count });
      }
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(STAMP_META_KEY, stamp);
    });
    // IMMEDIATE: the stamp check and the writes must see the same database.
    write.immediate();
    this.saved = { stamp, keys: next };
  }

  /** False once another process, or a build with the blob format, has saved. */
  private isCurrent(db: BetterSqlite3Database): boolean {
    // SAFETY: the query selects exactly these two columns.
    const rows = db
      .prepare("SELECT key, value FROM meta WHERE key IN (?, ?)")
      .all(STAMP_META_KEY, BLOB_META_KEY) as { key: string; value: unknown }[];
    return rows.length === 1 && rows[0]!.key === STAMP_META_KEY && rows[0]!.value === this.saved?.stamp;
  }

  private rowAad(ord: number): string {
    return this.aadPath(`admission.${ord}`);
  }

  private seal(ord: number, key: string, count: number): Buffer {
    return this.crypto.seal(Buffer.from(JSON.stringify({ key, count }), "utf8"), this.rowAad(ord));
  }

  private readRows(db: BetterSqlite3Database): z.infer<typeof rowSchema>[] {
    // A read-only open of a database from before the rows cannot create the table.
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'admission_keys'").get();
    if (exists === undefined) return [];
    // SAFETY: the query selects exactly these two columns.
    const rows = db.prepare("SELECT ord, body FROM admission_keys ORDER BY ord").all() as {
      ord: number;
      body: Buffer;
    }[];
    return rows.flatMap(({ ord, body }) => this.parse(rowSchema, body, this.rowAad(ord)) ?? []);
  }

  private readBlob(db: BetterSqlite3Database): z.infer<typeof blobSchema> | null {
    // SAFETY: the query selects exactly one BLOB column.
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(BLOB_META_KEY) as { value: Buffer } | undefined;
    return row ? this.parse(blobSchema, row.value, this.aadPath(`meta-${BLOB_META_KEY}.json`)) : null;
  }

  private parse<T>(schema: z.ZodType<T>, sealed: Buffer, aad: string): T | null {
    try {
      return schema.parse(JSON.parse(this.crypto.open(sealed, aad).toString("utf8")));
    } catch (err) {
      if (err instanceof SecureStoreLockedError || err instanceof SecureStoreDecryptError) throw err;
      log.warn(`buffer: skipping unreadable WAL admission data (${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
  }
}

/** Rows keep ring order only if surviving keys keep their order and new keys come last. */
function isAppendOnly(prior: Map<string, SavedKey>, keys: Set<string>, counts: Record<string, number>): boolean {
  let last = 0;
  for (const key of keys) {
    if (!Object.hasOwn(counts, key)) continue;
    const ord = prior.get(key)?.ord ?? Number.POSITIVE_INFINITY;
    if (ord < last) return false;
    last = ord;
  }
  return true;
}
