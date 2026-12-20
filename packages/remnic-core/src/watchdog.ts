/**
 * Standing Obligation & Staleness Watchdog.
 *
 * Rules persist in `<memoryDir>/identity/standing-watchdog.md`, a sibling
 * markdown register of `improvement-loops.md` (same `## <id>` + `key: value`
 * section format), and gate on the same `identityContinuityEnabled` flag as
 * the rest of the continuity family. Evaluation is a cheap fs pass — stat
 * for `mtime` rules, one bounded read for `growth` (row-count delta) rules —
 * run at briefing/scan time; nothing here touches the recall path.
 */

import path from "node:path";
import { stat, readFile } from "node:fs/promises";
import { isErrnoCode } from "./utils/errno.js";
import type { StorageManager } from "./storage.js";
import type {
  WatchdogFinding,
  WatchdogReport,
  WatchdogRule,
  WatchdogRuleKind,
  WatchdogRuleStatus,
  WatchdogRuleUpsertInput,
} from "./types-watchdog.js";

export const WATCHDOG_HEADER = "# Standing Obligations & Staleness Watchdog";

/** Row-count reads stop here; a bigger target reports `unreadable` instead of OOMing a scan. */
export const WATCHDOG_MAX_SCAN_BYTES = 16 * 1024 * 1024;

type MarkdownSection = { title: string; body: string };

function asWatchdogKind(value: string | undefined): WatchdogRuleKind | undefined {
  return value === "mtime" || value === "growth" ? value : undefined;
}

function asWatchdogStatus(value: string | undefined): WatchdogRuleStatus | undefined {
  return value === "active" || value === "paused" || value === "retired" ? value : undefined;
}

function normalizeField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed.replace(/\s+/g, " ");
}

function isValidIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export function splitWatchdogMarkdown(raw: string | null) {
  const text = (raw ?? "").replace(/\r/g, "");
  const lines = text.split("\n");
  const headerLines: string[] = [];
  const sections: MarkdownSection[] = [];
  let current: MarkdownSection | null = null;

  for (const line of lines) {
    const sectionMatch = line.match(/^##\s(.+)$/);
    if (sectionMatch) {
      if (current) sections.push({ title: current.title, body: current.body.trimEnd() });
      current = { title: sectionMatch[1].trim(), body: "" };
      continue;
    }
    if (!current) {
      headerLines.push(line);
      continue;
    }
    current.body += current.body.length > 0 ? `\n${line}` : line;
  }
  if (current) sections.push({ title: current.title, body: current.body.trimEnd() });

  const headerRaw = headerLines.join("\n").trim();
  return { header: headerRaw.length > 0 ? headerRaw : WATCHDOG_HEADER, sections };
}

export function joinWatchdogMarkdown(header: string, sections: MarkdownSection[]): string {
  const lines: string[] = [header.trim(), ""];
  for (const section of sections) {
    lines.push(`## ${section.title}`);
    if (section.body.trim().length > 0) lines.push(section.body.trimEnd());
    lines.push("");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function normalizeWatchdogRule(
  input: WatchdogRuleUpsertInput | WatchdogRule,
): WatchdogRule | null {
  const id = normalizeField(input.id);
  const kind = asWatchdogKind(normalizeField(input.kind));
  const target = normalizeField(input.target);
  const status = asWatchdogStatus(normalizeField(input.status));
  const note = normalizeField(input.note);
  const maxAgeHours = input.maxAgeHours;

  if (!id || !kind || !target || !status) return null;
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) return null;
  if (target.includes("\0")) return null;

  const rule: WatchdogRule = { id, kind, target, maxAgeHours, status };
  if (note) rule.note = note;

  if ("lastCount" in input && input.lastCount !== undefined && Number.isFinite(input.lastCount) && input.lastCount >= 0) {
    rule.lastCount = Math.floor(input.lastCount);
  }
  if ("lastCountAt" in input && input.lastCountAt !== undefined && isValidIso(input.lastCountAt)) {
    rule.lastCountAt = input.lastCountAt;
  }
  return rule;
}

function parseRuleFromSection(section: MarkdownSection): WatchdogRule | null {
  const fields: Record<string, string> = {};
  for (const line of section.body.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) continue;
    const value = line.slice(colon + 1).trim();
    if (value.length === 0) continue;
    fields[key] = value;
  }
  const lastCount = fields.lastCount === undefined ? undefined : Number.parseInt(fields.lastCount, 10);
  return normalizeWatchdogRule(
    {
      id: section.title,
      kind: fields.kind ?? "",
      target: fields.target ?? "",
      maxAgeHours: fields.maxAgeHours === undefined ? Number.NaN : Number.parseFloat(fields.maxAgeHours),
      note: fields.note,
      status: fields.status ?? "active",
      lastCount: lastCount === undefined || !Number.isFinite(lastCount) || lastCount < 0 ? undefined : lastCount,
      lastCountAt: fields.lastCountAt,
    },
  );
}

function serializeRuleSection(rule: WatchdogRule): string {
  const lines = [
    `## ${rule.id}`,
    `kind: ${rule.kind}`,
    `target: ${rule.target}`,
    `maxAgeHours: ${rule.maxAgeHours}`,
    `status: ${rule.status}`,
  ];
  if (rule.note) lines.push(`note: ${rule.note}`);
  if (rule.lastCount !== undefined) lines.push(`lastCount: ${rule.lastCount}`);
  if (rule.lastCountAt) lines.push(`lastCountAt: ${rule.lastCountAt}`);
  return lines.join("\n");
}

export function parseStandingWatchdogRegister(raw: string): WatchdogRule[] {
  return splitWatchdogMarkdown(raw).sections
    .map((section) => parseRuleFromSection(section))
    .filter((rule): rule is WatchdogRule => rule !== null);
}

export function upsertWatchdogRuleInMarkdown(
  raw: string | null,
  input: WatchdogRuleUpsertInput,
  nowIso: string,
) {
  const normalized = normalizeWatchdogRule({ ...input, status: input.status ?? "active" });
  if (!normalized) throw new Error("Invalid watchdog rule input");

  const parsed = splitWatchdogMarkdown(raw);
  // Keep baseline fields when an upsert rewrites an existing rule — the
  // operator edits id/kind/target/window, the evaluator owns lastCount*.
  const previous = parsed.sections
    .filter((section) => normalizeField(section.title) === normalized.id)
    .map((section) => parseRuleFromSection(section))[0];
  if (previous?.kind === "growth" && normalized.kind === "growth") {
    if (normalized.lastCount === undefined && previous.lastCount !== undefined) {
      normalized.lastCount = previous.lastCount;
      normalized.lastCountAt = previous.lastCountAt;
    }
  } else {
    delete normalized.lastCount;
    delete normalized.lastCountAt;
  }
  // Upserts are where baselines get established — a growth count arriving
  // without a timestamp is stamped here; parsing never fabricates one, so a
  // stored rule missing lastCountAt re-baselines on the next scan instead of
  // silently resetting its stall clock on every read.
  if (normalized.kind === "growth" && normalized.lastCount !== undefined && normalized.lastCountAt === undefined) {
    normalized.lastCountAt = nowIso;
  }

  let replaced = false;
  const body = serializeRuleSection(normalized).split("\n").slice(1).join("\n");
  const nextSections = parsed.sections.map((section) => {
    if (normalizeField(section.title) !== normalized.id) return section;
    replaced = true;
    return { title: normalized.id, body };
  });
  if (!replaced) nextSections.push({ title: normalized.id, body });

  return { markdown: joinWatchdogMarkdown(parsed.header, nextSections), rule: normalized };
}

/**
 * Write a fresh growth baseline back into the register. Returns the new
 * markdown, or null when no active rule matched the id.
 */
export function recordWatchdogBaselineInMarkdown(
  raw: string | null,
  id: string,
  lastCount: number,
  lastCountAt: string,
): string | null {
  const parsed = splitWatchdogMarkdown(raw);
  let touched = false;
  const nextSections = parsed.sections.map((section) => {
    // Parse/upsert normalize section titles via normalizeField (collapses
    // whitespace); the baseline write must compare the same way or a
    // hand-formatted heading silently drops the update.
    if (normalizeField(section.title) !== normalizeField(id)) return section;
    const rule = parseRuleFromSection(section);
    if (!rule || rule.kind !== "growth") return section;
    touched = true;
    return { title: rule.id, body: serializeRuleSection({ ...rule, lastCount, lastCountAt }).split("\n").slice(1).join("\n") };
  });
  if (!touched) return null;
  return joinWatchdogMarkdown(parsed.header, nextSections);
}

export function resolveWatchdogTarget(target: string, memoryDir: string): string {
  return path.isAbsolute(target) ? target : path.join(memoryDir, target);
}

export interface WatchdogEvalDeps {
  now?: Date;
  memoryDir: string;
  statFile?: (filePath: string) => Promise<{ mtimeMs: number; size: number; isFile(): boolean }>;
  readFileBytes?: (filePath: string) => Promise<Buffer>;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1;
  return text.endsWith("\n") ? count : count + 1;
}

export interface WatchdogEvalResult {
  report: WatchdogReport;
  /** Rules whose growth baseline moved — caller writes them back via the store. */
  baselineUpdates: Array<{ id: string; lastCount: number; lastCountAt: string }>;
}

export async function evaluateWatchdogRules(
  rules: WatchdogRule[],
  deps: WatchdogEvalDeps,
): Promise<WatchdogEvalResult> {
  const now = deps.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const statFile = deps.statFile ?? stat;
  const readFileBytes = deps.readFileBytes ?? readFile;
  const findings: WatchdogFinding[] = [];
  const baselineUpdates: WatchdogEvalResult["baselineUpdates"] = [];
  let rulesChecked = 0;

  for (const rule of rules) {
    if (rule.status !== "active") continue;
    rulesChecked += 1;
    const filePath = resolveWatchdogTarget(rule.target, deps.memoryDir);
    const label = rule.note ? `${rule.note} (${rule.id})` : rule.id;
    let info;
    try {
      info = await statFile(filePath);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "missing", detail: `${label}: target not found` });
        continue;
      }
      findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "unreadable", detail: `${label}: stat failed (${String(err)})` });
      continue;
    }
    if (!info.isFile()) {
      findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "unreadable", detail: `${label}: target is not a file` });
      continue;
    }

    const windowMs = rule.maxAgeHours * 3600_000;
    if (rule.kind === "mtime") {
      const ageMs = nowMs - info.mtimeMs;
      if (ageMs > windowMs) {
        findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "mtime-overdue", detail: `${label}: mtime ${(ageMs / 3600_000).toFixed(1)}h ago exceeds ${rule.maxAgeHours}h window` });
      }
      continue;
    }

    // growth: row-count delta since the last recorded baseline.
    if (info.size > WATCHDOG_MAX_SCAN_BYTES) {
      findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "unreadable", detail: `${label}: exceeds ${WATCHDOG_MAX_SCAN_BYTES}B scan cap` });
      continue;
    }
    let count;
    try {
      count = countLines((await readFileBytes(filePath)).toString("utf8"));
    } catch (err) {
      findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "unreadable", detail: `${label}: read failed (${String(err)})` });
      continue;
    }
    if (rule.lastCount === undefined || rule.lastCountAt === undefined || !isValidIso(rule.lastCountAt)) {
      baselineUpdates.push({ id: rule.id, lastCount: count, lastCountAt: nowIso });
      continue;
    }
    // Any count move re-baselines: growth means new rows, and a shrink
    // (log rotation, truncation, atomic rewrite) means the old high-water
    // mark no longer describes the file. Treating a shrink as "unchanged"
    // would report growth-stalled on every scan until the file regrows
    // past the stale count.
    if (count !== rule.lastCount) {
      baselineUpdates.push({ id: rule.id, lastCount: count, lastCountAt: nowIso });
      continue;
    }
    const sinceMs = nowMs - Date.parse(rule.lastCountAt);
    if (sinceMs > windowMs) {
      findings.push({ ruleId: rule.id, kind: rule.kind, target: rule.target, reason: "growth-stalled", detail: `${label}: ${count} rows unchanged for ${(sinceMs / 3600_000).toFixed(1)}h, exceeds ${rule.maxAgeHours}h window` });
    }
  }

  return { report: { generatedAt: nowIso, rulesChecked, findings }, baselineUpdates };
}

/**
 * Bind a continuity store to `storage` and run the full scan: evaluate every
 * active rule, then write growth baselines forward so the same rows do not
 * count as "new" forever (mirrors coding-delta's last-seen-head marker).
 * `identityContinuityEnabled` gating stays with the caller.
 */
export async function runStandingWatchdogScan(storage: StorageManager): Promise<WatchdogReport> {
  // Dynamic import: identity-continuity-store imports this module for the
  // register parser, so a static edge back would close an import cycle.
  const { bindIdentityContinuityStore } = await import("./storage/identity-continuity-store.js");
  const store = bindIdentityContinuityStore(storage);
  const { report, baselineUpdates } = await evaluateWatchdogRules(
    await store.readStandingWatchdogRegister(),
    { memoryDir: storage.dir },
  );
  for (const update of baselineUpdates) {
    await store.updateStandingWatchdogBaseline(update.id, update.lastCount, update.lastCountAt);
  }
  return report;
}

/** Upsert a rule into the register bound to `storage`. Gating stays with the caller. */
export async function upsertStandingWatchdogRuleForStorage(
  storage: StorageManager,
  input: WatchdogRuleUpsertInput,
): Promise<WatchdogRule> {
  const { bindIdentityContinuityStore } = await import("./storage/identity-continuity-store.js");
  return bindIdentityContinuityStore(storage).upsertStandingWatchdogRule(input);
}

export function renderWatchdogMarkdownSection(report: WatchdogReport): string {
  if (report.findings.length === 0) {
    return report.rulesChecked > 0 ? `## Watchdog\nAll ${report.rulesChecked} standing checks fresh.` : "";
  }
  const lines = report.findings.map((f) => `- **${f.reason}** — ${f.detail}`);
  return `## Watchdog — ${report.findings.length} overdue\n${lines.join("\n")}`;
}
