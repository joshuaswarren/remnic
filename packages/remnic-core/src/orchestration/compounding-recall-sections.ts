import {
  resolveConsolidationCapabilities,
  resolveConversationContextCapabilities,
  resolveRecallEnhancementCapabilities,
} from "../capabilities.js";
import {
  augmentWithCausalPreferences,
  buildQueryAwarePreferenceSection,
  consolidatePreferences,
  type ConsolidatedPreference,
  type PreferenceConsolidationOptions,
} from "../compounding/preference-consolidator.js";
import { log } from "../logger.js";
import { createRecallSectionMetricRecorder } from "../recall-qos.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";

type RecordRecallSectionMetric = ReturnType<
  typeof createRecallSectionMetricRecorder
>;

interface SectionBuildOptions {
  deps: RecallInternalDeps;
  record: RecordRecallSectionMetric;
  retrievalQuery: string;
  deadlineMs: number;
}

export async function buildCompoundingRecallSection(
  options: SectionBuildOptions,
): Promise<string | null> {
  const { deps, record, retrievalQuery, deadlineMs } = options;
  const t0 = Date.now();
  if (
    !deps.compounding ||
    !resolveRecallEnhancementCapabilities(deps.config).compoundingInject ||
    !deps.isRecallSectionEnabled("compounding", true)
  ) {
    record({
      section: "compounding",
      priority: "enrichment",
      durationMs: 0,
      deadlineMs,
      source: "skip",
      success: true,
      timing: "skip",
    });
    return null;
  }
  const maxPatterns =
    deps.getRecallSectionNumber("compounding", "maxPatterns") ?? 40;
  const maxRubrics =
    deps.getRecallSectionNumber("compounding", "maxRubrics") ?? 4;
  if (maxPatterns === 0 && maxRubrics === 0) {
    record({
      section: "compounding",
      priority: "enrichment",
      durationMs: 0,
      deadlineMs,
      source: "skip",
      success: true,
      timing: "skip(limit=0)",
    });
    return null;
  }
  const section = await deps.compounding.buildRecallSection(
    retrievalQuery,
    { maxPatterns, maxRubrics },
  );
  record({
    section: "compounding",
    priority: "enrichment",
    durationMs: Date.now() - t0,
    deadlineMs,
    source: "fresh",
    success: true,
  });
  return section;
}

interface PreferenceSectionBuildOptions extends SectionBuildOptions {
  profileStorages: StorageManager[];
}

/**
 * Consolidated preferences for these stores, or null when the section is off.
 * Shared with the startup warm-up so both use the same cache key.
 */
export async function loadIrcPreferences(
  deps: Pick<RecallInternalDeps, "config" | "isRecallSectionEnabled">,
  storages: PreferenceStorage[],
): Promise<ConsolidatedPreference[] | null> {
  const { config } = deps;
  if (
    !resolveConsolidationCapabilities(config).irc ||
    !deps.isRecallSectionEnabled("preferences", true)
  ) {
    return null;
  }
  return readConsolidatedPreferences(storages, {
    maxPreferences: config.ircMaxPreferences,
    includeCorrections: config.ircIncludeCorrections,
    minConfidence: config.ircMinConfidence,
  });
}

export async function buildIrcPreferencesRecallSection(
  options: PreferenceSectionBuildOptions,
): Promise<string | null> {
  const { deps, record, retrievalQuery, profileStorages, deadlineMs } = options;
  const t0 = Date.now();
  const config = deps.config;
  let preferences = await loadIrcPreferences(deps, profileStorages);
  if (preferences === null) {
    record({
      section: "preferences",
      priority: "enrichment",
      durationMs: 0,
      deadlineMs,
      source: "skip",
      success: true,
      timing: "skip",
    });
    return null;
  }
  if (resolveConversationContextCapabilities(config).cmcBehaviorLearning) {
    preferences = await augmentWithCausalPreferences(preferences, {
      memoryDir: config.memoryDir,
      causalTrajectoryStoreDir: config.causalTrajectoryStoreDir,
      behaviorMinFrequency: config.cmcBehaviorMinFrequency,
      behaviorMinSessions: config.cmcBehaviorMinSessions,
      behaviorConfidenceThreshold: config.cmcBehaviorConfidenceThreshold,
    });
  }
  const section = buildQueryAwarePreferenceSection(
    preferences,
    retrievalQuery,
    config.ircMaxPreferences,
  );
  record({
    section: "preferences",
    priority: "enrichment",
    durationMs: Date.now() - t0,
    deadlineMs,
    source: "fresh",
    success: true,
  });
  return section;
}

/** Consolidated preferences older than this are rebuilt in the background (#3752). */
export const PREFERENCE_REFRESH_MS = 5 * 60_000;

type PreferenceStorage = Pick<
  StorageManager,
  "dir" | "hotCacheKeyId" | "isHotCacheEnabled" | "getMemoryLifecycleVersion" | "readAllMemories" | "readMemoryByPath"
>;

/** One memory file behind a preference, and what it said when it was read. */
interface PreferenceSource {
  storage: PreferenceStorage;
  path: string;
  mark: string;
}

interface SourcedPreference {
  preference: ConsolidatedPreference;
  sources: PreferenceSource[];
}

interface PreferenceResult {
  sourced: SourcedPreference[];
  /** When the corpus was read, or 0 when a preference was left out since then. */
  loadedAt: number;
  /** The memory lifecycle version up to which every source is known to be unchanged. */
  statusVersion: string;
}

interface PreferenceEntry extends PreferenceResult {
  refresh: Promise<void> | null;
}

const preferencesByKey = new Map<string, PreferenceEntry>();
/**
 * First corpus reads in flight, by cache key. Recalls that miss while one is running wait for it instead
 * of each re-reading the whole corpus (a read takes tens of seconds on a large store, and a burst of
 * recalls multiplied that load). Each of them then checks the result against the version it sees, so a
 * deletion cannot be missed.
 */
const preferenceBuilds = new Map<string, Promise<PreferenceEntry>>();

/** Everything in a memory that decides whether it still supports its preference. */
function preferenceMark({ content, frontmatter }: MemoryFile): string {
  return JSON.stringify([frontmatter.id, frontmatter.category, frontmatter.status ?? "active", frontmatter.confidence, content]);
}

async function consolidateFrom(
  storages: PreferenceStorage[],
  options: PreferenceConsolidationOptions,
): Promise<SourcedPreference[]> {
  const memoryGroups = await Promise.all(storages.map((storage) => storage.readAllMemories()));
  const { preferences } = consolidatePreferences(memoryGroups.flat(), options);
  const sourcesById = new Map<string, PreferenceSource[]>();
  for (const id of preferences.flatMap((preference) => preference.sourceIds)) sourcesById.set(id, []);
  for (const [index, storage] of storages.entries()) {
    for (const memory of memoryGroups[index] ?? []) {
      sourcesById.get(memory.frontmatter.id)?.push({ storage, path: memory.path, mark: preferenceMark(memory) });
    }
  }
  return preferences.map((preference) => ({
    preference,
    sources: preference.sourceIds.flatMap((id) => sourcesById.get(id) ?? []),
  }));
}

/** The preferences whose memory files still say what they said. Reads only those files. */
async function withUnchangedSources(sourced: SourcedPreference[]): Promise<SourcedPreference[]> {
  const unchanged = await Promise.all(
    sourced.map(async ({ sources }) => {
      const current = await Promise.all(sources.map(({ storage, path }) => storage.readMemoryByPath(path)));
      return sources.every(({ mark }, index) => {
        const memory = current[index];
        return memory ? preferenceMark(memory) === mark : false;
      });
    }),
  );
  return unchanged.includes(false) ? sourced.filter((_, index) => unchanged[index]) : sourced;
}

/**
 * Preferences come from the whole corpus but change slowly, and a corpus
 * re-read takes tens of seconds on a large store. Recall waits for the
 * consolidation only the first time. After a deletion or status change (the
 * memory lifecycle version moved) it reads the few memory files behind the last
 * result again and leaves out each preference whose file changed, so a removed
 * or superseded preference never reaches a prompt. Extraction supersedes
 * memories all the time, so re-reading the corpus there would stall recall for
 * as long as extraction runs.
 *
 * One background rebuild starts when a preference was left out, or when the
 * result is older than {@link PREFERENCE_REFRESH_MS}. It picks up new memories
 * (#3752). The key includes each store's secure-store key identity, so a locked
 * store never receives preferences that another key decrypted. A store with the
 * hot-memories cache turned off (`hotMemoriesCacheEnabled=false`) keeps the
 * uncached behavior: every recall reads disk, and nothing is stored.
 */
export async function readConsolidatedPreferences(
  storages: PreferenceStorage[],
  options: PreferenceConsolidationOptions,
  now: number = Date.now(),
): Promise<ConsolidatedPreference[]> {
  if (storages.some((storage) => !storage.isHotCacheEnabled())) {
    return (await consolidateFrom(storages, options)).map(({ preference }) => preference);
  }
  const key = JSON.stringify([
    storages.map((storage) => [storage.dir, storage.hotCacheKeyId()]),
    options,
  ]);
  const statusOf = () => storages.map((storage) => storage.getMemoryLifecycleVersion()).join(",");
  const readCorpus = async (): Promise<PreferenceResult> => {
    // Taken before the read, so a change that lands during it is checked for afterwards.
    const statusVersion = statusOf();
    const sourced = await consolidateFrom(storages, options);
    return { sourced, statusVersion, loadedAt: Date.now() };
  };

  let entry = preferencesByKey.get(key);
  if (!entry) {
    let build = preferenceBuilds.get(key);
    if (!build) {
      build = readCorpus()
        .then((result) => {
          const built = { ...result, refresh: null };
          preferencesByKey.set(key, built);
          return built;
        })
        .finally(() => preferenceBuilds.delete(key));
      preferenceBuilds.set(key, build);
    }
    entry = await build;
  }

  const statusVersion = statusOf();
  const before = entry.sourced;
  let served = before;
  if (entry.statusVersion !== statusVersion) {
    served = await withUnchangedSources(before);
    // A rebuild may have replaced the result meanwhile. That one was not checked here.
    if (entry.sourced === before) {
      entry.sourced = served;
      entry.statusVersion = statusVersion;
      if (served !== before) entry.loadedAt = 0;
    }
  }
  if (entry.refresh === null && now - entry.loadedAt >= PREFERENCE_REFRESH_MS) {
    const stale = entry;
    stale.refresh = readCorpus()
      .then((result) => void Object.assign(stale, result))
      .catch((err) => log.debug(`preferences refresh failed (previous result kept): ${err}`))
      .finally(() => {
        stale.refresh = null;
      });
  }
  return served.map(({ preference }) => preference);
}
