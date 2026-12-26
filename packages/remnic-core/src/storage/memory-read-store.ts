/**
 * Memory read store (extracted from storage.ts StorageManager; god-file
 * decomposition, #1526 playbook: verbatim move + live selfDeps wiring).
 *
 * Owns the bulk/windowed read surfaces of the storage layer: active
 * memory path collection, windowed and cold reads, path-addressed reads,
 * cached artifact index reads, questions, buffer-surprise ledger
 * read/append, compression-guideline state, and wearable transcript-day
 * listing.
 */

import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { toMemoryPathRel } from "../memory-lifecycle-ledger-utils.js";
import { SecureStoreLockedError, readMaybeEncryptedFile } from "../secure-store/secure-fs.js";
import { type BufferSurpriseEvent, type CompressionGuidelineOptimizerState, type MemoryFile, type MemoryFrontmatter, type PluginConfig, confidenceTier } from "../types.js";
import { RECALL_FALLBACK_DIRS } from "../utils/category-dir.js";
import { isErrnoCode } from "../utils/errno.js";
import { isPopulatedUnnamedEntityRecord } from "../utils/malformed-entity-record.js";
import { isMacOsReplicationJunkBasename } from "../utils/macos-replication-junk.js";
import { isAbortError } from "../abort-error.js";
import { invalidateProactiveSignalsSectionCache } from "../proactive-surfacing.js";
import { checkCorpusReadAbort, type CorpusReadOptions } from "../corpus-read-cancellation.js";
import { filterWindowPathsByUpdatedAfter, orderWindowPaths } from "./windowed-memory-read.js";
import { isValidTranscriptDate } from "../wearables/day-store.js";
import {
  isValidBufferSurpriseEvent,
  normalizeFrontmatterForPath,
  parseEntityFile,
  parseFrontmatter,
  StorageManager,
} from "../storage.js";
import { rememberRawFrontmatter } from "./memory-frontmatter-metadata.js";
import type { CorpusScanWindow } from "../corpus-scan.js";
import { corpusScanWorker } from "../corpus-scan-worker-host.js";

/** One parsed questions/<id>.md record (the readQuestions element shape). */
type QuestionRecord = {
  id: string;
  question: string;
  context: string;
  priority: number;
  resolved: boolean;
  created: string;
  filePath: string;
};

/** In-flight questionsDir scans, one per directory — readQuestions serves a
 * stale entry while one refresh runs, so a burst of recalls on a huge
 * questions/ dir never starts a second O(N) filesystem scan. Entries remove
 * themselves when the scan settles, so the map stays empty at rest. */
const questionsRefreshPromises = new Map<string, Promise<QuestionRecord[]>>();

/** Per-directory scan generation. invalidateQuestionsCache bumps it so a
 * scan that started before a write can neither publish its pre-write
 * snapshot nor be joined by later reads (see retireQuestionsRefresh). */
const questionsRefreshGenerations = new Map<string, number>();

/** Serve a stale questions entry at most this long past its scan; older
 * entries fall through to the blocking read so a permanently failing
 * refresh cannot keep serving deleted questions. */
const QUESTIONS_STALE_SERVE_MAX_MS = 10 * 60_000;

/** Retire the in-flight questions scan for a directory: bump its generation
 * (the scan's publish is then dropped) and drop the single-flight entry so
 * the next read starts a fresh scan instead of joining the pre-write one. */
export function retireQuestionsRefresh(dir: string): void {
  questionsRefreshGenerations.set(dir, (questionsRefreshGenerations.get(dir) ?? 0) + 1);
  questionsRefreshPromises.delete(dir);
  // The proactive-signals SWR section caches collector output keyed on
  // inputs a question write never touches; drop it so a resolved question
  // cannot resurface for the cache TTL.
  invalidateProactiveSignalsSectionCache();
}

/** Retire every in-flight questions scan (clearAllStaticCaches). */
export function clearQuestionsRefreshes(): void {
  for (const dir of questionsRefreshPromises.keys()) {
    questionsRefreshGenerations.set(dir, (questionsRefreshGenerations.get(dir) ?? 0) + 1);
  }
  questionsRefreshPromises.clear();
}

type QuestionsCacheEntry = { questions: QuestionRecord[]; loadedAt: number };

/** The in-memory open-questions index for one directory. `records` holds the
 * full parsed set (including resolved rows) exactly as `readQuestions`
 * serves it; `dirMtimeMs` is the questions/ directory mtime observed when
 * the index was built or last verified, so the hot path can skip the
 * directory walk with a single stat(). `records` is only ever replaced by a full
 * scan or updated through {@link applyQuestionRecordToIndex} on a write. */
type OpenQuestionsIndex = {
  records: Map<string, QuestionRecord>;
  /** Sorted view of `records`, rebuilt only on write-through. */
  sorted: QuestionRecord[];
  dirMtimeMs: number;
  /** Full-scan completion time. The mtime fence cannot see in-place edits
   * (an external `resolved:` flip rewrites a file without touching the
   * directory), so index serves are bounded by QUESTIONS_CACHE_TTL_MS —
   * past it, reads fall through to the legacy stale-serve path whose
   * refresh re-reads every file and republishes the index. Write-through
   * does not extend this: only a full scan resets the staleness bound. */
  loadedAtMs: number;
};

const openQuestionsIndexes = new Map<string, OpenQuestionsIndex>();

function rebuildIndexSorted(index: OpenQuestionsIndex): void {
  index.sorted = [...index.records.values()].sort((a, b) => b.priority - a.priority);
}

/** Replace one record in the index (write-through for create/update/resolve).
 *  The record is keyed by its filePath's basename; a record with a different
 *  resolved state is re-inserted, so a resolve flips the open set without a
 *  re-scan. `dirMtimeMs` should be the questions/ dir mtime stat-verified
 *  AFTER the write landed: the write's own rename/move bump is then absorbed
 *  into the fence so the next read serves the index instead of rescanning,
 *  while external writes landing after the stat still trip it. */
export function applyQuestionRecordToIndex(
  cache: Map<string, QuestionsCacheEntry>,
  dir: string,
  record: QuestionRecord,
  dirMtimeMs?: number,
): void {
  const index = openQuestionsIndexes.get(dir);
  if (!index) return; // No index built yet; the next scan picks the write up.
  index.records.set(path.basename(record.filePath), record);
  rebuildIndexSorted(index);
  if (dirMtimeMs !== undefined) index.dirMtimeMs = Math.max(index.dirMtimeMs, dirMtimeMs);
  // Drop the legacy completed-entry snapshot so it cannot serve pre-write
  // state alongside the index, and retire any in-flight scan so it cannot
  // publish a pre-write snapshot over the updated index.
  cache.delete(dir);
  retireQuestionsRefresh(dir);
}

/** Remove one record from the index by filename (write-through for
 *  archive/retire, where the file leaves questions/ entirely). `dirMtimeMs`
 *  is the post-move stat-verified dir mtime — same fence absorption as
 *  applyQuestionRecordToIndex. */
export function removeQuestionRecordFromIndex(
  cache: Map<string, QuestionsCacheEntry>,
  dir: string,
  fileName: string,
  dirMtimeMs?: number,
): void {
  const index = openQuestionsIndexes.get(dir);
  if (!index) return;
  if (!index.records.delete(fileName)) return;
  rebuildIndexSorted(index);
  if (dirMtimeMs !== undefined) index.dirMtimeMs = Math.max(index.dirMtimeMs, dirMtimeMs);
  cache.delete(dir);
  retireQuestionsRefresh(dir);
}

/** Drop one directory's completed questions entry and retire its scan —
 * the whole invalidation writeQuestion/resolveQuestion need. The in-memory
 * index is kept: it is refreshed on the next stat-verified read. */
export function invalidateQuestionsCacheEntry(
  questionsCache: Map<string, QuestionsCacheEntry>,
  dir: string,
): void {
  questionsCache.delete(dir);
  retireQuestionsRefresh(dir);
}

/** Drop every completed questions entry and retire every in-flight scan
 * (clearAllStaticCaches). */
export function clearQuestionsCacheAndRefreshes(
  questionsCache: Map<string, QuestionsCacheEntry>,
): void {
  clearQuestionsRefreshes();
  questionsCache.clear();
  openQuestionsIndexes.clear();
}

export interface MemoryReadStoreDeps {
  /** Live class object of the host instance — shared static caches (see storage.ts storageManagerClass). */
  readonly storageManagerClass: typeof StorageManager;
  readonly _secureStoreKey: Buffer | null;
  appendStorageSecureFile(filePath: string, content: string): Promise<void>;
  artifactIndexCache: { memories: MemoryFile[]; loadedAtMs: number; writeVersion: number } | null;
  readonly artifactsDir: string;
  readonly baseDir: string;
  readonly bufferSurpriseLedgerPath: string;
  collectActiveMemoryPaths(options?: { window?: CorpusScanWindow } & CorpusReadOptions): Promise<string[]>;
  readonly correctionsDir: string;
  ensureDirectories(): Promise<void>;
  readonly entitySchemas: PluginConfig["entitySchemas"] | undefined;
  readonly factsDir: string;
  getArtifactWriteVersion(): number;
  normalizeMemoryReadBatchSize(batchSize?: number): number;
  parseQuestionFile(
    raw: string,
    filePath: string,
  ): {
    id: string;
    question: string;
    context: string;
    priority: number;
    resolved: boolean;
    created: string;
    filePath: string;
  } | null;
  readonly proceduresDir: string;
  readonly questionsDir: string;
  readColdWriteVersion(): number;
  /** Secure-store key identity for keying decrypted-corpus caches (#1902). */
  hotCacheKeyId(): string;
  readMemoryByPath(filePath: string): Promise<MemoryFile | null>;
  readParsedMemoriesFromPaths(
    filePaths: string[],
    batchSize?: number,
    options?: CorpusReadOptions,
  ): Promise<MemoryFile[]>;
  readStorageSecureFile(filePath: string): Promise<string>;
  readWindowBoundedBatch(
    candidateBatchPaths: string[],
    remainingSlots: number,
    remainingInspectionBudget: number,
    readBatchSize: number,
    options?: CorpusReadOptions,
  ): Promise<{ memories: MemoryFile[]; filePaths: string[] }>;
  readonly reasoningTracesDir: string;
  resolveTierRootDir(tier: "hot" | "cold"): string;
  readonly wearablesDir: string;
}

/**
 * Markdown under this store's `entities/` directory. The first relative
 * segment must be `entities`; a memory root whose absolute path contains
 * that name is not an entity store.
 */
function isStoreEntityMarkdown(baseDir: string, filePath: string): boolean {
  if (!filePath.endsWith(".md")) return false;
  const relative = path.relative(baseDir, filePath);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] === "entities";
}

export class MemoryReadStore {
  constructor(
    private readonly deps: MemoryReadStoreDeps,
  ) {}

  /**
   * List stored transcript days, newest first, optionally scoped to one
   * source. Non-transcript files in the tree are ignored.
   */
  async listWearableTranscriptDays(
    sourceId?: string,
  ): Promise<Array<{ source: string; date: string }>> {
    const days: Array<{ source: string; date: string }> = [];
    let sources: string[];
    if (sourceId !== undefined) {
      sources = [sourceId];
    } else {
      try {
        const entries = await readdir(this.deps.wearablesDir, { withFileTypes: true });
        sources = entries
          .filter((entry) => entry.isDirectory() && !isMacOsReplicationJunkBasename(entry.name))
          .map((entry) => entry.name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    }
    for (const source of sources) {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(source)) continue;
      let entries: string[];
      try {
        entries = await readdir(path.join(this.deps.wearablesDir, source));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      for (const entry of entries) {
        if (isMacOsReplicationJunkBasename(entry) || !entry.endsWith(".md")) continue;
        const date = entry.slice(0, -3);
        if (!isValidTranscriptDate(date)) continue;
        days.push({ source, date });
      }
    }
    days.sort((a, b) => {
      if (a.date > b.date) return -1;
      if (a.date < b.date) return 1;
      if (a.source < b.source) return -1;
      if (a.source > b.source) return 1;
      return 0;
    });
    return days;
  }

  async readAllArtifactsCached(options?: CorpusReadOptions): Promise<MemoryFile[]> {
    checkCorpusReadAbort(options);
    if (
      this.deps.artifactIndexCache &&
      Date.now() - this.deps.artifactIndexCache.loadedAtMs <= this.deps.storageManagerClass.ARTIFACT_INDEX_CACHE_TTL_MS &&
      this.deps.artifactIndexCache.writeVersion === this.deps.getArtifactWriteVersion()
    ) {
      return this.deps.artifactIndexCache.memories;
    }

    const scanArtifacts = async (): Promise<MemoryFile[]> => {
      const artifacts: MemoryFile[] = [];
      const readDir = async (dir: string) => {
        try {
          const entries = await readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            // Per-entry, so a tree of any shape has a checkpoint: this scan has no
            // in-flight dedup, so every abandoned recall used to start another
            // full walk of it (issue #2307).
            checkCorpusReadAbort(options);
            if (isMacOsReplicationJunkBasename(entry.name)) continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              await readDir(fullPath);
              continue;
            }
            if (!entry.name.endsWith(".md")) continue;
            const memory = await this.deps.readMemoryByPath(fullPath);
            if (!memory) continue;
            artifacts.push(memory);
          }
        } catch (err) {
          // A cancelled scan must surface, not be swallowed as "directory doesn't
          // exist yet" — otherwise a partial walk would be cached as complete.
          if (isAbortError(err)) throw err;
          // Directory doesn't exist yet
        }
      };
      await readDir(this.deps.artifactsDir);
      return artifacts;
    };

    const MAX_REBUILD_RETRIES = 2;
    let latestArtifacts: MemoryFile[] = [];
    for (let attempt = 0; attempt <= MAX_REBUILD_RETRIES; attempt += 1) {
      checkCorpusReadAbort(options);
      const versionBefore = this.deps.getArtifactWriteVersion();
      const artifacts = await scanArtifacts();
      const versionAfter = this.deps.getArtifactWriteVersion();
      latestArtifacts = artifacts;
      // A signal that fired during the last file read of the walk would otherwise
      // publish this scan and return it as if uncancelled (issue #2307 review).
      checkCorpusReadAbort(options);
      if (versionAfter === versionBefore) {
        this.deps.artifactIndexCache = { memories: artifacts, loadedAtMs: Date.now(), writeVersion: versionAfter };
        return artifacts;
      }
    }

    // Highly concurrent writer churn; keep cache invalid so next read retries a clean rebuild.
    // Return best-effort latest scan instead of an empty set to avoid dropping recall entirely.
    this.deps.artifactIndexCache = null;
    return latestArtifacts;
  }

  /**
   * Recursively collect `*.md` paths under `startDirs`, hardened against symlink
   * escape: a category dir symlinked outside memoryDir (e.g. decisions/ -> an
   * external dir) must NOT pull out-of-store files into a scan (info leak).
   *
   * The walk runs in the corpus-scan worker: it is one `readdir` + `lstat` per
   * directory over the whole corpus, and on the main event loop that starves
   * observe, recall and the extraction queue behind it. The implementation is
   * shared (src/corpus-scan.ts) and the host runs it inline when no worker
   * can start, so the collected path set is the same either way.
   * Paths only — no frontmatter parse.
   */
  private async collectContainedMarkdownPaths(
    startDirs: readonly string[],
    propagateReadErrors = false,
    options?: { window?: CorpusScanWindow } & CorpusReadOptions,
  ): Promise<string[]> {
    checkCorpusReadAbort(options);
    const filePaths = await corpusScanWorker.request(
      {
        kind: "walk",
        baseDir: this.deps.baseDir,
        startDirs: [...startDirs],
        propagateReadErrors,
        window: options?.window,
      },
      options?.abortSignal,
    );
    // A signal that fired during the last directory read would otherwise return a
    // truncated path list as if it were the whole corpus (issue #2307 review).
    checkCorpusReadAbort(options);
    return filePaths;
  }

  async collectActiveMemoryPaths(
    options?: { propagateReadErrors?: boolean; window?: CorpusScanWindow } & CorpusReadOptions,
  ): Promise<string[]> {
    // Scan EVERY supported memory category directory, not just the legacy four
    // (facts/procedures/reasoning-traces/corrections). Issue #1497: the QMD
    // filesystem-fallback recall path (orchestrator `recent_scan` ->
    // readAllMemoriesForNamespaces -> readAllMemories -> here) must read every
    // recall category dir so on-disk memories in preferences/decisions/moments/
    // commitments/principles/rules/skills/relationships are not missed when QMD
    // is disabled, missing, or unhealthy. RECALL_FALLBACK_DIRS is the single
    // source of truth derived from ALL_CATEGORY_DIRS (shared with
    // ensureDirectories() and the write routing in utils/category-dir.ts).
    // These paths resolve identically to the legacy this.deps.factsDir /
    // this.deps.correctionsDir / this.deps.proceduresDir / this.deps.reasoningTracesDir
    // getters (all `path.join(this.deps.baseDir, <dir>)`), so the scan stays
    // namespace-aware: this.deps.baseDir is per-namespace, set by the storage router.
    // Deliberately EXCLUDED (issue #1497 + PR #1503 review): the non-category
    // content dirs that ensureDirectories() also creates — entities/, state/,
    // artifacts/, identity/, config/ — plus the root profile.md, AND the
    // questions/ queue dir. questions/ holds operational question-QUEUE items
    // written by writeQuestion() (frontmatter `{ id, created, priority,
    // resolved }`), read only via readQuestions() and surfaced through the
    // dedicated, disabled-by-default `injectQuestions` recall-pipeline stage —
    // never as standard recall memories. The QMD primary recall corpus does not
    // include them, so the fallback must not either (corpus parity; CLAUDE.md
    // rule #39). Were questions/ scanned here, parseFrontmatter() would accept
    // those files (they have a `---` frontmatter block) and leak queue items
    // into recall. None of these excluded dirs are in RECALL_FALLBACK_DIRS; the
    // exclusion is asserted by tests in storage-fallback-category-dirs.test.ts.
    return this.collectContainedMarkdownPaths(
      RECALL_FALLBACK_DIRS.map((dir) => path.join(this.deps.baseDir, dir)),
      options?.propagateReadErrors ?? false,
      options,
    );
  }

  /**
   * Cold-tier memory paths for the corpus census (issue #2156 finding D).
   * Demoted memories move to `<baseDir>/cold/...` but stay active and reachable
   * via cold recall, so the divergence census MUST count them — otherwise two
   * replicas whose cold tiers differ show a false "converged" digest. Paths
   * only, same symlink/containment hardening as the hot scan. This is NOT part
   * of the recall fallback corpus (collectActiveMemoryPaths), whose scan is
   * intentionally unchanged.
   */
  async collectColdMemoryPaths(
    options?: { propagateReadErrors?: boolean } & CorpusReadOptions,
  ): Promise<string[]> {
    return this.collectContainedMarkdownPaths(
      [this.deps.resolveTierRootDir("cold")],
      options?.propagateReadErrors ?? false,
      options,
    );
  }

  async collectTombstoneMigrationPaths(): Promise<string[]> {
    const tiers = await Promise.all([
      this.collectActiveMemoryPaths(),
      this.collectColdMemoryPaths(),
      this.collectContainedMarkdownPaths([path.join(this.deps.baseDir, "archive")]),
    ]);
    return tiers.flat();
  }

  async readMemoriesWindow(options: {
    maxMemories?: number;
    batchSize?: number;
    updatedAfter?: Date;
    reuseUnchanged?: boolean;
    fewestRounds?: boolean;
    abortSignal?: AbortSignal;
  } = {}): Promise<{ memories: MemoryFile[]; filePaths: string[] }> {
    const { abortSignal, reuseUnchanged, fewestRounds } = options;
    const readOptions: CorpusReadOptions = { abortSignal, reuseUnchanged, fewestRounds };
    const maxMemories =
      typeof options.maxMemories === "number" && Number.isFinite(options.maxMemories)
        ? Math.max(1, Math.floor(options.maxMemories))
        : undefined;
    const maxCandidatePaths = maxMemories === undefined ? undefined : maxMemories * 2;
    const updatedAfterMs = options.updatedAfter?.getTime();
    // Every inspected path counts toward `maxCandidatePaths`, so later paths are never reached.
    // A date filter drops paths before they are counted, so it needs the whole order.
    const limit = updatedAfterMs === undefined ? maxCandidatePaths : undefined;
    const { correctionsDir } = this.deps;
    const paths = await this.deps.collectActiveMemoryPaths(
      limit === undefined ? readOptions : { ...readOptions, window: { correctionsDir, limit } },
    );
    const sortedPaths = orderWindowPaths(paths, correctionsDir, limit);
    const normalizedBatchSize = this.deps.normalizeMemoryReadBatchSize(options.batchSize);
    const memories: MemoryFile[] = [];
    const selectedPaths: string[] = [];

    for (let i = 0; i < sortedPaths.length; i += normalizedBatchSize) {
      // Per batch: an abandoned caller must not keep the scan running (#3139).
      checkCorpusReadAbort(readOptions);
      if (
        maxMemories !== undefined
        && (memories.length >= maxMemories || (maxCandidatePaths !== undefined && selectedPaths.length >= maxCandidatePaths))
      ) {
        return { memories, filePaths: selectedPaths };
      }
      const batchPaths = sortedPaths.slice(i, i + normalizedBatchSize);
      const candidateBatchPaths = updatedAfterMs === undefined
        ? batchPaths
        : await filterWindowPathsByUpdatedAfter(batchPaths, updatedAfterMs, this.deps._secureStoreKey, this.deps.baseDir);
      const remainingSlots = maxMemories === undefined ? undefined : Math.max(0, maxMemories - memories.length);
      const remainingInspectionBudget = maxCandidatePaths === undefined ? undefined : Math.max(0, maxCandidatePaths - selectedPaths.length);
      const { memories: batchMemories, filePaths: parsedCandidatePaths } = remainingSlots === undefined
        ? {
            memories: await this.deps.readParsedMemoriesFromPaths(candidateBatchPaths, normalizedBatchSize, readOptions),
            filePaths: candidateBatchPaths,
          }
        : await this.deps.readWindowBoundedBatch(
            candidateBatchPaths,
            remainingSlots,
            remainingInspectionBudget ?? remainingSlots,
            normalizedBatchSize,
            readOptions,
          );
      selectedPaths.push(...parsedCandidatePaths);
      for (const memory of batchMemories) {
        memories.push(memory);
        if (maxMemories !== undefined && memories.length >= maxMemories) {
          return { memories, filePaths: selectedPaths };
        }
      }
    }

    return { memories, filePaths: selectedPaths };
  }

  /**
   * Read all memories from the cold tier by scanning the entire cold/ root
   * tree.  Previously this only scanned cold/facts/ and cold/corrections/, but
   * structuredAttributes can appear on any MemoryCategory (preference, decision,
   * entity, etc.).  buildTierMemoryPath now routes each category to its own
   * cold/<dir>/ subtree via the shared categoryDirName() chokepoint (issue
   * #1546), so cold decisions/preferences/... live outside cold/facts/.
   * Scanning the full coldRoot covers every category dir and guards against
   * files placed in unexpected subdirectories during manual operations or future
   * refactors.
   *
   * Broadened in PR #402 round-6 (Finding UTsP): scanning only facts/ and
   * corrections/ was a narrower-than-necessary subset of the cold directory
   * tree.  Correctness trumps the minor performance difference — cold scans
   * already happen at most once per supersession write.
   *
   * Used by applyTemporalSupersession so that memories already demoted to
   * cold/ can still be marked superseded when a newer hot fact arrives.
   *
   * Cached with a TTL (Finding UOGi, PR #402 round-6): back-to-back
   * structured-attribute writes in the same burst reuse the cached result
   * instead of re-scanning the cold tree on every call.  The cache is
   * invalidated whenever a write calls invalidateAllMemoriesCache() (which
   * covers any hot→cold demotion that changes cold-tier contents) and
   * expires after COLD_SCAN_CACHE_TTL_MS as a safety net.
   */
  async readAllColdMemories(options?: CorpusReadOptions): Promise<MemoryFile[]> {
    checkCorpusReadAbort(options);
    const retainRaw = options?.retainRaw !== false;
    const coldRoot = this.deps.resolveTierRootDir("cold");

    // Read the on-disk cold-version sentinel BEFORE checking the cache so that
    // writes made by other processes (gateway + CLI) are detected immediately.
    // Finding UvUy (PR #402 round-11): without this check the cache served
    // stale data for up to 30s when another process wrote a new cold memory.
    const currentColdVersion = this.deps.readColdWriteVersion();

    // Return cached result if still valid by TTL, sentinel version, AND the
    // secure-store key identity (issue #1902). readParsedMemoriesFromPaths
    // decrypts per this manager's key, so a differently-keyed manager must not
    // read a cold corpus another instance decrypted for the same coldRoot.
    const keyId = this.deps.hotCacheKeyId();
    const cached = retainRaw ? this.deps.storageManagerClass.coldMemoriesCache.get(coldRoot) : undefined;
    if (
      cached &&
      cached.keyId === keyId &&
      Date.now() - cached.loadedAt < this.deps.storageManagerClass.COLD_SCAN_CACHE_TTL_MS &&
      cached.coldVersion === currentColdVersion
    ) {
      return cached.memories;
    }

    const filePaths: string[] = [];

    const collectPaths = async (dir: string) => {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        const subdirs: string[] = [];
        for (const entry of entries) {
          if (isMacOsReplicationJunkBasename(entry.name)) continue;
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            subdirs.push(fullPath);
          } else if (entry.name.endsWith(".md")) {
            filePaths.push(fullPath);
          }
        }
        for (const subdir of subdirs) {
          await collectPaths(subdir);
        }
      } catch {
        // Directory does not exist yet — cold tier may be empty.
      }
    };

    // Scan the entire cold root so that memories in any subdirectory (facts/,
    // corrections/, artifacts/, or any future category-specific subdirectory)
    // are included.  This is broader than the previous facts/+corrections/ scan
    // and ensures that any memory with structuredAttributes is found regardless
    // of which category it was written with.
    await collectPaths(coldRoot);
    const memories = await this.deps.readParsedMemoriesFromPaths(filePaths, 50, options);

    // Store in cache with the sentinel version captured above so that any
    // subsequent cold-version bump (by this or another process) invalidates it.
    // A raw-free read stays out of the cache so it cannot evict the raw copy.
    if (retainRaw) {
      this.deps.storageManagerClass.coldMemoriesCache.set(coldRoot, { memories, loadedAt: Date.now(), coldVersion: currentColdVersion, keyId });
    }
    return memories;
  }

  /** Read a single memory file by its absolute path. Returns null if unreadable. */
  async readMemoryByPath(filePath: string): Promise<MemoryFile | null> {
    try {
      const raw = await readMaybeEncryptedFile(filePath, this.deps._secureStoreKey, this.deps.baseDir);
      // Entity bodies with text but no name heading stay out of recall,
      // including contextual QMD hits. An empty body still resolves through
      // frontmatter and the canonical filename. A missing type line is still
      // an entity. QMD query behavior is unchanged. Classification is
      // relative to this store root: an absolute path that merely contains
      // an `entities` segment is still an ordinary fact.
      if (isStoreEntityMarkdown(this.deps.baseDir, filePath) && isPopulatedUnnamedEntityRecord(raw)) {
        return null;
      }
      // Note: the outer catch intentionally swallows most errors (ENOENT etc.)
      // but SecureStoreLockedError must propagate — see re-throw below.
      const parsed = parseFrontmatter(raw);
      if (parsed) {
        return rememberRawFrontmatter({
          path: filePath,
          frontmatter: normalizeFrontmatterForPath(
            parsed.frontmatter,
            toMemoryPathRel(this.deps.baseDir, filePath),
            parsed.content,
          ),
          content: parsed.content,
        }, raw);
      }

      // Entity files use a `# Name` + `**Type:** ...` markdown format rather than
      // YAML frontmatter. Build a synthetic MemoryFile so entity files returned by
      // the direct retrieval agent participate in boostSearchResults and last-recall
      // tracking rather than being silently dropped.
      if (isStoreEntityMarkdown(this.deps.baseDir, filePath)) {
        const entity = parseEntityFile(raw, this.deps.entitySchemas);
        if (!entity.name) return null;
        const nameWithoutExt = path.basename(filePath, ".md");
        // Fall back to file mtime rather than new Date() so that entities without
        // an explicit Updated: timestamp are not treated as freshly created on every
        // read. Using new Date() would inflate boostSearchResults recency scores for
        // every entity that lacks a timestamp.
        // Use epoch as the last-resort fallback so that entities without a
        // parseable timestamp don't appear as "freshly created" and inflate scores.
        const fileMtime = entity.updated
          || await stat(filePath).then((s) => s.mtime.toISOString()).catch(() => new Date(0).toISOString());
        const frontmatter = {
          id: nameWithoutExt,
          category: "entity",
          created: fileMtime,
          updated: fileMtime,
          source: "entity_extraction",
          confidence: 0.9,
          confidenceTier: confidenceTier(0.9),
          tags: entity.type ? [entity.type] : [],
        } satisfies MemoryFrontmatter;
        // No stored `Updated:` — `created` is a synthesized mtime/epoch
        // stand-in, so rewind checks must fail closed (fail-closed marker
        // added post-construction to avoid an own-key on dated entities).
        if (!entity.updated) Object.assign(frontmatter, { createdSynthesized: true });
        return { path: filePath, frontmatter, content: raw };
      }

      return null;
    } catch (err) {
      // Re-throw store-locked errors — callers need to distinguish "locked"
      // from "file not found / parse error". Swallowing a locked error here
      // would silently return null and leave the daemon appearing to work
      // while returning no memories (subtle data loss).
      if (err instanceof SecureStoreLockedError) throw err;
      return null;
    }
  }

  /**
   * Append a batch of `BUFFER_SURPRISE` telemetry events (issue #563 PR 3).
   *
   * Each event records a single buffer flush decision driven by the
   * surprise gate. The ledger is consumed by
   * `reportBufferSurpriseDistribution` (Doctor report) and by downstream
   * benchmark analysis. This method is fire-and-forget by contract:
   * callers log but do not fail the hot path if the append throws.
   */
  async appendBufferSurpriseEvents(
    events: BufferSurpriseEvent[],
  ): Promise<number> {
    if (events.length === 0) return 0;
    await this.deps.ensureDirectories();

    const nowIso = new Date().toISOString();
    const payload = events
      .map((event) => {
        const normalized: BufferSurpriseEvent = {
          ...event,
          event: "BUFFER_SURPRISE",
          timestamp:
            event.timestamp && event.timestamp.length > 0
              ? event.timestamp
              : nowIso,
        };
        return `${JSON.stringify(normalized)}\n`;
      })
      .join("");

    await this.deps.appendStorageSecureFile(this.deps.bufferSurpriseLedgerPath, payload);
    return events.length;
  }

  /**
   * Read the buffer-surprise ledger, most recent rows last.
   *
   * `limit` bounds the number of **valid rows** returned (not the
   * number of raw lines parsed). We parse every row, discard malformed
   * ones, then take the tail — so a partial/truncated trailing line
   * (the common failure mode after an interrupted append) cannot hide
   * otherwise-valid recent data above it.
   *
   * Non-positive / non-integer / non-finite limits return `[]` rather
   * than the entire file, matching the other ledger readers in this
   * class and protecting against `slice(-0.5)` → `slice(-0)` silently
   * devolving into an unbounded parse.
   *
   * # Performance note
   *
   * For very large ledgers (issue #563 follow-up), a tail-first reader
   * would avoid parsing the full file when only a recent window is
   * needed. We keep the full-scan implementation here because:
   *
   *   - the ledger is opt-in (flag off by default), so early deployments
   *     accumulate rows slowly;
   *   - telemetry rows are small (~200 bytes), so even 100k rows parse
   *     in well under a second;
   *   - the governance archive/cleanup flow can trim the ledger when
   *     size becomes a concern, reusing the existing maintenance hooks.
   *
   * Swap to a chunked tail-reader if production logs show this is a
   * hot path — leaving that work for a follow-up keeps this PR scoped
   * to correctness, not optimization.
   */
  async readBufferSurpriseEvents(
    options: { limit?: number } = {},
  ): Promise<BufferSurpriseEvent[]> {
    let raw: string;
    try {
      raw = await this.deps.readStorageSecureFile(this.deps.bufferSurpriseLedgerPath);
    } catch (err) {
      if (err instanceof SecureStoreLockedError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      throw err;
    }

    // Resolve the effective limit up front. Any non-finite / non-positive
    // value returns no rows — callers who want "everything" should OMIT
    // the `limit` key (treated as "no bound" below). We intentionally
    // reject `Infinity` too, because the slice math `events.slice(-Inf)`
    // is surprising and ambiguous; omit the key instead. Fractional
    // values <1 floor to 0, which would make `slice(-0)` return the
    // entire file — guard against that too.
    let effectiveLimit: number | null = null;
    if (options.limit !== undefined) {
      if (
        typeof options.limit !== "number" ||
        !Number.isFinite(options.limit) ||
        options.limit <= 0
      ) {
        return [];
      }
      const floored = Math.floor(options.limit);
      if (floored <= 0) return [];
      effectiveLimit = floored;
    }

    const lines = raw.split("\n");
    const events: BufferSurpriseEvent[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isValidBufferSurpriseEvent(parsed)) {
          events.push(parsed);
        }
      } catch {
        // Malformed row — fail open, skip.
      }
    }

    events.sort(
      (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
    );

    if (effectiveLimit === null) return events;
    // Slice over VALID rows, not raw lines, so malformed tails cannot
    // mask good data above them. Sort by event timestamp before slicing
    // so concurrent probe completion order cannot make an older scored
    // turn look newer than a later scored turn.
    return events.slice(-effectiveLimit);
  }

  async readCompressionGuidelineStateFile(
    filePath: string,
  ): Promise<CompressionGuidelineOptimizerState | null> {
    const isFiniteNonNegativeInteger = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
    const isValidActionSummary = (
      value: unknown,
    ): value is NonNullable<CompressionGuidelineOptimizerState["actionSummaries"]>[number] => {
      if (!value || typeof value !== "object") return false;
      const summary = value as NonNullable<CompressionGuidelineOptimizerState["actionSummaries"]>[number];
      return (
        typeof summary.action === "string" &&
        isFiniteNonNegativeInteger(summary.total) &&
        summary.outcomes !== null &&
        typeof summary.outcomes === "object" &&
        isFiniteNonNegativeInteger(summary.outcomes.applied) &&
        isFiniteNonNegativeInteger(summary.outcomes.skipped) &&
        isFiniteNonNegativeInteger(summary.outcomes.failed) &&
        summary.quality !== null &&
        typeof summary.quality === "object" &&
        isFiniteNonNegativeInteger(summary.quality.good) &&
        isFiniteNonNegativeInteger(summary.quality.poor) &&
        isFiniteNonNegativeInteger(summary.quality.unknown)
      );
    };
    const isValidRuleUpdate = (
      value: unknown,
    ): value is NonNullable<CompressionGuidelineOptimizerState["ruleUpdates"]>[number] => {
      if (!value || typeof value !== "object") return false;
      const rule = value as NonNullable<CompressionGuidelineOptimizerState["ruleUpdates"]>[number];
      return (
        typeof rule.action === "string" &&
        typeof rule.delta === "number" &&
        Number.isFinite(rule.delta) &&
        (rule.direction === "increase" || rule.direction === "decrease" || rule.direction === "hold") &&
        (rule.confidence === "low" || rule.confidence === "medium" || rule.confidence === "high") &&
        Array.isArray(rule.notes) &&
        rule.notes.every((note) => typeof note === "string")
      );
    };

    try {
      const raw = await this.deps.readStorageSecureFile(filePath);
      const parsed = JSON.parse(raw) as Partial<CompressionGuidelineOptimizerState>;
      const sourceWindow = parsed?.sourceWindow as Partial<CompressionGuidelineOptimizerState["sourceWindow"]>;
      const eventCounts = parsed?.eventCounts as Partial<CompressionGuidelineOptimizerState["eventCounts"]>;
      const activationState =
        parsed?.activationState === "draft" || parsed?.activationState === "active"
          ? parsed.activationState
          : undefined;
      const contentHash =
        typeof parsed?.contentHash === "string" && parsed.contentHash.length > 0
          ? parsed.contentHash
          : undefined;
      const actionSummaries = Array.isArray(parsed?.actionSummaries)
        ? parsed.actionSummaries.filter(isValidActionSummary)
        : undefined;
      const ruleUpdates = Array.isArray(parsed?.ruleUpdates)
        ? parsed.ruleUpdates.filter(isValidRuleUpdate)
        : undefined;
      if (
        !isFiniteNonNegativeInteger(parsed?.version) ||
        typeof parsed?.updatedAt !== "string" ||
        parsed.updatedAt.length === 0 ||
        !sourceWindow ||
        typeof sourceWindow.from !== "string" ||
        sourceWindow.from.length === 0 ||
        typeof sourceWindow.to !== "string" ||
        sourceWindow.to.length === 0 ||
        !eventCounts ||
        !isFiniteNonNegativeInteger(eventCounts.total) ||
        !isFiniteNonNegativeInteger(eventCounts.applied) ||
        !isFiniteNonNegativeInteger(eventCounts.skipped) ||
        !isFiniteNonNegativeInteger(eventCounts.failed) ||
        !isFiniteNonNegativeInteger(parsed?.guidelineVersion)
      ) {
        return null;
      }

      return {
        version: parsed.version,
        updatedAt: parsed.updatedAt,
        sourceWindow: {
          from: sourceWindow.from,
          to: sourceWindow.to,
        },
        eventCounts: {
          total: eventCounts.total,
          applied: eventCounts.applied,
          skipped: eventCounts.skipped,
          failed: eventCounts.failed,
        },
        guidelineVersion: parsed.guidelineVersion,
        ...(contentHash ? { contentHash } : {}),
        ...(activationState ? { activationState } : {}),
        ...(actionSummaries ? { actionSummaries } : {}),
        ...(ruleUpdates ? { ruleUpdates } : {}),
      };
    } catch (err) {
      if (err instanceof SecureStoreLockedError) throw err;
      if (!isErrnoCode(err, "ENOENT")) throw err;
      return null;
    }
  }

  async readQuestions(
    opts?: { unresolvedOnly?: boolean; deadlineMs?: number; onDegraded?: () => void },
  ): Promise<
    Array<{
      id: string;
      question: string;
      context: string;
      priority: number;
      resolved: boolean;
      created: string;
      filePath: string;
    }>
  > {
    const cacheKey = this.deps.questionsDir;
    const cls = this.deps.storageManagerClass;
    const filter = (all: QuestionRecord[]) =>
      opts?.unresolvedOnly ? all.filter((q) => !q.resolved) : all;
    // Hot path: a warm index is served from memory after one stat(). The
    // directory mtime is the fence for external creates/deletes/renames —
    // in-process writes already updated the index write-through. On a
    // mtime change, serve the last index while a fresh single-flight scan
    // repopulates it, so recall never blocks on the directory walk. The
    // serve is TTL-bounded: in-place external edits move no dir mtime, so
    // an expired index falls through to the legacy path, whose refresh
    // re-reads every file and republishes the index.
    const index = openQuestionsIndexes.get(cacheKey);
    if (index && Date.now() - index.loadedAtMs < cls.QUESTIONS_CACHE_TTL_MS) {
      try {
        const dirStat = await stat(this.deps.questionsDir);
        if (dirStat.mtimeMs <= index.dirMtimeMs) {
          return filter(index.sorted);
        }
        void this.questionsRefresh(cacheKey).catch(() => {});
        return filter(index.sorted);
      } catch {
        // Dir doesn't exist — the index is stale; fall through to a scan.
      }
    }

    // Post-TTL stale-serve from the index: write-through deletes the
    // legacy questionsCache entry, so an aged index must not fall
    // through to the blocking cold scan — serve it while a fresh
    // single-flight scan repopulates, bounded by the same stale-serve
    // max age as the legacy cache.
    if (index && Date.now() - index.loadedAtMs < QUESTIONS_STALE_SERVE_MAX_MS) {
      void this.questionsRefresh(cacheKey).catch(() => {});
      return filter(index.sorted);
    }

    const cached = cls.questionsCache.get(cacheKey);
    if (cached && Date.now() - cached.loadedAt < cls.QUESTIONS_CACHE_TTL_MS) {
      // Check dir mtime for cross-process invalidation — if another process
      // wrote/resolved a question, the directory mtime will be newer than loadedAt.
      try {
        const dirStat = await stat(this.deps.questionsDir);
        if (dirStat.mtimeMs <= cached.loadedAt) {
          return filter(cached.questions);
        }
      } catch {
        // Dir doesn't exist — fall through to the stale-serve + refresh below.
      }
    }

    if (cached && Date.now() - cached.loadedAt < QUESTIONS_STALE_SERVE_MAX_MS) {
      // Stale entry: serve it now and repopulate in the background. The
      // serial O(N) scan of a large questions/ dir used to block every recall
      // inside this await; staleness stays inside the TTL window the cache
      // contract already tolerates. Past QUESTIONS_STALE_SERVE_MAX_MS the
      // entry is too old to serve — fall through to the blocking read so a
      // refresh that keeps failing cannot resurrect deleted questions.
      void this.questionsRefresh(cacheKey).catch(() => {});
      return filter(cached.questions);
    }

    // Cold path (or an over-age stale entry): one single-flight scan. A
    // caller with a deadline gets [] on timeout while the scan keeps filling
    // the cache for the next call.
    const deadlineAt =
      opts?.deadlineMs !== undefined && opts.deadlineMs >= 0
        ? Date.now() + opts.deadlineMs
        : undefined;
    for (;;) {
      const generation = questionsRefreshGenerations.get(cacheKey) ?? 0;
      const refresh = this.questionsRefresh(cacheKey);
      if (deadlineAt !== undefined) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          refresh.then(
            () => "done" as const,
            () => "error" as const,
          ),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), Math.max(0, deadlineAt - Date.now()));
          }),
        ]);
        clearTimeout(timer);
        if (outcome !== "done") {
          opts?.onDegraded?.();
          return [];
        }
      }
      try {
        const questions = await refresh;
        // A write invalidated the cache while this scan ran: its snapshot
        // predates the write, so start over on the fresh scan rather than
        // serve (or cache-publish) pre-write state.
        if ((questionsRefreshGenerations.get(cacheKey) ?? 0) !== generation) continue;
        return filter(questions);
      } catch {
        opts?.onDegraded?.();
        return [];
      }
    }
  }

  /** Single-flight questionsDir scan: at most one filesystem pass per
   * directory at a time, shared by the stale-serve refresh and cold reads. */
  private questionsRefresh(cacheKey: string): Promise<QuestionRecord[]> {
    const inflight = questionsRefreshPromises.get(cacheKey);
    if (inflight) return inflight;
    const scanStartMs = Date.now();
    const generation = questionsRefreshGenerations.get(cacheKey) ?? 0;
    // Capture the directory mtime BEFORE the scan starts: a write landing
    // mid-scan advances dirStat.mtimeMs past the fence, so the next read
    // notices the stale index instead of serving a set the write never
    // landed in. Stat after the scan would mask that write behind a
    // post-scan mtime stamped into the index.
    const preScanStat = stat(this.deps.questionsDir).catch(() => null);
    const scan = Promise.all([this.scanQuestions(), preScanStat])
      .then(([sorted, dirStat]) => {
        // loadedAt is the scan START, not completion: a question written or
        // resolved while the scan ran bumps the directory mtime past it, so
        // the next read notices the stale entry instead of serving a set the
        // write never landed in. A generation bump means the cache was
        // invalidated mid-scan — drop this pre-write snapshot entirely.
        // No await inside this publish block: the generation check and
        // the index write are atomic, so a write-through during the
        // scan (which bumps the generation) cannot be overwritten by
        // this pre-write snapshot.
        if ((questionsRefreshGenerations.get(cacheKey) ?? 0) === generation) {
          this.deps.storageManagerClass.questionsCache.set(cacheKey, { questions: sorted, loadedAt: scanStartMs });
          // Warm the in-memory index from this scan so later reads skip the
          // directory walk; the pre-scan dir mtime is the fence the hot
          // path re-checks. If the dir vanished before the scan, keep the
          // last index.
          if (dirStat !== null) {
            const records = new Map<string, QuestionRecord>();
            for (const record of sorted) records.set(path.basename(record.filePath), record);
            openQuestionsIndexes.set(cacheKey, {
              records,
              sorted,
              dirMtimeMs: dirStat.mtimeMs,
              loadedAtMs: Date.now(),
            });
          }
        }
        return sorted;
      })
      .finally(() => {
        if (questionsRefreshPromises.get(cacheKey) === scan) {
          questionsRefreshPromises.delete(cacheKey);
        }
      });
    questionsRefreshPromises.set(cacheKey, scan);
    return scan;
  }

  /** Read and parse every question file. Reads run in batches of
   * normalizeMemoryReadBatchSize() — tens of thousands of files used to be
   * awaited one at a time here. */
  private async scanQuestions(): Promise<QuestionRecord[]> {
    let files: string[];
    try {
      files = await readdir(this.deps.questionsDir);
    } catch (error) {
      // A missing questions/ dir is authoritative: zero questions, not a
      // refresh failure that would leave a stale cache serving deleted
      // records forever.
      if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) return [];
      throw error;
    }
    const names = files.filter(
      (file) => !isMacOsReplicationJunkBasename(file) && file.endsWith(".md"),
    );
    const batchSize = this.deps.normalizeMemoryReadBatchSize();
    const questions: QuestionRecord[] = [];
    for (let i = 0; i < names.length; i += batchSize) {
      const batch = await Promise.all(
        names.slice(i, i + batchSize).map(async (file) => {
          const filePath = path.join(this.deps.questionsDir, file);
          const raw = await readMaybeEncryptedFile(
            filePath,
            this.deps._secureStoreKey,
            this.deps.baseDir,
          );
          return this.deps.parseQuestionFile(raw, filePath);
        }),
      );
      for (const parsed of batch) {
        if (parsed) questions.push(parsed);
      }
    }
    return questions.sort((a, b) => b.priority - a.priority);
  }
}
export { readWindowedMemories, type WindowedMemoryReadOptions, type WindowedMemoryReadResult } from "./windowed-memory-read.js";
