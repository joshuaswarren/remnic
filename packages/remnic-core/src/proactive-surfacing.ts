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

import { constants as fsConstants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { listPairs, listPairsAsync } from "./contradiction/contradiction-review.js";
import { parseFrontmatterFields, splitMarkdownFrontmatter } from "./review/frontmatter.js";
import { getCategoryDir } from "./utils/category-dir.js";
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
  preloadedContradictions?: readonly ProactiveSignalInput[];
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
  const contradictions: ProactiveSignalInput[] = input.preloadedContradictions
    ? [...input.preloadedContradictions]
    : [];
  if (!input.preloadedContradictions) {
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
const MAX_COMMITMENT_FILES_SCANNED = 96;
const MAX_COMMITMENT_DIRS_SCANNED = 64;
const MAX_COMMITMENT_DIR_ENTRIES_INSPECTED = 2048;
const MAX_ACTIVE_COMMITMENTS = 16;
const MAX_COMMITMENT_CACHE_ENTRIES = 64;
const DEFAULT_PROACTIVE_MAX_WAIT_MS = 150;

interface CachedCommitments {
  version: number | undefined;
  fetchedAtMs: number;
  items: ProactiveSignalInput[];
}

interface InFlightCommitments {
  mapKey: string;
  version: number | undefined;
  canShareCache: boolean;
  items: ProactiveSignalInput[];
  listeners: Set<(item: ProactiveSignalInput) => void>;
  completionListeners: Set<(items: ProactiveSignalInput[]) => void>;
  settled: boolean;
  failed: boolean;
  result: ProactiveSignalInput[];
}

interface InFlightQuestionRead {
  version: number | undefined;
  completionListeners: Set<(questions: readonly ProactiveQuestionRecord[]) => void>;
  settled: boolean;
  failed: boolean;
  result: readonly ProactiveQuestionRecord[];
}

const commitmentsCache = new Map<string, CachedCommitments>();
const inFlightCommitments = new Map<string, InFlightCommitments>();
const inFlightQuestionReads = new Map<string, InFlightQuestionRead>();

function setBoundedCommitmentsCache(dir: string, entry: CachedCommitments): void {
  if (commitmentsCache.has(dir)) {
    commitmentsCache.delete(dir);
  } else if (commitmentsCache.size >= MAX_COMMITMENT_CACHE_ENTRIES) {
    const oldestKey = commitmentsCache.keys().next().value;
    if (oldestKey !== undefined) commitmentsCache.delete(oldestKey);
  }
  commitmentsCache.set(dir, entry);
}

export function clearProactiveCommitmentsCacheForTest(): void {
  commitmentsCache.clear();
  inFlightCommitments.clear();
  inFlightQuestionReads.clear();
  proactiveSectionCache.clear();
  proactiveSectionInflight.clear();
  proactiveSectionRefreshes.clear();
}

function unquoteYamlScalar(raw: string | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^["']|["']$/g, "");
}

function parseCommitmentMarkdown(fileName: string, raw: string): ProactiveSignalInput | null {
  // Normalize CRLF -> LF so Windows/CRLF files parse identically to StorageManager.
  // Require valid YAML frontmatter so encrypted secure-store blobs or raw binary
  // artifacts are never mistaken for plaintext commitment text.
  const normalized = raw.replace(/\r\n/g, "\n");
  const split = splitMarkdownFrontmatter(normalized);
  if (!split) return null;
  const body = split.body.trim();
  if (!body) return null;

  const fields = parseFrontmatterFields(normalized);
  const category = unquoteYamlScalar(fields.category);
  if (category !== "commitment") return null;
  const status = unquoteYamlScalar(fields.status).toLowerCase();
  if (status && status !== "active") return null;

  const id = unquoteYamlScalar(fields.id) || fileName.replace(/\.md$/i, "");
  const rawConf = unquoteYamlScalar(fields.confidence);
  const parsedConf = rawConf.length > 0 ? Number(rawConf) : Number.NaN;
  const confidence = Number.isFinite(parsedConf) ? parsedConf : 0.85;
  const createdAt = unquoteYamlScalar(fields.updated) || unquoteYamlScalar(fields.created) || undefined;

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
 * (canonical directory per `utils/category-dir.ts`), scanning newest date directories
 * first until `MAX_ACTIVE_COMMITMENTS` active items are found (bounded at
 * `MAX_COMMITMENT_FILES_SCANNED` files) with corpus-version-keyed caching,
 * single-flight dedup, path containment, and AbortSignal cancellation.
 */
function waitForCommitmentFlightSettlement(
  flight: InFlightCommitments,
  signal?: AbortSignal,
): Promise<boolean> {
  if (flight.settled) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      flight.completionListeners.delete(onDone);
    };
    const onDone = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    flight.completionListeners.add(onDone);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function awaitFlightWithCallerSignal(
  flight: InFlightCommitments,
  signal?: AbortSignal,
): Promise<ProactiveSignalInput[]> {
  if (flight.settled) return Promise.resolve([...flight.result]);
  if (signal?.aborted) return Promise.resolve([...flight.items]);
  return new Promise<ProactiveSignalInput[]>((resolve) => {
    const onDone = (items: ProactiveSignalInput[]) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      flight.completionListeners.delete(onDone);
      resolve([...items]);
    };
    const onAbort = () => {
      flight.completionListeners.delete(onDone);
      resolve([...flight.items]);
    };
    flight.completionListeners.add(onDone);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function hasEnoentErrorCode(err: NodeJS.ErrnoException): boolean {
  return err.code === "ENOENT";
}

function hasEloopErrorCode(err: NodeJS.ErrnoException): boolean {
  return err.code === "ELOOP";
}

/**
 * Open and read a regular file strictly inside `rootPrefix` without following
 * symlinks, binding the opened file descriptor's `(dev, ino)` identity to a
 * post-open `realpath` + `lstat` check inside `rootPrefix` so even a concurrent
 * ancestor-directory swap before `open()` cannot leak an outside file.
 */
export async function readContainedFileUtf8(
  containedPath: string,
  rootPrefix: string,
  hooks?: { beforeOpen?: () => Promise<void> | void },
): Promise<{ content: string; ioError: boolean }> {
  if (hooks?.beforeOpen) {
    await hooks.beforeOpen();
  }
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    const fh = await open(containedPath, flags);
    try {
      const openedStat = await fh.stat();
      if (!openedStat.isFile()) return { content: "", ioError: false };
      const realOpened = await realpath(containedPath);
      if (!realOpened.startsWith(rootPrefix)) return { content: "", ioError: false };
      const verifiedStat = await lstat(realOpened);
      if (
        verifiedStat.isSymbolicLink() ||
        !verifiedStat.isFile() ||
        verifiedStat.dev !== openedStat.dev ||
        verifiedStat.ino !== openedStat.ino
      ) {
        return { content: "", ioError: false };
      }
      const content = await fh.readFile({ encoding: "utf8" });
      return { content, ioError: false };
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (err instanceof Error && (hasEnoentErrorCode(err) || hasEloopErrorCode(err))) {
      return { content: "", ioError: false };
    }
    return { content: "", ioError: true };
  }
}

export async function readRecentCommitmentsFromDir(
  memoryDir: string,
  nowMs: number = Date.now(),
  signal?: AbortSignal,
  corpusVersion?: number,
  readMemoryByPath?: (filePath: string) => Promise<MemoryFile | null>,
  cacheKeyId?: string,
  cacheOptions?: {
    hotCacheEnabled?: boolean;
    hotCacheTtlMs?: number;
    getCacheKeyId?: () => string | undefined;
    onItem?: (item: ProactiveSignalInput) => void;
  },
): Promise<ProactiveSignalInput[]> {
  if (signal?.aborted) return [];
  const ttlMs = cacheOptions?.hotCacheTtlMs ?? COMMITMENTS_CACHE_TTL_MS;
  const hotCacheAllowed = (cacheOptions?.hotCacheEnabled ?? true) && ttlMs >= 0;
  // Keep raw filesystem reads strictly separate from storage-backed (potentially
  // encrypted) reads, and scope storage-backed entries to their encryption key id.
  // Plaintext stores pass "" from StorageManager.hotCacheKeyId(); undefined opts out.
  const canShareCache = hotCacheAllowed && (!readMemoryByPath || cacheKeyId !== undefined);
  const storeKey = path.resolve(memoryDir);
  const mapKey = readMemoryByPath
    ? `${memoryDir}::storage::${cacheKeyId === undefined ? "uncached" : (cacheKeyId || "plaintext")}`
    : `${memoryDir}::raw`;
  // Strictly bound outstanding filesystem scans to at most one per store directory.
  // Compatible callers share an in-flight scan; incompatible callers (hot cache disabled,
  // different key, or newer corpusVersion) wait abort-aware for settlement and retry so
  // valid commitments are never dropped while stalled scans never accumulate.
  while (true) {
    if (signal?.aborted) return [];
    if (canShareCache) {
      const cached = commitmentsCache.get(mapKey);
      if (
        cached &&
        cached.version === corpusVersion &&
        (ttlMs === 0 || nowMs - cached.fetchedAtMs < ttlMs)
      ) {
        if (cacheOptions?.onItem) {
          for (const item of cached.items) cacheOptions.onItem(item);
        }
        return cached.items;
      }
    }

    const existingFlight = inFlightCommitments.get(storeKey);
    if (!existingFlight) break;
    if (
      canShareCache &&
      existingFlight.canShareCache &&
      existingFlight.mapKey === mapKey &&
      existingFlight.version === corpusVersion
    ) {
      if (cacheOptions?.onItem) {
        for (const item of existingFlight.items) cacheOptions.onItem(item);
        existingFlight.listeners.add(cacheOptions.onItem);
      }
      const joined = await awaitFlightWithCallerSignal(existingFlight, signal).finally(() => {
        if (cacheOptions?.onItem) existingFlight.listeners.delete(cacheOptions.onItem);
      });
      // A scan that failed mid-flight must not serve its partial items as a
      // settled read — surface the failure so the caller never caches them.
      if (existingFlight.failed && !signal?.aborted) {
        throw new Error("commitment scan failed");
      }
      return joined;
    }
    const settled = await waitForCommitmentFlightSettlement(existingFlight, signal);
    if (!settled || signal?.aborted) return [];
  }

  const items: ProactiveSignalInput[] = [];
  const listeners = new Set<(item: ProactiveSignalInput) => void>();
  if (cacheOptions?.onItem) listeners.add(cacheOptions.onItem);
  const loadPromise = (async (): Promise<ProactiveSignalInput[]> => {
    let realMemoryDir: string;
    let realRoot: string;
    let hadIoError = false;
    try {
      realMemoryDir = await realpath(memoryDir);
      const expectedCommitmentsRoot = path.resolve(getCategoryDir(realMemoryDir, "commitment"));
      const rootStat = await lstat(expectedCommitmentsRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
      realRoot = await realpath(expectedCommitmentsRoot);
      if (realRoot !== expectedCommitmentsRoot) return [];
    } catch (err) {
      if (err instanceof Error && hasEnoentErrorCode(err) && canShareCache) {
        setBoundedCommitmentsCache(mapKey, { version: corpusVersion, fetchedAtMs: nowMs, items: [] });
      }
      return [];
    }
    const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;

    const insertNewestName = (bucket: string[], name: string, cap: number): void => {
      let pos = bucket.length;
      while (pos > 0 && name.localeCompare(bucket[pos - 1]!) > 0) {
        pos -= 1;
      }
      if (pos >= cap) return;
      bucket.splice(pos, 0, name);
      if (bucket.length > cap) bucket.pop();
    };

    const dirs: string[] = [];
    const topFiles: string[] = [];
    try {
      const rootHandle = await opendir(realRoot);
      let inspected = 0;
      for await (const e of rootHandle) {
        if (inspected >= MAX_COMMITMENT_DIR_ENTRIES_INSPECTED) break;
        inspected += 1;
        if (inspected % 64 === 0) {
          await new Promise<void>((r) => setImmediate(r));
        }
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          insertNewestName(dirs, e.name, MAX_COMMITMENT_DIRS_SCANNED);
        } else if (e.isFile() && e.name.endsWith(".md")) {
          insertNewestName(topFiles, e.name, MAX_COMMITMENT_FILES_SCANNED);
        }
      }
    } catch {
      return [];
    }

    const pushTopCommitment = (candidate: ProactiveSignalInput): void => {
      for (const listener of listeners) listener(candidate);
      if (items.length < MAX_ACTIVE_COMMITMENTS) {
        items.push(candidate);
        return;
      }
      let worstIdx = 0;
      for (let i = 1; i < items.length; i += 1) {
        if ((items[i]?.score ?? 0) < (items[worstIdx]?.score ?? 0)) {
          worstIdx = i;
        }
      }
      if ((candidate.score ?? 0) > (items[worstIdx]?.score ?? 0)) {
        items[worstIdx] = candidate;
      }
    };
    let scanned = 0;

    const scanFile = async (name: string, fullPath: string): Promise<void> => {
      if (scanned >= MAX_COMMITMENT_FILES_SCANNED) {
        return;
      }
      const resolved = path.resolve(fullPath);
      let realParent: string;
      try {
        realParent = await realpath(path.dirname(resolved));
      } catch (err) {
        if (!(err instanceof Error && hasEnoentErrorCode(err))) hadIoError = true;
        return;
      }
      if (realParent !== realRoot && !realParent.startsWith(rootPrefix)) return;
      const containedPath = path.join(realParent, path.basename(resolved));
      if (!containedPath.startsWith(rootPrefix)) return;
      scanned += 1;
      if (readMemoryByPath) {
        let mem: MemoryFile | null = null;
        try {
          const st = await lstat(containedPath);
          if (st.isSymbolicLink() || !st.isFile()) return;
          mem = await readMemoryByPath(containedPath);
        } catch (err) {
          if (!(err instanceof Error && hasEnoentErrorCode(err))) hadIoError = true;
          mem = null;
        }
        if (!mem) return;
        if (mem.frontmatter.category !== "commitment") return;
        const status = (mem.frontmatter.status ?? "").toLowerCase();
        if (status && status !== "active") return;
        const body = mem.content.trim();
        if (!body) return;
        const confidence =
          mem.frontmatter.confidence !== undefined && Number.isFinite(mem.frontmatter.confidence)
            ? mem.frontmatter.confidence
            : 0.85;
        pushTopCommitment({
          id: mem.frontmatter.id || name.replace(/\.md$/i, ""),
          kind: "commitment",
          text: body,
          score: confidence,
          createdAt: mem.frontmatter.updated || mem.frontmatter.created || undefined,
        });
        return;
      }
      const { content, ioError } = await readContainedFileUtf8(containedPath, rootPrefix);
      if (ioError) {
        hadIoError = true;
        return;
      }
      if (!content) return;
      const parsed = parseCommitmentMarkdown(name, content);
      if (parsed) pushTopCommitment(parsed);
    };

    let dirsVisited = 0;
    for (const dirName of dirs) {
      if (scanned >= MAX_COMMITMENT_FILES_SCANNED || dirsVisited >= MAX_COMMITMENT_DIRS_SCANNED) {
        break;
      }
      dirsVisited += 1;
      const subDir = path.resolve(realRoot, dirName);
      if (!subDir.startsWith(rootPrefix)) continue;
      let realSubDir: string;
      try {
        const subSt = await lstat(subDir);
        if (subSt.isSymbolicLink() || !subSt.isDirectory()) continue;
        realSubDir = await realpath(subDir);
      } catch (err) {
        if (!(err instanceof Error && hasEnoentErrorCode(err))) hadIoError = true;
        continue;
      }
      if (!realSubDir.startsWith(rootPrefix)) continue;
      const mdFiles: string[] = [];
      const remaining = MAX_COMMITMENT_FILES_SCANNED - scanned;
      try {
        const subHandle = await opendir(realSubDir);
        let subInspected = 0;
        for await (const e of subHandle) {
          if (subInspected >= MAX_COMMITMENT_DIR_ENTRIES_INSPECTED) break;
          subInspected += 1;
          if (subInspected % 64 === 0) {
            await new Promise<void>((r) => setImmediate(r));
          }
          if (e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".md")) {
            insertNewestName(mdFiles, e.name, remaining);
          }
        }
      } catch (err) {
        if (!(err instanceof Error && hasEnoentErrorCode(err))) hadIoError = true;
        continue;
      }
      for (const f of mdFiles) {
        await scanFile(f, path.join(realSubDir, f));
        if (scanned >= MAX_COMMITMENT_FILES_SCANNED) {
          break;
        }
      }
    }

    for (const f of topFiles) {
      if (scanned >= MAX_COMMITMENT_FILES_SCANNED) {
        break;
      }
      await scanFile(f, path.join(realRoot, f));
    }

    const keyStable = !cacheOptions?.getCacheKeyId || cacheOptions.getCacheKeyId() === cacheKeyId;
    if (canShareCache && !hadIoError && keyStable) {
      setBoundedCommitmentsCache(mapKey, { version: corpusVersion, fetchedAtMs: nowMs, items });
    }
    return items;
  })();

  const flight: InFlightCommitments = {
    mapKey,
    version: corpusVersion,
    canShareCache,
    items,
    listeners,
    completionListeners: new Set<(loaded: ProactiveSignalInput[]) => void>(),
    settled: false,
    failed: false,
    result: items,
  };
  inFlightCommitments.set(storeKey, flight);
  const settleFlight = (loaded: ProactiveSignalInput[]) => {
    flight.settled = true;
    flight.result = loaded;
    if (inFlightCommitments.get(storeKey) === flight) {
      inFlightCommitments.delete(storeKey);
    }
    for (const listener of [...flight.completionListeners]) {
      listener(loaded);
    }
    flight.completionListeners.clear();
    flight.listeners.clear();
  };
  void loadPromise.then(
    (loaded) => settleFlight(loaded),
    () => {
      flight.failed = true;
      settleFlight([...flight.items]);
    },
  );
  const owned = await awaitFlightWithCallerSignal(flight, signal).finally(() => {
    if (cacheOptions?.onItem) listeners.delete(cacheOptions.onItem);
  });
  if (flight.failed && !signal?.aborted) {
    throw new Error("commitment scan failed");
  }
  return owned;
}

export interface ProactiveContradictionPairSummary {
  pairId: string;
  verdict: string;
  rationale?: string;
  memoryIds: [string, string];
  confidence: number;
  detectedAt: string;
}

export interface ProactiveContradictionList {
  pairs: ReadonlyArray<ProactiveContradictionPairSummary>;
}

export interface MaybeBuildProactiveSignalsOptions {
  asOfMs?: number;
  enabled: boolean;
  config: PluginConfig;
  memoryDir: string;
  memoryDirs?: readonly string[];
  memoryDirSources?: ReadonlyArray<{ dir: string; corpusVersion?: number; cacheKeyId?: string; getCacheKeyId?: () => string | undefined; hotCacheEnabled?: boolean; hotCacheTtlMs?: number; readMemoryByPath?: (filePath: string) => Promise<MemoryFile | null> }>;
  corpusVersion?: number;
  questionCacheKeyId?: string;
  namespace?: string;
  readAllMemories?: () => Promise<MemoryFile[]>;
  readQuestions?: () => Promise<ProactiveQuestionRecord[]>;
  /** Producer-set flag: `readQuestions` resolved `[]` after its own
   *  internal deadline — report this build unsettled so the truncated
   *  result is never cached. */
  readQuestionsTruncated?: { value: boolean };
  listContradictions?: (signal: AbortSignal, onMatch?: (pair: ProactiveContradictionPairSummary) => void) => Promise<ProactiveContradictionList>;
  maxWaitMs?: number;
  now?: () => number;
  /** Stale-while-revalidate window for the assembled section. `0`
   *  disables the section cache (every call computes). */
  swrTtlMs?: number;
}

const DEFAULT_PROACTIVE_SECTION_CACHE_TTL_MS = 30_000;
const MAX_PROACTIVE_SECTION_CACHE_ENTRIES = 32;

interface CachedProactiveSection {
  fetchedAtMs: number;
  section: string | null;
}

interface ProactiveSectionComputation {
  section: string | null;
  /** True when every collector settled inside the wait budget — only a
   *  settled result is safe to cache (a deadline-cut build is partial). */
  settled: boolean;
}

const proactiveSectionCache = new Map<string, CachedProactiveSection>();
const proactiveSectionInflight = new Map<string, Promise<ProactiveSectionComputation>>();
const proactiveSectionRefreshes = new Set<string>();

function setProactiveSectionCache(key: string, entry: CachedProactiveSection): void {
  if (proactiveSectionCache.has(key)) {
    proactiveSectionCache.delete(key);
  } else if (proactiveSectionCache.size >= MAX_PROACTIVE_SECTION_CACHE_ENTRIES) {
    const oldestKey = proactiveSectionCache.keys().next().value;
    if (oldestKey !== undefined) proactiveSectionCache.delete(oldestKey);
  }
  proactiveSectionCache.set(key, entry);
}

function proactiveSectionCacheKey(options: MaybeBuildProactiveSignalsOptions): string {
  const caps = resolveCreationMemoryCapabilities(options.config);
  // Cache keys use the caller's dir strings verbatim: storage doubles in
  // tests can leave `dir` unset, and a key only needs to distinguish
  // contexts — spelling variants of one dir merely occupy separate slots.
  const normalizeSources = (
    sources: ReadonlyArray<{
      dir: string;
      corpusVersion?: number;
      cacheKeyId?: string;
      hotCacheEnabled?: boolean;
      hotCacheTtlMs?: number;
      readMemoryByPath?: unknown;
    }>,
  ): unknown[] =>
    sources
      .map((s) => [
        s.dir ?? null,
        s.corpusVersion ?? null,
        s.cacheKeyId ?? null,
        s.hotCacheEnabled ?? null,
        s.hotCacheTtlMs ?? null,
        s.readMemoryByPath !== undefined,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return JSON.stringify({
    dir: options.memoryDir ?? null,
    dirs: options.memoryDirs ? normalizeSources(options.memoryDirs.map((dir) => ({ dir }))) : null,
    sources: options.memoryDirSources ? normalizeSources(options.memoryDirSources) : null,
    corpusVersion: options.corpusVersion ?? null,
    questionCacheKeyId: options.questionCacheKeyId ?? null,
    namespace: options.namespace ?? null,
    caps,
    hasReadAll: options.readAllMemories !== undefined,
    hasQuestions: options.readQuestions !== undefined,
    hasList: options.listContradictions !== undefined,
  });
}

function scheduleProactiveSectionRefresh(
  key: string,
  options: MaybeBuildProactiveSignalsOptions,
  clock: () => number,
): void {
  if (proactiveSectionRefreshes.has(key)) return;
  proactiveSectionRefreshes.add(key);
  void computeProactiveSignalsSection(options)
    .then((result) => {
      if (result.settled) {
        setProactiveSectionCache(key, { fetchedAtMs: clock(), section: result.section });
      }
    })
    .catch(() => {})
    .finally(() => proactiveSectionRefreshes.delete(key));
}

export async function maybeBuildProactiveSignalsSection(
  options: MaybeBuildProactiveSignalsOptions,
): Promise<string | null> {
  if (!options.enabled) return null;
  if (options.asOfMs !== undefined) return null;
  const clock = options.now ?? Date.now;
  const ttlMs = options.swrTtlMs ?? DEFAULT_PROACTIVE_SECTION_CACHE_TTL_MS;
  if (ttlMs <= 0) {
    return (await computeProactiveSignalsSection(options)).section;
  }
  const key = proactiveSectionCacheKey(options);
  const cached = proactiveSectionCache.get(key);
  if (cached && clock() - cached.fetchedAtMs < ttlMs) return cached.section;
  if (cached) {
    // Stale-while-revalidate: recall never waits on the refresh — the last
    // settled section serves now and the bounded recompute lands for the
    // next call. A failed or deadline-cut refresh keeps the stale entry.
    scheduleProactiveSectionRefresh(key, options, clock);
    return cached.section;
  }
  const pending = proactiveSectionInflight.get(key);
  if (pending) return (await pending).section;
  const flight = computeProactiveSignalsSection(options).then((result) => {
    proactiveSectionInflight.delete(key);
    if (result.settled) {
      setProactiveSectionCache(key, { fetchedAtMs: clock(), section: result.section });
    }
    return result;
  });
  proactiveSectionInflight.set(key, flight);
  return (await flight).section;
}

async function computeProactiveSignalsSection(
  options: MaybeBuildProactiveSignalsOptions,
): Promise<ProactiveSectionComputation> {
  const clock = options.now ?? Date.now;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_PROACTIVE_MAX_WAIT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadlinePromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve();
      }, maxWaitMs);
    });
    const caps = resolveCreationMemoryCapabilities(options.config);
    let commitmentMemories: readonly MemoryFile[] | undefined;
    const directCommitments: ProactiveSignalInput[] = [];
    let questionCandidates: readonly ProactiveQuestionRecord[] = [];
    const partialMatches: ProactiveContradictionPairSummary[] = [];
    let finalContradictions: readonly ProactiveContradictionPairSummary[] | undefined;
    let collectorFailed = false;

    const collectMatch = (pair: ProactiveContradictionPairSummary): void => {
      if (pair.verdict !== "contradicts" && pair.verdict !== "needs-user") return;
      if (partialMatches.length < 16) {
        partialMatches.push(pair);
        return;
      }
      let worstIdx = 0;
      for (let i = 1; i < partialMatches.length; i += 1) {
        if ((partialMatches[i]?.confidence ?? 0) < (partialMatches[worstIdx]?.confidence ?? 0)) {
          worstIdx = i;
        }
      }
      if (pair.confidence > (partialMatches[worstIdx]?.confidence ?? 0)) {
        partialMatches[worstIdx] = pair;
      }
    };

    const commitmentsTask: Promise<void> = (async () => {
      if (!caps.commitmentLedger) return;
      if (options.readAllMemories) {
        commitmentMemories = await options.readAllMemories().catch((err: Error) => {
          collectorFailed = true;
          log.warn("proactive-signals: readAllMemories failed; build not settled", { err: err.message });
          return [];
        });
        return;
      }
      const sources: Array<{
        dir: string;
        corpusVersion?: number;
        cacheKeyId?: string;
        getCacheKeyId?: () => string | undefined;
        hotCacheEnabled?: boolean;
        hotCacheTtlMs?: number;
        readMemoryByPath?: (filePath: string) => Promise<MemoryFile | null>;
      }> = [];
      const seenDirs = new Set<string>();
      if (options.memoryDirSources && options.memoryDirSources.length > 0) {
        for (const src of options.memoryDirSources) {
          if (seenDirs.has(src.dir)) continue;
          seenDirs.add(src.dir);
          sources.push(src);
        }
      } else {
        const dirs =
          options.memoryDirs && options.memoryDirs.length > 0
            ? options.memoryDirs
            : [options.memoryDir];
        for (const dir of dirs) {
          if (seenDirs.has(dir)) continue;
          seenDirs.add(dir);
          sources.push({
            dir,
            corpusVersion: dir === options.memoryDir ? options.corpusVersion : undefined,
          });
        }
      }
      const seenCommitmentIds = new Set<string>();
      const recordCommitment = (item: ProactiveSignalInput): void => {
        if (seenCommitmentIds.has(item.id)) return;
        seenCommitmentIds.add(item.id);
        directCommitments.push(item);
      };
      await Promise.all(
        sources.map(async (src) => {
          const batch = await readRecentCommitmentsFromDir(
            src.dir,
            clock(),
            controller.signal,
            src.corpusVersion,
            src.readMemoryByPath,
            src.cacheKeyId,
            {
              hotCacheEnabled: src.hotCacheEnabled,
              hotCacheTtlMs: src.hotCacheTtlMs,
              getCacheKeyId: src.getCacheKeyId,
              onItem: recordCommitment,
            },
          ).catch((err: Error) => {
            collectorFailed = true;
            log.warn("proactive-signals: readRecentCommitmentsFromDir failed; build not settled", { err: err.message });
            return [];
          });
          for (const item of batch) recordCommitment(item);
        }),
      );
    })();

    const questionsTask: Promise<void> = (async () => {
      if (!options.readQuestions) return;
      const resolvedMemoryDir = path.resolve(options.memoryDir);
      const sourceKeyId = options.memoryDirSources?.find(
        (s) => path.resolve(s.dir) === resolvedMemoryDir && s.cacheKeyId !== undefined,
      )?.cacheKeyId;
      const securityKeyId = options.questionCacheKeyId ?? sourceKeyId ?? "default";
      const layerScope = options.memoryDirSources && options.memoryDirSources.length > 1
        ? options.memoryDirSources
            .map((s) => `${path.resolve(s.dir)}:${s.cacheKeyId ?? "default"}`)
            .sort()
            .join("|")
        : "";
      const questionKey = `${resolvedMemoryDir}::${options.namespace ?? ""}::${securityKeyId || "plaintext"}::${layerScope}`;
      const waitFlight = (
        target: InFlightQuestionRead,
      ): Promise<{ settled: boolean; questions: readonly ProactiveQuestionRecord[] }> => {
        if (target.settled) {
          return Promise.resolve({
            settled: !target.failed,
            questions: target.failed ? [] : target.result,
          });
        }
        if (controller.signal.aborted) return Promise.resolve({ settled: false, questions: [] });
        return new Promise((resolve) => {
          const onDone = (loaded: readonly ProactiveQuestionRecord[]) => {
            controller.signal.removeEventListener("abort", onAbort);
            target.completionListeners.delete(onDone);
            resolve({ settled: !target.failed, questions: target.failed ? [] : loaded });
          };
          const onAbort = () => {
            target.completionListeners.delete(onDone);
            resolve({ settled: false, questions: [] });
          };
          target.completionListeners.add(onDone);
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
      };

      while (true) {
        if (controller.signal.aborted) return;
        const existing = inFlightQuestionReads.get(questionKey);
        if (existing) {
          const outcome = await waitFlight(existing);
          if (controller.signal.aborted) return;
          if (!outcome.settled) {
            // A rejected or abandoned read must never serve as settled data.
            collectorFailed = true;
            return;
          }
          if (existing.version === options.corpusVersion) {
            questionCandidates = outcome.questions;
            return;
          }
          continue;
        }
        const created: InFlightQuestionRead = {
          version: options.corpusVersion,
          completionListeners: new Set<(questions: readonly ProactiveQuestionRecord[]) => void>(),
          settled: false,
          failed: false,
          result: [],
        };
        inFlightQuestionReads.set(questionKey, created);
        const settleQuestions = (loaded: readonly ProactiveQuestionRecord[]) => {
          created.settled = true;
          created.result = loaded;
          if (inFlightQuestionReads.get(questionKey) === created) {
            inFlightQuestionReads.delete(questionKey);
          }
          for (const listener of [...created.completionListeners]) {
            listener(loaded);
          }
          created.completionListeners.clear();
        };
        void Promise.resolve()
          .then(() => options.readQuestions?.() ?? [])
          .then(
            (loaded) => {
              // A truncated read resolves [] without throwing: mark the flight so
              // joiners, not just the producing call, keep the build out of the settled cache.
              if (options.readQuestionsTruncated?.value === true) created.failed = true;
              settleQuestions(loaded);
            },
            (err: Error) => {
              created.failed = true;
              log.warn("proactive-signals: readQuestions failed; build not settled", { err: err.message });
              settleQuestions([]);
            },
          );
        const outcome = await waitFlight(created);
        if (outcome.settled) {
          questionCandidates = outcome.questions;
        } else if (!controller.signal.aborted) {
          collectorFailed = true;
        }
        return;
      }
    })();

    const contradictionsTask: Promise<void> = (async () => {
      const onContradictionFailure = (err: Error): null => {
        collectorFailed = true;
        log.warn("proactive-signals: contradiction scan failed; build not settled", { err: err.message });
        return null;
      };
      const listed = options.listContradictions
        ? await options.listContradictions(controller.signal, collectMatch).catch(onContradictionFailure)
        : await listPairsAsync(options.memoryDir, {
            filter: "unresolved",
            namespace: options.namespace,
            limit: 16,
            signal: controller.signal,
            onMatch: collectMatch,
          }).catch(onContradictionFailure);
      if (listed && !controller.signal.aborted) {
        finalContradictions = listed.pairs;
      }
    })();

    const allDone = Promise.allSettled([commitmentsTask, questionsTask, contradictionsTask]).then(
      (results) => {
        if (results.some((r) => r.status === "rejected")) collectorFailed = true;
      },
    );
    await Promise.race([allDone, deadlinePromise]);
    // A deadline-cut or collector-failed build assembled partial signals —
    // serve it to this caller but never cache it as the settled value. A
    // questions read resolved `[]` after its own internal deadline is the
    // same poison: the producer flags it so no truncated list is cached.
    const settled =
      !controller.signal.aborted && !collectorFailed && !(options.readQuestionsTruncated?.value ?? false);
    controller.abort();

    const rawContradictions: ProactiveContradictionPairSummary[] = [];
    const seenPairIds = new Set<string>();
    for (const pair of [...(finalContradictions ?? []), ...partialMatches]) {
      if (seenPairIds.has(pair.pairId)) continue;
      seenPairIds.add(pair.pairId);
      rawContradictions.push(pair);
    }
    const preloadedContradictions: ProactiveSignalInput[] = [];
    for (const pair of rawContradictions) {
      if (pair.verdict !== "contradicts" && pair.verdict !== "needs-user") continue;
      preloadedContradictions.push({
        id: pair.pairId,
        kind: "contradiction",
        text: pair.rationale || `Conflicting memories ${pair.memoryIds[0]} vs ${pair.memoryIds[1]}`,
        score: pair.confidence,
        context: `${pair.memoryIds[0]} vs ${pair.memoryIds[1]}`,
        createdAt: pair.detectedAt,
      });
    }

    const signals = collectProactiveSignals({
      memoryDir: options.memoryDir,
      namespace: options.namespace,
      memories: commitmentMemories,
      directCommitments,
      preloadedContradictions,
      questions: questionCandidates,
      maxItems: DEFAULT_PROACTIVE_SURFACING_LIMIT,
    });
    return { section: formatProactiveSignalsSection(signals), settled };
  } catch {
    return { section: null, settled: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
