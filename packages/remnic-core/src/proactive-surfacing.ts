import { resolveCreationMemoryCapabilities } from "./capabilities.js";
import { log } from "./logger.js";
import type { PluginConfig } from "./types.js";
/**
 * Proactive High-Signal Surfacing (Breakthrough #4).
 *
 * Surfaces ONLY the top 3 highest-signal items across:
 *   1. Real unresolved contradictions
 *   2. Active open commitments
 *   3. Genuinely unanswered recent questions (quarantining stale pre-tuning
 *      questions out of active surfacing with zero deletion)
 *
 * Pure ranking/formatting plus a bounded, fail-open collector for recall.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { listPairs } from "./contradiction/contradiction-review.js";
import { normalizeRecallTokens } from "./recall-tokenization.js";
import type { MemoryFile } from "./types.js";

export type ProactiveSignalKind = "contradiction" | "commitment" | "question";

export interface ProactiveSignalInput {
  id: string;
  kind: ProactiveSignalKind;
  text: string;
  /** Confidence or priority score in [0, 1]. */
  score?: number;
  context?: string;
  createdAt?: string;
}

export interface ProactiveSignalItem {
  id: string;
  kind: ProactiveSignalKind;
  text: string;
  priority: number;
  context?: string;
  createdAt?: string;
}

export interface SelectProactiveSignalsOptions {
  contradictions?: readonly ProactiveSignalInput[];
  commitments?: readonly ProactiveSignalInput[];
  questions?: readonly ProactiveSignalInput[];
  /** Maximum surfaced items across all categories. Default 3. */
  maxItems?: number;
  /** Maximum age in days for active questions (older questions are quarantined from surfacing, never deleted). Default 30. */
  maxQuestionAgeDays?: number;
  nowMs?: number;
}

export const DEFAULT_PROACTIVE_SURFACING_LIMIT = 3;
export const DEFAULT_MAX_QUESTION_AGE_DAYS = 30;
const MS_PER_DAY = 86_400_000;

const KIND_BASE_PRIORITY = {
  contradiction: 100,
  commitment: 80,
  question: 60,
} satisfies Record<ProactiveSignalKind, number>;

function cleanPreview(text: string, maxChars = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars
    ? `${collapsed.slice(0, maxChars - 1).trimEnd()}…`
    : collapsed;
}

function normalizedSignature(text: string): string {
  return normalizeRecallTokens(text).slice(0, 12).join(" ");
}

function isStaleQuestion(createdAt: string | undefined, maxAgeDays: number, nowMs: number): boolean {
  if (!createdAt || maxAgeDays <= 0) return false;
  const parsed = Date.parse(createdAt);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed > maxAgeDays * MS_PER_DAY;
}

function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function toRankedItems(
  inputs: readonly ProactiveSignalInput[] | undefined,
  kind: ProactiveSignalKind,
  maxQuestionAgeDays: number,
  nowMs: number,
): ProactiveSignalItem[] {
  if (!inputs || inputs.length === 0) return [];
  const items: ProactiveSignalItem[] = [];
  for (const entry of inputs) {
    const text = cleanPreview(entry.text);
    if (text.length < 8) continue;
    if (kind === "question" && isStaleQuestion(entry.createdAt, maxQuestionAgeDays, nowMs)) {
      continue;
    }
    const unitScore = clampUnit(entry.score, 0.75);
    const priority = Number((KIND_BASE_PRIORITY[kind] + unitScore * 20).toFixed(3));
    const item: ProactiveSignalItem = {
      id: entry.id,
      kind,
      text,
      priority,
    };
    if (entry.context) item.context = cleanPreview(entry.context, 100);
    if (entry.createdAt) item.createdAt = entry.createdAt;
    items.push(item);
  }
  return items;
}

/**
 * Select at most `maxItems` (default 3) high-signal proactive items across
 * contradictions, open commitments, and non-stale unanswered questions.
 */
export function selectTopProactiveSignals(
  options: SelectProactiveSignalsOptions,
): ProactiveSignalItem[] {
  const rawLimit = options.maxItems ?? DEFAULT_PROACTIVE_SURFACING_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.min(DEFAULT_PROACTIVE_SURFACING_LIMIT, Math.floor(rawLimit)))
    : DEFAULT_PROACTIVE_SURFACING_LIMIT;
  if (limit === 0) return [];

  const maxQuestionAgeDays = options.maxQuestionAgeDays ?? DEFAULT_MAX_QUESTION_AGE_DAYS;
  const nowMs = options.nowMs ?? Date.now();

  const pool = [
    ...toRankedItems(options.contradictions, "contradiction", maxQuestionAgeDays, nowMs),
    ...toRankedItems(options.commitments, "commitment", maxQuestionAgeDays, nowMs),
    ...toRankedItems(options.questions, "question", maxQuestionAgeDays, nowMs),
  ].sort(
    (a, b) =>
      b.priority - a.priority ||
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      a.id.localeCompare(b.id),
  );

  const selected: ProactiveSignalItem[] = [];
  const seenSignatures = new Set<string>();
  for (const item of pool) {
    const sig = normalizedSignature(item.text);
    if (sig && seenSignatures.has(sig)) continue;
    if (sig) seenSignatures.add(sig);
    selected.push(item);
    if (selected.length >= limit) break;
  }

  return selected;
}

export interface ProactiveQuestionRecord {
  id: string;
  question: string;
  context?: string;
  priority?: number;
  created?: string;
  resolved?: boolean;
}

export interface CollectProactiveSignalsInput {
  memoryDir: string;
  namespace?: string;
  memories?: readonly MemoryFile[];
  directCommitments?: readonly ProactiveSignalInput[];
  questions?: readonly ProactiveQuestionRecord[];
  maxItems?: number;
  maxQuestionAgeDays?: number;
  nowMs?: number;
}

/**
 * Collect top-3 proactive signals from live memory store state (fail-open).
 * Never deletes or mutates stored questions, commitments, or contradictions.
 */
export function collectProactiveSignals(
  input: CollectProactiveSignalsInput,
): ProactiveSignalItem[] {
  const contradictions: ProactiveSignalInput[] = [];
  try {
    const listed = listPairs(input.memoryDir, {
      filter: "unresolved",
      namespace: input.namespace,
    });
    for (const pair of listed.pairs) {
      if (pair.verdict !== "contradicts" && pair.verdict !== "needs-user") continue;
      contradictions.push({
        id: pair.pairId,
        kind: "contradiction",
        text: pair.rationale || `Conflicting memories ${pair.memoryIds[0]} vs ${pair.memoryIds[1]}`,
        score: pair.confidence,
        context: `${pair.memoryIds[0]} vs ${pair.memoryIds[1]}`,
        createdAt: pair.detectedAt,
      });
    }
  } catch {
    // Fail-open on review queue read error.
  }

  const commitments: ProactiveSignalInput[] = [...(input.directCommitments ?? [])];
  if (input.memories) {
    for (const mem of input.memories) {
      if (mem.frontmatter.category !== "commitment") continue;
      if (mem.frontmatter.status && mem.frontmatter.status !== "active") continue;
      commitments.push({
        id: mem.frontmatter.id,
        kind: "commitment",
        text: mem.content,
        score: mem.frontmatter.confidence,
        createdAt: mem.frontmatter.updated || mem.frontmatter.created,
      });
    }
  }

  const questions: ProactiveSignalInput[] = [];
  if (input.questions) {
    for (const q of input.questions) {
      if (q.resolved === true) continue;
      questions.push({
        id: q.id,
        kind: "question",
        text: q.question,
        score: q.priority,
        context: q.context,
        createdAt: q.created,
      });
    }
  }

  return selectTopProactiveSignals({
    contradictions,
    commitments,
    questions,
    maxItems: input.maxItems,
    maxQuestionAgeDays: input.maxQuestionAgeDays,
    nowMs: input.nowMs,
  });
}

/**
 * Format the top proactive signals into a compact markdown recall section.
 */
export function formatProactiveSignalsSection(
  items: readonly ProactiveSignalItem[],
): string | null {
  if (items.length === 0) return null;
  const lines = ["## Proactive Signals"];
  for (const item of items) {
    const suffix = item.context ? ` _(${item.context})_` : "";
    lines.push(`- **[${item.kind}]** ${item.text}${suffix}`);
  }
  return lines.join("\n");
}


const COMMITMENTS_CACHE_TTL_MS = 60_000;
const MAX_COMMITMENT_FILES = 32;
const DEFAULT_PROACTIVE_MAX_WAIT_MS = 150;

interface CachedCommitments {
  fetchedAtMs: number;
  items: ProactiveSignalInput[];
}

const commitmentsCache = new Map<string, CachedCommitments>();

export function clearProactiveCommitmentsCacheForTest(): void {
  commitmentsCache.clear();
}

function parseSimpleCommitmentMarkdown(fileName: string, raw: string): ProactiveSignalInput | null {
  const fmEnd = raw.startsWith("---\n") ? raw.indexOf("\n---\n", 4) : -1;
  const fmText = fmEnd > 0 ? raw.slice(4, fmEnd) : "";
  const body = (fmEnd > 0 ? raw.slice(fmEnd + 5) : raw).trim();
  if (!body) return null;

  let id = fileName.replace(/\.md$/i, "");
  let status = "active";
  let confidence = 0.85;
  let createdAt: string | undefined;

  for (const line of fmText.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
    if (!val) continue;
    if (key === "id") id = val;
    else if (key === "status") status = val.toLowerCase();
    else if (key === "confidence") {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) confidence = parsed;
    } else if (key === "updated" || (key === "created" && !createdAt)) {
      createdAt = val;
    }
  }
  if (status !== "active") return null;
  return {
    id,
    kind: "commitment",
    text: body,
    score: confidence,
    createdAt,
  };
}

/**
 * Fast bounded reader for active commitments directly from `<memoryDir>/commitments/`
 * (newest date directories first, capped at 32 files, 60s TTL cache). Avoids
 * full-corpus `readAllMemories()` scans on 100k+ memory stores during recall.
 */
export async function readRecentCommitmentsFromDir(
  memoryDir: string,
  nowMs: number = Date.now(),
): Promise<ProactiveSignalInput[]> {
  const cached = commitmentsCache.get(memoryDir);
  if (cached && nowMs - cached.fetchedAtMs < COMMITMENTS_CACHE_TTL_MS) {
    return cached.items;
  }

  const commitmentsRoot = path.join(memoryDir, "commitments");
  try {
    const rootStat = await stat(commitmentsRoot);
    if (!rootStat.isDirectory()) return [];
  } catch {
    commitmentsCache.set(memoryDir, { fetchedAtMs: nowMs, items: [] });
    return [];
  }

  const items: ProactiveSignalInput[] = [];
  const entries = await readdir(commitmentsRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  const topFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));

  const candidatePaths: Array<{ name: string; fullPath: string }> = [];
  for (const dirName of dirs) {
    if (candidatePaths.length >= MAX_COMMITMENT_FILES) break;
    const subDir = path.join(commitmentsRoot, dirName);
    const subFiles = await readdir(subDir).catch(() => []);
    const mdFiles = subFiles.filter((f) => f.endsWith(".md")).sort((a, b) => b.localeCompare(a));
    for (const f of mdFiles) {
      candidatePaths.push({ name: f, fullPath: path.join(subDir, f) });
      if (candidatePaths.length >= MAX_COMMITMENT_FILES) break;
    }
  }
  for (const f of topFiles) {
    if (candidatePaths.length >= MAX_COMMITMENT_FILES) break;
    candidatePaths.push({ name: f, fullPath: path.join(commitmentsRoot, f) });
  }

  const raws = await Promise.all(
    candidatePaths.map(async (c) => {
      const content = await readFile(c.fullPath, "utf8").catch(() => "");
      return content ? parseSimpleCommitmentMarkdown(c.name, content) : null;
    }),
  );
  for (const parsed of raws) {
    if (parsed) items.push(parsed);
  }

  commitmentsCache.set(memoryDir, { fetchedAtMs: nowMs, items });
  return items;
}

export interface MaybeBuildProactiveSignalsOptions {
  asOfMs?: number;
  enabled: boolean;
  config: PluginConfig;
  memoryDir: string;
  namespace?: string;
  readAllMemories?: () => Promise<MemoryFile[]>;
  readQuestions?: () => Promise<ProactiveQuestionRecord[]>;
  maxWaitMs?: number;
}

export async function maybeBuildProactiveSignalsSection(
  options: MaybeBuildProactiveSignalsOptions,
): Promise<string | null> {
  if (!options.enabled || (options.asOfMs !== undefined && Number.isFinite(options.asOfMs))) {
    return null;
  }
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_PROACTIVE_MAX_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async (): Promise<string | null> => {
      const caps = resolveCreationMemoryCapabilities(options.config);
      let commitmentMemories: readonly MemoryFile[] | undefined;
      let directCommitments: readonly ProactiveSignalInput[] | undefined;
      if (caps.commitmentLedger) {
        if (options.readAllMemories) {
          commitmentMemories = await options.readAllMemories().catch(() => []);
        } else {
          directCommitments = await readRecentCommitmentsFromDir(options.memoryDir).catch(() => []);
        }
      }
      const questionCandidates = options.readQuestions
        ? await options.readQuestions().catch(() => [])
        : [];
      const signals = collectProactiveSignals({
        memoryDir: options.memoryDir,
        namespace: options.namespace,
        memories: commitmentMemories,
        directCommitments,
        questions: questionCandidates,
        maxItems: DEFAULT_PROACTIVE_SURFACING_LIMIT,
      });
      return formatProactiveSignalsSection(signals);
    })();

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(10, maxWaitMs));
      timer.unref?.();
    });
    return await Promise.race([work, timeoutPromise]);
  } catch (err) {
    log.debug(`recall: proactive signals surfacing failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
