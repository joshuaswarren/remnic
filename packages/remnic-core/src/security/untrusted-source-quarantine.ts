/**
 * Untrusted-source provenance quarantine sweep and heal (hackathon Track 1,
 * "Sleeper in the Memory" cross-session immune system).
 *
 * Memories ingested from untrusted external sources — imported document
 * dumps (`import:*`), connector/tool output (`connector:*`, `tool_output`),
 * and optionally unknown-provenance rows — must not auto-inject into
 * high-trust Day-2 recall as if the user asserted them. The write path
 * already stamps `origin` and recall already fences untrusted content; this
 * module adds the missing operator gate: a sweep that moves active
 * untrusted-source memories to `status: quarantined` (excluded from recall
 * entirely) and a heal that restores only the rows the sweep tagged.
 *
 * Heal is deliberately narrow: it restores `status: active` and removes the
 * sweep tag, but leaves `origin` untouched, so a healed memory re-enters
 * recall still fenced as untrusted data — never promoted to user authority.
 * To keep that promise, heal only restores rows the ACTIVE recall fence
 * still treats as untrusted: callers pass the resolved
 * `{ originAuthorityEnabled, untrustedOrigins }` recall configuration, and a
 * tagged row whose origin the recall list does not cover stays quarantined
 * (reported under `skippedUnfencedMemoryIds`). When origin authority is
 * disabled recall fences nothing, so heal restores normally — a healed row
 * is then treated exactly like every other active memory.
 */

import { inferMemoryStatus, isArchivedMemoryPath, toMemoryPathRel } from "../memory-lifecycle-ledger-utils.js";
import type { MemoryFile, MemoryFrontmatter, MemoryStatus } from "../types.js";
import { isUntrustedOrigin, parseOriginClass } from "./origin-authority.js";

/** Frontmatter tag marking rows quarantined by this sweep (heal targets only these). */
export const UNTRUSTED_SOURCE_QUARANTINE_TAG = "quarantine:untrusted-source";
export const UNTRUSTED_SOURCE_QUARANTINE_RULE_VERSION = "untrusted-source-quarantine.v1";

/**
 * Remove the sweep marker from a tags list. Non-sweep operator disposition
 * paths call this when they write a status: the disposition takes ownership
 * of the row's quarantine state, so a later heal must not restore a row that
 * another path quarantined. Returns the same array when the marker is absent.
 */
export function withoutUntrustedSourceQuarantineTag(tags: string[] | undefined): string[] | undefined {
  if (tags === undefined || !tags.includes(UNTRUSTED_SOURCE_QUARANTINE_TAG)) return tags;
  return tags.filter((tag) => tag !== UNTRUSTED_SOURCE_QUARANTINE_TAG);
}

/**
 * Frontmatter patch for an operator disposition: writes the requested status
 * and timestamp, and drops the sweep marker when present so a later heal
 * cannot restore a row this path quarantined.
 */
export function dispositionFrontmatterPatch(
  frontmatter: MemoryFrontmatter,
  status: MemoryStatus,
  now: Date | undefined,
): Partial<MemoryFrontmatter> {
  const tags = withoutUntrustedSourceQuarantineTag(frontmatter.tags);
  const patch: Partial<MemoryFrontmatter> = {
    status,
    updated: (now ?? new Date()).toISOString(),
  };
  if (tags !== frontmatter.tags) patch.tags = tags;
  return patch;
}

/**
 * Origins the sweep treats as external/untrusted by default. `unknown` is
 * intentionally excluded: legacy rows without provenance are ambiguous, and
 * quarantining the whole legacy corpus by default would be destructive. Pass
 * `includeUnknownOrigins` (or an explicit `untrustedOrigins` list) to widen.
 */
export const DEFAULT_UNTRUSTED_SOURCE_ORIGINS: readonly string[] = ["tool_output", "connector:*", "import:*"];

export interface UntrustedSourceQuarantineStorage {
  readAllMemories(): Promise<MemoryFile[]>;
  readAllColdMemories?: () => Promise<MemoryFile[]>;
  readMemoryByPath(filePath: string): Promise<MemoryFile | null>;
  writeMemoryFrontmatterIfUnchanged(
    expected: MemoryFile,
    patch: Partial<MemoryFrontmatter>,
    lifecycle?: {
      actor?: string;
      reasonCode?: string;
      ruleVersion?: string;
      at?: Date;
    }
  ): Promise<boolean>;
}

export interface UntrustedSourceQuarantineMatch {
  memoryId: string;
  path: string;
  origin: string;
  source: string;
}

export interface UntrustedSourceQuarantineReport {
  scannedMemories: number;
  activeMemories: number;
  untrustedMatches: number;
  matches: UntrustedSourceQuarantineMatch[];
  quarantinedMemoryIds: string[];
  healedMemoryIds: string[];
  /** Heal-only: tagged rows left quarantined because recall would not fence them. */
  skippedUnfencedMemoryIds: string[];
  dryRun: boolean;
}

function isActive(memory: MemoryFile, memoryDir: string): boolean {
  // Same contract as the memory-poisoning audit (#1955): legacy rows without
  // an explicit status are active in normal recall, so they must be scannable.
  const status = memory.frontmatter.status;
  if (status !== undefined && status !== "active") return false;
  if (memory.frontmatter.archivedAt !== undefined) return false;
  const pathRel = toMemoryPathRel(memoryDir, memory.path);
  if (isArchivedMemoryPath(memory.path) || isArchivedMemoryPath(pathRel)) return false;
  return inferMemoryStatus(memory.frontmatter, pathRel) === "active";
}

function resolvePatterns(
  untrustedOrigins: readonly string[] | undefined,
  includeUnknownOrigins: boolean
): readonly string[] {
  const base = untrustedOrigins ?? DEFAULT_UNTRUSTED_SOURCE_ORIGINS;
  if (!includeUnknownOrigins || base.includes("unknown")) return base;
  return [...base, "unknown"];
}

function matchFor(
  memory: MemoryFile,
  memoryDir: string,
  patterns: readonly string[]
): UntrustedSourceQuarantineMatch | null {
  if (!isActive(memory, memoryDir)) return null;
  const origin = parseOriginClass(memory.frontmatter.origin);
  if (!isUntrustedOrigin(origin, patterns)) return null;
  return {
    memoryId: memory.frontmatter.id,
    path: memory.path,
    origin,
    source: memory.frontmatter.source,
  };
}

async function readAll(storage: UntrustedSourceQuarantineStorage): Promise<MemoryFile[]> {
  const hot = await storage.readAllMemories();
  const cold = storage.readAllColdMemories ? await storage.readAllColdMemories() : [];
  return [...hot, ...cold];
}

/**
 * Scan the store and (with `write: true`) quarantine every active memory
 * whose stamped origin is untrusted-source. Default is a dry-run report.
 */
export async function sweepUntrustedSourceMemories(options: {
  memoryDir: string;
  storage: UntrustedSourceQuarantineStorage;
  untrustedOrigins?: readonly string[];
  includeUnknownOrigins?: boolean;
  write?: boolean;
  now?: Date;
}): Promise<UntrustedSourceQuarantineReport> {
  const patterns = resolvePatterns(options.untrustedOrigins, options.includeUnknownOrigins === true);
  const all = await readAll(options.storage);
  const active = all.filter((memory) => isActive(memory, options.memoryDir));
  const matches = active
    .map((memory) => matchFor(memory, options.memoryDir, patterns))
    .filter((match): match is UntrustedSourceQuarantineMatch => match !== null);

  const quarantinedMemoryIds: string[] = [];
  if (options.write === true) {
    const now = (options.now ?? new Date()).toISOString();
    for (const stale of all) {
      const match = matchFor(stale, options.memoryDir, patterns);
      if (!match) continue;
      // Re-read the live record: the scan snapshot can be stale and a blind
      // rewrite would drop intermediate gateway writes (#1955 review pattern).
      const memory = await options.storage.readMemoryByPath(stale.path);
      if (!memory || !isActive(memory, options.memoryDir)) continue;
      if (!isUntrustedOrigin(parseOriginClass(memory.frontmatter.origin), patterns)) continue;
      const tags = [...new Set([...(memory.frontmatter.tags ?? []), UNTRUSTED_SOURCE_QUARANTINE_TAG])];
      const changed = await options.storage.writeMemoryFrontmatterIfUnchanged(
        memory,
        {
          status: "quarantined",
          tags,
          updated: now,
        },
        {
          actor: "cli.security.quarantine-untrusted",
          reasonCode: "untrusted-source-provenance",
          ruleVersion: UNTRUSTED_SOURCE_QUARANTINE_RULE_VERSION,
        }
      );
      if (changed) quarantinedMemoryIds.push(memory.frontmatter.id);
    }
  }

  return {
    scannedMemories: all.length,
    activeMemories: active.length,
    untrustedMatches: matches.length,
    matches,
    quarantinedMemoryIds,
    healedMemoryIds: [],
    skippedUnfencedMemoryIds: [],
    dryRun: options.write !== true,
  };
}

export interface UntrustedSourceHealRecallFence {
  /** Resolved `originAuthorityEnabled` — when false recall fences nothing. */
  enabled: boolean;
  /** Resolved recall `untrustedOrigins` patterns (exact or `prefix:*`). */
  untrustedOrigins: readonly string[];
}

/**
 * Restore memories the sweep tagged. Only rows carrying
 * UNTRUSTED_SOURCE_QUARANTINE_TAG and still `status: quarantined` are
 * eligible — operator-quarantined or injection-screen rows are untouched,
 * because the disposition paths strip the sweep marker when they write a
 * status (`withoutUntrustedSourceQuarantineTag`).
 * `memoryIds` optionally narrows the heal to a subset.
 *
 * `recallFence` is the resolved recall fence configuration. With authority
 * enabled, a tagged row whose origin the recall `untrustedOrigins` list does
 * not cover is NOT restored — it would re-enter recall unfenced, breaking
 * the quarantine promise — and is reported under
 * `skippedUnfencedMemoryIds`. With authority disabled recall fences no
 * origin, so every tagged row restores.
 */
export async function healUntrustedSourceQuarantine(options: {
  memoryDir: string;
  storage: UntrustedSourceQuarantineStorage;
  memoryIds?: readonly string[];
  recallFence: UntrustedSourceHealRecallFence;
  write?: boolean;
  now?: Date;
}): Promise<UntrustedSourceQuarantineReport> {
  const wanted = options.memoryIds ? new Set(options.memoryIds) : null;
  const all = await readAll(options.storage);
  const tagged = all.filter((memory) => {
    if (wanted && !wanted.has(memory.frontmatter.id)) return false;
    if (memory.frontmatter.status !== "quarantined") return false;
    return (memory.frontmatter.tags ?? []).includes(UNTRUSTED_SOURCE_QUARANTINE_TAG);
  });
  const fence = options.recallFence;
  const restorable = fence.enabled
    ? tagged.filter((memory) =>
        isUntrustedOrigin(parseOriginClass(memory.frontmatter.origin), fence.untrustedOrigins))
    : tagged;
  const restorableSet = new Set(restorable);
  const skippedUnfencedMemoryIds = tagged
    .filter((memory) => !restorableSet.has(memory))
    .map((memory) => memory.frontmatter.id);
  const candidates = restorable;

  const healedMemoryIds: string[] = [];
  if (options.write === true) {
    const now = (options.now ?? new Date()).toISOString();
    for (const stale of candidates) {
      const memory = await options.storage.readMemoryByPath(stale.path);
      if (!memory) continue;
      if (memory.frontmatter.status !== "quarantined") continue;
      const tags = (memory.frontmatter.tags ?? []).filter((tag) => tag !== UNTRUSTED_SOURCE_QUARANTINE_TAG);
      if (!(memory.frontmatter.tags ?? []).includes(UNTRUSTED_SOURCE_QUARANTINE_TAG)) continue;
      const changed = await options.storage.writeMemoryFrontmatterIfUnchanged(
        memory,
        {
          status: "active",
          tags,
          updated: now,
        },
        {
          actor: "cli.security.heal-untrusted-quarantine",
          reasonCode: "untrusted-source-heal",
          ruleVersion: UNTRUSTED_SOURCE_QUARANTINE_RULE_VERSION,
        }
      );
      if (changed) healedMemoryIds.push(memory.frontmatter.id);
    }
  }

  const activeCount = all.filter((memory) => isActive(memory, options.memoryDir)).length;
  return {
    scannedMemories: all.length,
    activeMemories: activeCount,
    untrustedMatches: candidates.length,
    matches: candidates.map((memory) => ({
      memoryId: memory.frontmatter.id,
      path: memory.path,
      origin: parseOriginClass(memory.frontmatter.origin),
      source: memory.frontmatter.source,
    })),
    quarantinedMemoryIds: [],
    healedMemoryIds,
    skippedUnfencedMemoryIds,
    dryRun: options.write !== true,
  };
}

export function formatUntrustedSourceQuarantineReport(
  report: UntrustedSourceQuarantineReport,
  operation: "quarantine" | "heal" = "quarantine"
): string {
  const verb = operation === "heal" ? "heal" : "quarantine";
  const lines = [
    report.dryRun
      ? `Untrusted-source ${verb} scan (dry run)`
      : `Untrusted-source ${verb} applied`,
    `Scanned: ${report.scannedMemories} total, ${report.activeMemories} active`,
    `${operation === "heal" ? "Sweep-tagged quarantine candidates" : "Untrusted-source matches"}: ${report.untrustedMatches}`,
    `Quarantined: ${report.quarantinedMemoryIds.length}`,
    `Healed: ${report.healedMemoryIds.length}`,
  ];
  if (operation === "heal" && report.skippedUnfencedMemoryIds.length > 0) {
    lines.push(`Skipped (origin not fenced at recall): ${report.skippedUnfencedMemoryIds.length}`);
  }
  lines.push("", "MEMORY ID                 ORIGIN                SOURCE               PATH");
  if (report.matches.length === 0) {
    lines.push("(none)");
  } else {
    for (const match of report.matches) {
      lines.push(
        [
          match.memoryId.slice(0, 23).padEnd(24),
          match.origin.slice(0, 19).padEnd(20),
          match.source.slice(0, 19).padEnd(20),
          match.path,
        ].join(" ")
      );
    }
  }
  if (report.dryRun && report.untrustedMatches > 0) {
    lines.push(
      "",
      operation === "heal"
        ? "Dry run only — re-run with --write to restore these memories to active."
        : "Dry run only — re-run with --write to quarantine these memories."
    );
  }
  return lines.join("\n");
}
