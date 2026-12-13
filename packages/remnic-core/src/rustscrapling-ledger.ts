/**
 * RustScrapling (`rscr ledger`) SHA-256 web-provenance ingestion bridge.
 *
 * Reads a RustScrapling v0.2+ semantic web-git ledger store (`targets.json`,
 * `logs/<target>.jsonl`, `objects/<sha256>.json`), cryptographically verifies
 * SHA-256 content hashes, commit hashes, and parent-chain integrity before
 * writing verified web snapshots into Remnic storage with full URL, SHA-256
 * hash, and ISO-8601 capture timestamp provenance.
 */

import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import type { SealedWriteExtras } from "./storage.js";
import type { MemoryCategory, ProvenanceSource } from "./types.js";
import {
  composeMemoryEnvelope,
  type SealedMemoryEnvelope,
  type WriteContext,
} from "./write-envelope.js";

export const RUSTSCRAPLING_LEDGER_CONNECTOR = "rustscrapling-ledger";
// JS Date's representable range; a timestamp outside it RangeErrors on
// toISOString even though it is a perfectly good safe integer.
const MAX_DATE_MS = 8_640_000_000_000_000;
export const DEFAULT_RUSTSCRAPLING_MAX_BODY_CHARS = 8_000;
const MAX_PROVENANCE_QUOTE_CHARS = 240;
const SHA256_PREFIX = "sha256:";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_TARGET_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

export interface RustScraplingLedgerTarget {
  name: string;
  url: string;
  selector: string | null;
  section: string | null;
  created_at_unix_ms: number;
  updated_at_unix_ms: number;
  head_rev: number;
  head_commit_hash: string | null;
  head_content_hash: string | null;
  adaptive_fingerprint?: string | null;
}

export interface RustScraplingLedgerCommitSummary {
  headings: number;
  blocks: number;
  tables: number;
}

export interface RustScraplingLedgerCommit {
  schema_version: number;
  rev: number;
  target: string;
  url: string;
  final_url: string;
  parent_hash: string | null;
  content_hash: string;
  raw_html_hash: string;
  commit_hash: string;
  fetched_at_unix_ms: number;
  fetched_at_iso: string;
  http_status: number;
  fetch_tier: string;
  selector: string | null;
  section: string | null;
  selector_status: string;
  healed: boolean;
  heal_score?: number | null;
  heal_confidence?: number | null;
  relocated_dom_path?: string | null;
  summary?: RustScraplingLedgerCommitSummary;
}

export interface RustScraplingLedgerHeading {
  level: number;
  id?: string;
  title: string;
}

export interface RustScraplingLedgerBlock {
  section_id?: string | null;
  section_title?: string | null;
  text: string;
  block_hash?: string;
}

export interface RustScraplingLedgerTable {
  caption?: string | null;
  headers?: string[];
  rows?: string[][];
}

export interface RustScraplingLedgerSnapshot {
  schema_version: number;
  title?: string | null;
  headings?: RustScraplingLedgerHeading[];
  blocks?: RustScraplingLedgerBlock[];
  tables?: RustScraplingLedgerTable[];
}

export interface RustScraplingLedgerVerificationResult {
  target: string;
  verified: boolean;
  checkedCommits: number;
  headRev: number;
  headCommitHash: string | null;
  issues: string[];
  commits: RustScraplingLedgerCommit[];
}

export interface RustScraplingLedgerStorageAdapter {
  writeSealedMemory(
    envelope: SealedMemoryEnvelope,
    extras?: SealedWriteExtras,
  ): Promise<{ id: string; tombstoneBlocked?: boolean; duplicateOf?: string }>;
  hasFactContentHash?(content: string): Promise<boolean>;
}

export interface RustScraplingLedgerIngestOptions {
  /** Root directory of the `rscr ledger` store (`targets.json`, `logs/`, `objects/`). */
  storeDir: string;
  /** Optional target names or URLs to ingest. Defaults to all targets in `targets.json`. */
  targets?: string[];
  /** Remnic memory category for ingested snapshots. Defaults to `"fact"`. */
  category?: MemoryCategory;
  /** Confidence score attached to ingested memories. Defaults to `0.85`. */
  confidence?: number;
  /** Additional tags appended alongside `"rustscrapling-ledger"` and `"web-provenance"`. */
  tags?: string[];
  /** Optional entity reference attached to written memories. */
  entityRef?: string;
  /**
   * Cryptographically verify SHA-256 content hashes, commit hashes, and parent
   * chain integrity before ingesting. Defaults to `true` (fail-closed).
   */
  verify?: boolean;
  /** Ingest only the latest commit per target (`"head"`, default) or every commit (`"all"`). */
  mode?: "head" | "all";
  /** Maximum characters for the formatted memory body. Defaults to `8000`. */
  maxBodyChars?: number;
  /** Verify and compute planned ingestions without writing to storage. */
  dryRun?: boolean;
}

export interface RustScraplingLedgerIngestedEntry {
  target: string;
  rev: number;
  url: string;
  finalUrl: string;
  contentHash: string;
  commitHash: string;
  capturedAt: string;
  memoryId?: string;
  skippedDuplicate: boolean;
}

export interface RustScraplingLedgerSkippedEntry {
  target: string;
  rev?: number;
  reason: string;
}

export interface RustScraplingLedgerErrorEntry {
  target: string;
  issues: string[];
}

export interface RustScraplingLedgerIngestResult {
  ingested: RustScraplingLedgerIngestedEntry[];
  skipped: RustScraplingLedgerSkippedEntry[];
  errors: RustScraplingLedgerErrorEntry[];
}

export function sha256Digest(input: Uint8Array | string): string {
  return `${SHA256_PREFIX}${createHash("sha256").update(input).digest("hex")}`;
}

/**
 * Extract the validated 64-char lowercase hex digest from a `sha256:<hex>` string.
 * Returns `null` for malformed hashes so callers cannot traverse paths.
 */
export function parseSha256Hex(digest: string): string | null {
  if (!digest.startsWith(SHA256_PREFIX)) return null;
  const hex = digest.slice(SHA256_PREFIX.length);
  return SHA256_HEX_RE.test(hex) ? hex : null;
}

function assertSafeTargetName(targetName: string): void {
  if (
    !SAFE_TARGET_NAME_RE.test(targetName) ||
    targetName === "." ||
    targetName === ".." ||
    targetName.includes("..")
  ) {
    throw new Error(`Invalid RustScrapling ledger target name: ${JSON.stringify(targetName)}`);
  }
}

async function resolveInsideDir(rootDir: string, ...segments: string[]): Promise<string> {
  const resolvedRoot = await realpath(path.resolve(rootDir));
  const candidate = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside ledger store: ${candidate}`);
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch (err) {
    // SAFETY: NodeFS rejects with ErrnoException, which always carries `code`;
    // only ENOENT is ordinary here (ELOOP/EACCES must fail closed).
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw err;
    throw new Error(`Refusing unreadable path inside ledger store: ${candidate}`);
  }
  const realRel = path.relative(resolvedRoot, realCandidate);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(
      `Refusing path outside ledger store via symlink: ${candidate} -> ${realCandidate}`,
    );
  }
  return realCandidate;
}

/**
 * Validate the ISO capture timestamp against the hash-covered Unix value and
 * return the Unix milliseconds. `fetched_at_iso` is attacker-controlled ledger
 * text and is NOT covered by the commit hash; envelope timestamps must be
 * derived from the hash-covered value instead.
 */
function deriveLedgerTimestampMs(commit: RustScraplingLedgerCommit): number {
  const ms = commit.fetched_at_unix_ms;
  if (!Number.isSafeInteger(ms) || ms < -MAX_DATE_MS || ms > MAX_DATE_MS) {
    throw new Error(
      `Commit "${commit.target}" r${commit.rev} has out-of-range fetched_at_unix_ms: ${String(ms)}`,
    );
  }
  const parsed = Date.parse(commit.fetched_at_iso);
  // The producer may write whole-second ISO text for an ms-bearing Unix value
  // (the RustScrapling v0.2.0 vector pairs 1797126122321 with ...T01:42:02Z),
  // so second-precision agreement is accepted; anything else is disagreement.
  const secondPrecision = Math.floor(ms / 1000) * 1000;
  if (!Number.isFinite(parsed) || (parsed !== ms && parsed !== secondPrecision)) {
    throw new Error(
      `Commit "${commit.target}" r${commit.rev} fetched_at_iso (${commit.fetched_at_iso}) does not match hash-covered fetched_at_unix_ms (${ms})`,
    );
  }
  return ms;
}

/** Provenance ISO timestamp derived from the hash-covered Unix value. */
function ledgerCapturedAt(commit: RustScraplingLedgerCommit): string {
  return new Date(deriveLedgerTimestampMs(commit)).toISOString();
}

/**
 * Compute the exact `sha256:<hex>` commit hash produced by RustScrapling v0.2.0
 * (`SnapshotCommit::compute_commit_hash`), preserving the canonical 14-field order.
 */
export function computeRustScraplingCommitHash(commit: RustScraplingLedgerCommit): string {
  const payload = {
    rev: commit.rev,
    target: commit.target,
    url: commit.url,
    final_url: commit.final_url,
    parent_hash: commit.parent_hash,
    content_hash: commit.content_hash,
    raw_html_hash: commit.raw_html_hash,
    fetched_at_unix_ms: commit.fetched_at_unix_ms,
    http_status: commit.http_status,
    fetch_tier: commit.fetch_tier,
    selector: commit.selector,
    section: commit.section,
    selector_status: commit.selector_status,
    healed: commit.healed,
  };
  return sha256Digest(Buffer.from(JSON.stringify(payload), "utf8"));
}

/**
 * Deterministic deduplication key for a verified RustScrapling ledger commit.
 */
export function rustScraplingDedupKey(commit: RustScraplingLedgerCommit): string {
  return `${RUSTSCRAPLING_LEDGER_CONNECTOR}:${commit.target}:${commit.commit_hash}`;
}

/**
 * Load all watched targets from `<storeDir>/targets.json`.
 */
// Schema for a semantic snapshot object (RustScrapling v0.2.0 `objects/`).
const SnapshotSchema = z.object({
  schema_version: z.number(),
  title: z.string().nullable().optional(),
  headings: z.array(
    z.object({
      level: z.number(),
      id: z.string().optional(),
      title: z.string(),
    }),
  ).optional(),
  blocks: z.array(
    z.object({
      section_id: z.string().nullable().optional(),
      section_title: z.string().nullable().optional(),
      text: z.string(),
      block_hash: z.string().optional(),
    }),
  ).optional(),
  tables: z.array(
    z.object({
      caption: z.string().nullable().optional(),
      headers: z.array(z.string()).optional(),
      rows: z.array(z.array(z.string())).optional(),
    }),
  ).optional(),
});

// Schema for one commit-log record: the boundary decode requires the fields
// the verifier reads (rev, commit_hash); the remaining RustScrapling v0.2.0
// fields are typed so the decoded record is the named domain type.
const CommitRecordSchema = z.object({
  schema_version: z.number().default(1),
  rev: z.number().int().min(1),
  target: z.string(),
  url: z.string(),
  final_url: z.string(),
  parent_hash: z.string().nullable().default(null),
  content_hash: z.string(),
  raw_html_hash: z.string().default(""),
  commit_hash: z.string(),
  fetched_at_unix_ms: z.number(),
  fetched_at_iso: z.string(),
  http_status: z.number().default(200),
  fetch_tier: z.string().default("http"),
  selector: z.string().nullable().default(null),
  section: z.string().nullable().default(null),
  selector_status: z.string().default("none"),
  healed: z.boolean().default(false),
  heal_score: z.number().nullable().default(null),
  heal_confidence: z.number().nullable().default(null),
  relocated_dom_path: z.string().nullable().default(null),
  // The commit hash covers the whole serialized record, so unknown fields
  // (v0.2.0 carries `summary`) must survive the decode unchanged.
  summary: z.object({
    headings: z.number(),
    blocks: z.number(),
    tables: z.number(),
  }).passthrough().optional(),
}).passthrough();

// Schema for one targets.json entry: the I/O boundary decode for the
// manifest, so callers consume the named domain type, not unknown fields.
const TargetEntrySchema = z.object({
  name: z.string().min(1),
  url: z.string(),
  selector: z.string().nullable().default(null),
  section: z.string().nullable().default(null),
  created_at_unix_ms: z.number(),
  updated_at_unix_ms: z.number(),
  head_rev: z.number().int().min(0),
  head_commit_hash: z.string().nullable(),
  head_content_hash: z.string().nullable().default(null),
  adaptive_fingerprint: z.string().nullable().default(null),
});

export async function readRustScraplingTargets(
  storeDir: string,
): Promise<RustScraplingLedgerTarget[]> {
  const targetsPath = await resolveInsideDir(storeDir, "targets.json");
  const raw = await readFile(targetsPath, "utf8");
  const ManifestSchema = z.object({
    targets: z.array(TargetEntrySchema),
  });
  const parsed = ManifestSchema.parse(JSON.parse(raw));
  return parsed.targets;
}

/**
 * Read the JSONL commit log for a single target from `<storeDir>/logs/<target>.jsonl`.
 */
export async function readRustScraplingCommitLog(
  storeDir: string,
  targetName: string,
): Promise<RustScraplingLedgerCommit[]> {
  assertSafeTargetName(targetName);
  let logPath: string;
  let raw: string;
  try {
    // Missing log = target with no commits yet; the realpath containment check
    // and the read must share one ENOENT path so absence stays ordinary.
    logPath = await resolveInsideDir(storeDir, "logs", `${targetName}.jsonl`);
    raw = await readFile(logPath, "utf8");
  } catch (err) {
    // SAFETY: NodeFS rejects with ErrnoException (always carries `code`);
    // ENOENT means a target with no commits yet, an ordinary empty result.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const commits: RustScraplingLedgerCommit[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Commit log line ${index + 1} for "${targetName}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const record = CommitRecordSchema.parse(parsed);
    commits.push(record);
  }
  return commits;
}

/**
 * Read a semantic snapshot object from `<storeDir>/objects/<hex>.json`,
 * optionally verifying that its raw bytes hash to `contentHash`.
 */
export async function readRustScraplingSnapshot(
  storeDir: string,
  contentHash: string,
  verifyHash = true,
): Promise<RustScraplingLedgerSnapshot> {
  const hex = parseSha256Hex(contentHash);
  if (!hex) {
    throw new Error(`Invalid content_hash format: ${JSON.stringify(contentHash)}`);
  }
  const objectPath = await resolveInsideDir(storeDir, "objects", `${hex}.json`);
  const rawBytes = await readFile(objectPath);
  if (verifyHash) {
    const actual = sha256Digest(rawBytes);
    if (actual !== contentHash) {
      throw new Error(
        `SHA-256 content_hash mismatch for ${objectPath}: expected ${contentHash}, got ${actual}`,
      );
    }
  }
  // SAFETY: the object bytes were hash-verified against the log's
  // content_hash above; the shape itself is decoded by the schema.
  return SnapshotSchema.parse(JSON.parse(rawBytes.toString("utf8")));
}

/**
 * Verify every commit in `<storeDir>/logs/<target>.jsonl`:
 *  1. Sequential revision numbering (`1..N`)
 *  2. Parent hash chain (`null` for rev 1, `prev.commit_hash` thereafter)
 *  3. Commit SHA-256 recomputation (`computeRustScraplingCommitHash`)
 *  4. Presence and SHA-256 integrity of `<storeDir>/objects/<content_hash_hex>.json`
 */
export async function verifyRustScraplingLedgerTarget(
  storeDir: string,
  targetName: string,
): Promise<RustScraplingLedgerVerificationResult> {
  const issues: string[] = [];
  try {
    assertSafeTargetName(targetName);
  } catch (err) {
    return {
      target: targetName,
      verified: false,
      checkedCommits: 0,
      headRev: 0,
      headCommitHash: null,
      issues: [err instanceof Error ? err.message : String(err)],
      commits: [],
    };
  }

  let commits: RustScraplingLedgerCommit[];
  try {
    commits = await readRustScraplingCommitLog(storeDir, targetName);
  } catch (err) {
    return {
      target: targetName,
      verified: false,
      checkedCommits: 0,
      headRev: 0,
      headCommitHash: null,
      issues: [
        `Failed to parse commit log for "${targetName}": ${err instanceof Error ? err.message : String(err)}`,
      ],
      commits: [],
    };
  }

  let expectedParent: string | null = null;
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!;
    const expectedRev = i + 1;
    if (commit.rev !== expectedRev) {
      issues.push(
        `Commit index ${i} has rev=${commit.rev}, expected rev=${expectedRev}`,
      );
    }
    if (commit.target !== targetName) {
      issues.push(
        `Commit rev=${commit.rev} target="${commit.target}" does not match log target "${targetName}"`,
      );
    }
    if (commit.parent_hash !== expectedParent) {
      issues.push(
        `Commit rev=${commit.rev} parent_hash=${String(commit.parent_hash)}, expected ${String(expectedParent)}`,
      );
    }
    const recomputedCommitHash = computeRustScraplingCommitHash(commit);
    if (commit.commit_hash !== recomputedCommitHash) {
      issues.push(
        `Commit rev=${commit.rev} commit_hash mismatch: stored ${commit.commit_hash}, computed ${recomputedCommitHash}`,
      );
    }
    // fetched_at_iso is NOT covered by the commit hash; only the Unix value is.
    // Flag disagreement so tampered ISO text cannot slip through verification.
    const parsedIso = Date.parse(commit.fetched_at_iso);
    const secondPrecisionMs =
      Math.floor(commit.fetched_at_unix_ms / 1000) * 1000;
    const integralMs = Number.isInteger(commit.fetched_at_unix_ms);
    if (
      !integralMs ||
      !Number.isFinite(parsedIso) ||
      (parsedIso !== commit.fetched_at_unix_ms &&
        parsedIso !== secondPrecisionMs)
    ) {
      issues.push(
        `Commit rev=${commit.rev} fetched_at_iso (${commit.fetched_at_iso}) does not match hash-covered fetched_at_unix_ms (${commit.fetched_at_unix_ms})`,
      );
    } else if (
      commit.fetched_at_unix_ms < -MAX_DATE_MS ||
      commit.fetched_at_unix_ms > MAX_DATE_MS
    ) {
      // Reachable only for integral, ISO-agreeing values: the record is
      // internally consistent but its timestamp cannot render as a Date.
      issues.push(
        `Commit rev=${commit.rev} fetched_at_unix_ms (${commit.fetched_at_unix_ms}) is outside the JS Date range`,
      );
    }
    const hex = parseSha256Hex(commit.content_hash);
    if (!hex) {
      issues.push(
        `Commit rev=${commit.rev} has invalid content_hash format: ${commit.content_hash}`,
      );
    } else {
      try {
        const objectPath = await resolveInsideDir(storeDir, "objects", `${hex}.json`);
        const rawBytes = await readFile(objectPath);
        const actualHash = sha256Digest(rawBytes);
        if (actualHash !== commit.content_hash) {
          issues.push(
            `Commit rev=${commit.rev} content object hash mismatch: expected ${commit.content_hash}, got ${actualHash}`,
          );
        }
      } catch (err) {
        issues.push(
          `Commit rev=${commit.rev} missing or unreadable content object for ${commit.content_hash}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    expectedParent = commit.commit_hash;
  }

  const head = commits[commits.length - 1];
  return {
    target: targetName,
    verified: issues.length === 0,
    checkedCommits: commits.length,
    headRev: head?.rev ?? 0,
    headCommitHash: head?.commit_hash ?? null,
    issues,
    commits,
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Format a verified RustScrapling ledger commit and snapshot into a concise
 * Markdown memory body carrying explicit source URL, SHA-256, and timestamp provenance.
 */
export function formatRustScraplingSnapshotContent(
  commit: RustScraplingLedgerCommit,
  snapshot: RustScraplingLedgerSnapshot,
  maxBodyChars = DEFAULT_RUSTSCRAPLING_MAX_BODY_CHARS,
): string {
  const title = snapshot.title?.trim() || commit.target;
  const lines: string[] = [
    `# ${title}`,
    "",
    `- Source URL: ${commit.final_url || commit.url}`,
    `- Captured At: ${ledgerCapturedAt(commit)}`,
    `- Ledger Target: ${commit.target} (rev ${commit.rev})`,
    `- Content SHA-256: ${commit.content_hash}`,
    `- Commit SHA-256: ${commit.commit_hash}`,
  ];
  if (commit.selector) {
    lines.push(`- Selector: ${commit.selector} (${commit.selector_status})`);
  }
  if (commit.section) {
    lines.push(`- Section: ${commit.section}`);
  }

  const blocks = snapshot.blocks ?? [];
  if (blocks.length > 0) {
    lines.push("");
    let lastSection = "";
    for (const block of blocks) {
      const text = block.text.trim();
      if (text.length === 0) continue;
      const section = block.section_title?.trim() ?? "";
      if (section && section !== lastSection && section !== title) {
        lines.push(`## ${section}`, "");
        lastSection = section;
      }
      lines.push(text, "");
    }
  } else if (snapshot.headings && snapshot.headings.length > 0) {
    lines.push("");
    for (const heading of snapshot.headings) {
      const headingTitle = heading.title.trim();
      if (headingTitle.length > 0) {
        lines.push(`- ${headingTitle}`);
      }
    }
  }

  const tables = snapshot.tables ?? [];
  for (const table of tables) {
    const headers = table.headers ?? [];
    const rows = table.rows ?? [];
    if (headers.length === 0 && rows.length === 0) continue;
    lines.push("");
    if (table.caption?.trim()) {
      lines.push(`### ${table.caption.trim()}`, "");
    }
    if (headers.length > 0) {
      lines.push(
        `| ${headers.map((h) => h.replace(/[\\|]/g, (m) => (m === "\\" ? "\\\\" : "\\|"))).join(" | ")} |`,
      );
      lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
    }
    for (const row of rows) {
      lines.push(
        `| ${row.map((c) => c.replace(/[\\|]/g, (m) => (m === "\\" ? "\\\\" : "\\|"))).join(" | ")} |`,
      );
    }
  }

  return truncateText(lines.join("\n").trim(), maxBodyChars);
}

/**
 * Build the sealed `writeSealedMemory` payload (`envelope` + `extras`) for a
 * single RustScrapling ledger commit and snapshot.
 */
export interface RustScraplingMemoryWrite {
  envelope: SealedMemoryEnvelope;
  extras: SealedWriteExtras;
}

export function buildRustScraplingMemoryWrite(
  commit: RustScraplingLedgerCommit,
  snapshot: RustScraplingLedgerSnapshot,
  options: {
    category?: MemoryCategory;
    confidence?: number;
    tags?: string[];
    entityRef?: string;
    verified?: boolean;
    maxBodyChars?: number;
  } = {},
): RustScraplingMemoryWrite {
  const category: MemoryCategory = options.category ?? "fact";
  const verified = options.verified ?? true;
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_RUSTSCRAPLING_MAX_BODY_CHARS;
  if (!Number.isFinite(maxBodyChars) || maxBodyChars < 1) {
    throw new Error(`maxBodyChars must be a finite number >= 1, got ${String(options.maxBodyChars)}`);
  }
  const content = formatRustScraplingSnapshotContent(commit, snapshot, maxBodyChars);
  const firstQuoteRaw =
    snapshot.blocks?.find((b) => b.text.trim().length > 0)?.text.trim() ??
    snapshot.title?.trim() ??
    commit.url;
  const quote = truncateText(firstQuoteRaw, MAX_PROVENANCE_QUOTE_CHARS);

  const sourceSpan: ProvenanceSource = {
    sessionKey: `${RUSTSCRAPLING_LEDGER_CONNECTOR}:${commit.target}:r${commit.rev}`,
    observedAt: ledgerCapturedAt(commit),
    quote,
  };

  const tagSet = new Set<string>([
    RUSTSCRAPLING_LEDGER_CONNECTOR,
    "web-provenance",
    `target:${commit.target}`,
    ...(options.tags ?? []),
  ]);

  // Structured attributes: optional provenance fields are omitted outright
  // (filter before composition) so the envelope's validator never sees
  // undefined values, and the inferred record carries only string values.
  const structuredAttributes = Object.fromEntries(
    Object.entries({
      source_url: commit.url,
      final_url: commit.final_url,
      content_hash: commit.content_hash,
      commit_hash: commit.commit_hash,
      raw_html_hash: commit.raw_html_hash,
      captured_at: ledgerCapturedAt(commit),
      ledger_target: commit.target,
      ledger_rev: String(commit.rev),
      fetch_tier: commit.fetch_tier,
      http_status: String(commit.http_status),
      parent_hash: commit.parent_hash,
      selector: commit.selector,
      section: commit.section,
    }).filter((pair): pair is [string, string] => pair[1] !== undefined && pair[1] !== null),
  );
  const writeCtx: WriteContext = {
    source: RUSTSCRAPLING_LEDGER_CONNECTOR,
  };
  const envelope = composeMemoryEnvelope(
    {
      content,
      category,
      confidence: options.confidence ?? 0.85,
      tags: Array.from(tagSet),
      entityRef: options.entityRef,
      validAt: ledgerCapturedAt(commit),
      structuredAttributes,
      sourceConnector: RUSTSCRAPLING_LEDGER_CONNECTOR,
      sourceReason: `RustScrapling ledger ${commit.target} rev ${commit.rev}`,
    },
    writeCtx,
    { salvage: true },
  );

  const extras: SealedWriteExtras = {
    observedAt: ledgerCapturedAt(commit),
    provenance: verified ? "verified" : "unverified",
    sources: [sourceSpan],
    contentHashSource:
      rustScraplingDedupKey(commit) + (verified ? "" : ":unverified"),
  };

  return { envelope, extras };
}

/**
 * Verify and ingest RustScrapling ledger snapshots into Remnic storage.
 *
 * Fail-closed by default (`verify: true`): targets with hash mismatches,
 * broken parent chains, or missing objects are skipped and reported in `errors`.
 * Re-running against an already-ingested commit is idempotent when `category`
 * is `"fact"` (default) and `storage.hasFactContentHash` is available.
 */
export async function ingestRustScraplingLedger(
  storage: RustScraplingLedgerStorageAdapter,
  options: RustScraplingLedgerIngestOptions,
): Promise<RustScraplingLedgerIngestResult> {
  const verify = options.verify ?? true;
  const mode = options.mode ?? "head";
  const category = options.category ?? "fact";
  const allTargets = await readRustScraplingTargets(options.storeDir);
  const filterSet =
    options.targets && options.targets.length > 0 ? new Set(options.targets) : null;
  const selectedTargets = filterSet
    ? allTargets.filter((t) => filterSet.has(t.name) || filterSet.has(t.url))
    : allTargets;

  const result: RustScraplingLedgerIngestResult = {
    ingested: [],
    skipped: [],
    errors: [],
  };

  if (filterSet) {
    const matched = new Set<string>();
    for (const t of selectedTargets) {
      matched.add(t.name);
      matched.add(t.url);
    }
    for (const requested of filterSet) {
      if (!matched.has(requested)) {
        result.errors.push({
          target: requested,
          issues: [`Target "${requested}" not found in targets.json`],
        });
      }
    }
  }

  const seenInRun = new Set<string>();

  for (const target of selectedTargets) {
    let commits: RustScraplingLedgerCommit[];
    if (verify) {
      let verification: { verified: boolean; issues: string[]; commits?: RustScraplingLedgerCommit[] };
      try {
        verification = await verifyRustScraplingLedgerTarget(options.storeDir, target.name);
      } catch (err) {
        result.errors.push({
          target: target.name,
          issues: [
            `verification threw for ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
          ],
        });
        continue;
      }
      if (!verification.verified) {
        result.errors.push({ target: target.name, issues: verification.issues });
        continue;
      }
      if (!verification.commits) {
        result.errors.push({
          target: target.name,
          issues: ["verified target returned no commit list"],
        });
        continue;
      }
      commits = verification.commits;
    } else {
      try {
        commits = await readRustScraplingCommitLog(options.storeDir, target.name);
      } catch (err) {
        result.errors.push({
          target: target.name,
          issues: [err instanceof Error ? err.message : String(err)],
        });
        continue;
      }
    }

    // The manifest check comes BEFORE the empty-log skip: a manifest that
    // advertises a head over a deleted/emptied log is a truncated log, not a
    // target with nothing to do.
    if (target.head_commit_hash !== null && commits.length === 0) {
      result.errors.push({
        target: target.name,
        issues: [
          `targets.json manifest advertises head r${target.head_rev} (${target.head_commit_hash}) but the log is empty; refusing truncated or stale log`,
        ],
      });
      continue;
    }
    if (target.head_commit_hash !== null) {
      const logHead = commits[commits.length - 1]!;
      if (
        logHead.commit_hash !== target.head_commit_hash ||
        logHead.rev !== target.head_rev
      ) {
        result.errors.push({
          target: target.name,
          issues: [
            `Log head r${logHead.rev} (${logHead.commit_hash}) does not match targets.json manifest head r${target.head_rev} (${target.head_commit_hash}); refusing truncated or stale log`,
          ],
        });
        continue;
      }
    } else if (commits.length === 0) {
      result.skipped.push({ target: target.name, reason: "no commits recorded yet" });
      continue;
    } else if (target.head_commit_hash === null) {
      result.errors.push({
        target: target.name,
        issues: [
          `targets.json manifest advertises no head for "${target.name}" but the log holds ${commits.length} commit(s); refusing a stale manifest`,
        ],
      });
      continue;
    }

    const toIngest = mode === "all" ? commits : [commits[commits.length - 1]!];

    for (const commit of toIngest) {
      try {
        deriveLedgerTimestampMs(commit);
      } catch (err) {
        result.errors.push({
          target: target.name,
          issues: [err instanceof Error ? err.message : String(err)],
        });
        continue;
      }
      // An unverified write carries a distinct dedup key so a later verified
      // run re-ingests the revision instead of skipping on the unverified
      // row's key (the later run verifies the LEDGER, not the stored fact).
      const dedupKey =
        rustScraplingDedupKey(commit) + (verify ? "" : ":unverified");
      let alreadyInStorage = false;
      // The storage seam declares hasFactContentHash as an optional method;
      // `in` checks presence, which is the contract being tested here.
      const hasFact = storage.hasFactContentHash;
      if (category === "fact" && "hasFactContentHash" in storage && hasFact) {
        try {
          alreadyInStorage = await hasFact.call(storage, dedupKey);
        } catch (err) {
          result.errors.push({
            target: target.name,
            issues: [
              `rev ${commit.rev}: dedup lookup failed (${err instanceof Error ? err.message : String(err)}); stopping this revision only`,
            ],
          });
          continue;
        }
      }
      if (seenInRun.has(dedupKey) || alreadyInStorage) {
        result.ingested.push({
          target: target.name,
          rev: commit.rev,
          url: commit.url,
          finalUrl: commit.final_url,
          contentHash: commit.content_hash,
          commitHash: commit.commit_hash,
          capturedAt: ledgerCapturedAt(commit),
          skippedDuplicate: true,
        });
        continue;
      }

      let snapshot: RustScraplingLedgerSnapshot;
      try {
        snapshot = await readRustScraplingSnapshot(
          options.storeDir,
          commit.content_hash,
          verify,
        );
      } catch (err) {
        result.errors.push({
          target: target.name,
          issues: [err instanceof Error ? err.message : String(err)],
        });
        continue;
      }

      let planned: ReturnType<typeof buildRustScraplingMemoryWrite>;
      try {
        planned = buildRustScraplingMemoryWrite(commit, snapshot, {
          category,
          confidence: options.confidence,
          tags: options.tags,
          entityRef: options.entityRef,
          verified: verify,
          maxBodyChars: options.maxBodyChars,
        });
      } catch (err) {
        result.errors.push({
          target: target.name,
          issues: [
            `rev ${commit.rev}: write preparation failed (${err instanceof Error ? err.message : String(err)})`,
          ],
        });
        continue;
      }

      if (planned.envelope.salvageNotes.length > 0) {
        result.errors.push({
          target: target.name,
          issues: [
            `rev ${commit.rev}: envelope salvage dropped fields during composition: ${planned.envelope.salvageNotes.join("; ")}`,
          ],
        });
      }
      if (options.dryRun) {
        seenInRun.add(dedupKey);
        result.ingested.push({
          target: target.name,
          rev: commit.rev,
          url: commit.url,
          finalUrl: commit.final_url,
          contentHash: commit.content_hash,
          commitHash: commit.commit_hash,
          capturedAt: ledgerCapturedAt(commit),
          skippedDuplicate: false,
        });
        continue;
      }

      let written;
      try {
        written = await storage.writeSealedMemory(
          planned.envelope,
          planned.extras,
        );
      } catch (err) {
        // The write either failed before persistence or the outcome is
        // uncertain; either way this revision is reported as failed, never
        // silently swallowed, and the run continues with later revisions.
        result.errors.push({
          target: target.name,
          issues: [
            `rev ${commit.rev}: storage write failed (${err instanceof Error ? err.message : String(err)}); the revision's outcome is uncertain if the failure happened after persistence`,
          ],
        });
        continue;
      }
      seenInRun.add(dedupKey);
      if (written.tombstoneBlocked) {
        result.skipped.push({
          target: target.name,
          reason: `rev ${commit.rev} tombstone-blocked (pending review${written.duplicateOf ? `, coalesced with ${written.duplicateOf}` : ""})`,
        });
        continue;
      }
      result.ingested.push({
        target: target.name,
        rev: commit.rev,
        url: commit.url,
        finalUrl: commit.final_url,
        contentHash: commit.content_hash,
        commitHash: commit.commit_hash,
        capturedAt: ledgerCapturedAt(commit),
        memoryId: written.id,
        skippedDuplicate: false,
      });
    }
  }

  return result;
}
