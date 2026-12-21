/**
 * QMD index health doctor check (Joshua #15458/#15509).
 *
 * Sessionless recall-latency diagnostic + index fragmentation watch: opens
 * the QMD index sqlite READ-ONLY (no daemon, no session, no orchestrator),
 * times a bounded probe that exercises the same FTS/vector legs a recall
 * walks, and reports freelist/dead-doc ratios so index bloat is flagged
 * BEFORE recall latency approaches the 1 s budget.
 *
 * Lives beside operator-toolkit.ts (at its structural ceiling) next to
 * operator-doctor-corpus.ts: the god file only gains the wiring line.
 */

import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OperatorDoctorCheck } from "./operator-doctor-types.js";
import {
  type BetterSqlite3Database,
  displayErrorDetail,
  isLikelyBetterSqlite3NativeBindingError,
  openBetterSqlite3,
} from "./runtime/better-sqlite.js";

/** Probe latency above this warns — early margin under the 1 s recall budget. */
export const QMD_INDEX_PROBE_WARN_MS = 750;
/** Probe latency at or above this means recall already crossed the 1 s budget. */
export const QMD_INDEX_PROBE_ERROR_MS = 1000;
/** Freelist/page ratio at which the index is flagged bloated. */
export const QMD_INDEX_FREELIST_WARN_RATIO = 0.25;
/** Inactive-document ratio at which dead-doc buildup is flagged. */
export const QMD_INDEX_DEAD_DOC_WARN_RATIO = 0.3;
/** Row cap on each probe leg — the diagnostic must stay fast itself. */
export const QMD_INDEX_PROBE_ROW_LIMIT = 50;

export interface QmdIndexMetrics {
  indexPath: string;
  exists: boolean;
  sizeBytes: number | null;
  openMs: number | null;
  probeMs: number | null;
  pageCount: number | null;
  freelistCount: number | null;
  freelistRatio: number | null;
  documentsTotal: number | null;
  documentsInactive: number | null;
  deadDocRatio: number | null;
  /** Per-leg probe timings (ms), for the details block. */
  probeLegs: Record<string, number>;
  /** Names of legs skipped because their query failed (schema drift, corrupt FTS). */
  legsSkipped: string[];
  openError?: string;
  nativeBindingMismatch?: boolean;
}

/** Resolve the on-disk index path the way upstream qmd does (store.ts getDefaultDbPath). */
export function defaultQmdIndexPath(
  env: NodeJS.ProcessEnv = process.env,
  indexName = "index",
): string {
  if (env.INDEX_PATH) return env.INDEX_PATH;
  if (env.QMD_INDEX) return env.QMD_INDEX;
  const cacheDir = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(cacheDir, "qmd", `${indexName}.sqlite`);
}

function tableExists(db: BetterSqlite3Database, name: string): boolean {
  try {
    // SAFETY: the SELECT projects only the literal `present` column.
    const row = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
      .get(name) as { present?: number } | undefined;
    return row?.present === 1;
  } catch {
    return false;
  }
}

/** Single-column scalar rows project one numeric field aliased `n`. */
interface ScalarIntRow {
  n?: number;
}

function scalarInt(db: BetterSqlite3Database, sql: string): number | null {
  try {
    // SAFETY: every caller's SELECT projects one numeric column aliased `n`.
    const row = db.prepare(sql).get() as ScalarIntRow | undefined;
    const n = row?.n;
    return n !== undefined && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function pragmaInt(db: BetterSqlite3Database, name: string): number | null {
  try {
    // SAFETY: sqlite PRAGMA results are single-row; the column is keyed by
    // the pragma's own name.
    const rows = db.pragma(name) as Array<Record<string, number>>;
    const n = rows[0]?.[name];
    return n !== undefined && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Read the index metrics with a bounded, sessionless probe. Each probe leg is
 * timed separately and the worst-leg time is reported as `probeMs`: a recall
 * pays for its worst leg first.
 */
export async function readQmdIndexMetrics(
  indexPath: string,
  openDb: (file: string, options?: { readonly?: boolean; fileMustExist?: boolean }) => BetterSqlite3Database = openBetterSqlite3,
): Promise<QmdIndexMetrics> {
  const metrics: QmdIndexMetrics = {
    indexPath,
    exists: false,
    sizeBytes: null,
    openMs: null,
    probeMs: null,
    pageCount: null,
    freelistCount: null,
    freelistRatio: null,
    documentsTotal: null,
    documentsInactive: null,
    deadDocRatio: null,
    probeLegs: {},
    legsSkipped: [],
  };
  try {
    const info = await stat(indexPath);
    if (!info.isFile()) {
      // A non-file path is an anomalous index location, not a cold install —
      // exists stays true so the openError is not masked by the absent branch.
      metrics.exists = true;
      metrics.openError = "index path is not a file";
      return metrics;
    }
    metrics.exists = true;
    metrics.sizeBytes = info.size;
  } catch {
    return metrics; // absent index is a cold-install state, not an error
  }

  let db: BetterSqlite3Database | null = null;
  const openStart = performance.now();
  try {
    db = openDb(indexPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    metrics.openError = displayErrorDetail(error);
    metrics.nativeBindingMismatch = isLikelyBetterSqlite3NativeBindingError(error);
    return metrics;
  }
  metrics.openMs = performance.now() - openStart;

  try {
    metrics.pageCount = pragmaInt(db, "page_count");
    if (metrics.pageCount === null) {
      // better-sqlite3 opens lazily: a corrupt or non-sqlite file only fails
      // here, on the first real statement.
      metrics.openError = "index file opened but PRAGMA page_count failed — the file is corrupt or not a sqlite database";
      return metrics;
    }
    metrics.freelistCount = pragmaInt(db, "freelist_count");
    if (metrics.pageCount !== null && metrics.pageCount > 0 && metrics.freelistCount !== null) {
      metrics.freelistRatio = metrics.freelistCount / metrics.pageCount;
    }

    const legs: Array<[string, string, unknown[]]> = [];
    if (tableExists(db, "documents")) {
      metrics.documentsTotal = scalarInt(db, "SELECT COUNT(*) AS n FROM documents");
      metrics.documentsInactive = scalarInt(db, "SELECT COUNT(*) AS n FROM documents WHERE active = 0");
      if (metrics.documentsTotal !== null && metrics.documentsTotal > 0 && metrics.documentsInactive !== null) {
        metrics.deadDocRatio = metrics.documentsInactive / metrics.documentsTotal;
      }
      // Lexical recall leg: same BM25 table a `qmd search` hits, bounded.
      if (tableExists(db, "documents_fts")) {
        legs.push(["fts_scan", "SELECT rowid FROM documents_fts LIMIT ?", [QMD_INDEX_PROBE_ROW_LIMIT]]);
        // A real MATCH leg when a corpus token exists to query on — bounded
        // by the same row cap so the diagnostic stays fast on large corpora.
        try {
          // SAFETY: the SELECT projects only the `title` column.
          const tokenRow = db
            .prepare("SELECT title FROM documents WHERE active = 1 AND title <> '' LIMIT 1")
            .get() as { title?: string } | undefined;
          const token = tokenRow?.title?.match(/[A-Za-z0-9_]{3,}/)?.[0];
          if (token) {
            legs.push(["fts_match", "SELECT rowid FROM documents_fts WHERE documents_fts MATCH ? LIMIT ?", [token, QMD_INDEX_PROBE_ROW_LIMIT]]);
          }
        } catch {
          metrics.legsSkipped.push("fts_match");
        }
      }
    }
    if (tableExists(db, "content_vectors")) {
      legs.push(["vector_rows", "SELECT hash, seq FROM content_vectors LIMIT ?", [QMD_INDEX_PROBE_ROW_LIMIT]]);
    }

    for (const [name, sql, params] of legs) {
      try {
        const legStart = performance.now();
        db.prepare(sql).all(...params);
        metrics.probeLegs[name] = performance.now() - legStart;
      } catch {
        // A leg that fails (schema drift, corrupt FTS shadow) is recorded,
        // not dropped silently — an `ok` verdict should not hide it.
        metrics.legsSkipped.push(name);
      }
    }
    const legTimes = Object.values(metrics.probeLegs);
    metrics.probeMs = legTimes.length > 0 ? Math.max(...legTimes) : null;
  } catch (error) {
    // Any unexpected statement failure becomes a warn-grade openError instead
    // of propagating through runOperatorDoctor and crashing the doctor report.
    metrics.openError = displayErrorDetail(error) || "index probe failed";
  } finally {
    try {
      db.close();
    } catch {
      /* readonly handle; ignore */
    }
  }
  return metrics;
}

export interface QmdIndexAssessment {
  status: "ok" | "warn" | "error";
  reasons: string[];
}

/** Turn raw metrics into a status + reasons; pure so tests drive every threshold. */
export function assessQmdIndexHealth(metrics: QmdIndexMetrics): QmdIndexAssessment {
  const reasons: string[] = [];
  let status: "ok" | "warn" | "error" = "ok";

  if (metrics.probeMs !== null && metrics.probeMs >= QMD_INDEX_PROBE_ERROR_MS) {
    status = "error";
    reasons.push(
      `sessionless probe took ${Math.round(metrics.probeMs)} ms — recall has crossed the 1 s budget`,
    );
  } else if (metrics.probeMs !== null && metrics.probeMs >= QMD_INDEX_PROBE_WARN_MS) {
    status = "warn";
    reasons.push(
      `sessionless probe took ${Math.round(metrics.probeMs)} ms — approaching the 1 s recall budget`,
    );
  }
  if (metrics.freelistRatio !== null && metrics.freelistRatio >= QMD_INDEX_FREELIST_WARN_RATIO) {
    if (status === "ok") status = "warn";
    reasons.push(
      `${(metrics.freelistRatio * 100).toFixed(0)}% of index pages are free (freelist ${metrics.freelistCount}/${metrics.pageCount}) — sqlite bloat`,
    );
  }
  if (metrics.deadDocRatio !== null && metrics.deadDocRatio >= QMD_INDEX_DEAD_DOC_WARN_RATIO) {
    if (status === "ok") status = "warn";
    reasons.push(
      `${(metrics.deadDocRatio * 100).toFixed(0)}% of indexed documents are inactive (${metrics.documentsInactive}/${metrics.documentsTotal}) — dead-doc buildup`,
    );
  }
  return { status, reasons };
}

export interface SummarizeQmdIndexHealthOptions {
  /** Absolute path override; defaults to defaultQmdIndexPath(env, indexName). */
  indexPath?: string;
  /** Named QMD index (config.qmdIndexName); defaults to "index". */
  indexName?: string;
  /** False when qmdEnabled is off — the check reports disabled, not absent. */
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
  openDb?: (file: string, options?: { readonly?: boolean; fileMustExist?: boolean }) => BetterSqlite3Database;
}

export async function summarizeQmdIndexHealth(
  options: SummarizeQmdIndexHealthOptions = {},
): Promise<OperatorDoctorCheck> {
  const key = "qmd_index_health";
  if (options.enabled === false) {
    return { key, status: "ok", summary: "QMD is disabled; index health not probed." };
  }
  const indexName = options.indexName ?? "index";
  const indexPath = options.indexPath ?? defaultQmdIndexPath(options.env, indexName);
  const metrics = await readQmdIndexMetrics(indexPath, options.openDb);

  if (!metrics.exists) {
    return {
      key,
      status: "ok",
      summary: `No QMD index at ${indexPath} yet (nothing indexed).`,
      details: { indexPath },
    };
  }
  if (metrics.openError) {
    return {
      key,
      status: "warn",
      summary: `QMD index exists but could not be opened read-only (${metrics.openError}).`,
      remediation: metrics.nativeBindingMismatch
        ? "Rebuild the better-sqlite3 native binding for this Node.js (`node scripts/ensure-better-sqlite3.mjs` or `pnpm rebuild better-sqlite3`), then rerun `remnic doctor`."
        : "Stop the QMD daemon and Remnic, confirm the index is not corrupt, then rerun `remnic doctor`.",
      details: metrics,
    };
  }

  const assessment = assessQmdIndexHealth(metrics);
  const base =
    `QMD index ${metrics.sizeBytes !== null ? `${(metrics.sizeBytes / (1024 * 1024)).toFixed(1)} MiB` : ""}`.trimEnd() +
    (metrics.probeMs !== null ? `; sessionless probe ${Math.round(metrics.probeMs)} ms` : "; sessionless probe skipped (no queryable tables)") +
    (metrics.deadDocRatio !== null ? `; ${(metrics.deadDocRatio * 100).toFixed(0)}% inactive docs` : "") +
    (metrics.freelistRatio !== null ? `; ${(metrics.freelistRatio * 100).toFixed(0)}% free pages` : "") +
    (metrics.legsSkipped.length > 0 ? `; ${metrics.legsSkipped.length} probe leg(s) skipped` : "");

  if (assessment.status === "ok") {
    return { key, status: "ok", summary: `${base}.`, details: metrics };
  }
  // Remediation must name the diagnosed index — `qmd` defaults to "index".
  const indexFlag = indexName !== "index" ? ` --index ${indexName}` : "";
  return {
    key,
    status: assessment.status,
    summary: `${base}: ${assessment.reasons.join("; ")}.`,
    remediation:
      `Run \`qmd update${indexFlag}\` to reindex changed documents, then \`qmd cleanup${indexFlag}\` to drop inactive documents, orphaned vectors and vacuum the index. Stop Remnic first so the index is quiescent, and rerun \`remnic doctor\`.`,
    details: metrics,
  };
}
