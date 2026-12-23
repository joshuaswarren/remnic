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
  "dir" | "hotCacheKeyId" | "isHotCacheEnabled" | "getMemoryLifecycleVersion" | "readAllMemories"
>;

interface PreferenceEntry {
  preferences: ConsolidatedPreference[];
  loadedAt: number;
  statusVersion: string;
  refresh: Promise<void> | null;
}

const preferencesByKey = new Map<string, PreferenceEntry>();
/**
 * Cold or status-moved reads in flight, keyed by cache key plus the memory-status version the read started
 * under. Recalls that miss while one is running wait for it instead of each re-reading the whole corpus
 * (a read takes tens of seconds on a large store, and a burst of recalls multiplied that load). A recall that
 * sees a newer status version never joins an older read, so a deletion cannot be missed.
 */
const preferenceBuilds = new Map<string, Promise<ConsolidatedPreference[]>>();

async function consolidateFrom(
  storages: PreferenceStorage[],
  options: PreferenceConsolidationOptions,
): Promise<ConsolidatedPreference[]> {
  const memoryGroups = await Promise.all(storages.map((storage) => storage.readAllMemories()));
  return consolidatePreferences(memoryGroups.flat(), options).preferences;
}

/**
 * Preferences come from the whole corpus but change slowly, and a corpus
 * re-read takes tens of seconds on a large store. Recall waits for the
 * consolidation only the first time and after a deletion or status change
 * (the memory lifecycle version moved), so a removed or superseded preference
 * never reaches a prompt. Otherwise it gets the last result at once, and a
 * result older than {@link PREFERENCE_REFRESH_MS} starts one background
 * rebuild for new memories (#3752). The key includes each store's
 * secure-store key identity, so a locked store never receives preferences
 * that another key decrypted. A store with the hot-memories cache turned off
 * (`hotMemoriesCacheEnabled=false`) keeps the uncached behavior: every recall
 * reads disk, and nothing is stored.
 */
export async function readConsolidatedPreferences(
  storages: PreferenceStorage[],
  options: PreferenceConsolidationOptions,
  now: number = Date.now(),
): Promise<ConsolidatedPreference[]> {
  if (storages.some((storage) => !storage.isHotCacheEnabled())) {
    return consolidateFrom(storages, options);
  }
  const key = JSON.stringify([
    storages.map((storage) => [storage.dir, storage.hotCacheKeyId()]),
    options,
  ]);
  const statusOf = () => storages.map((storage) => storage.getMemoryLifecycleVersion()).join(",");
  const statusVersion = statusOf();
  const entry = preferencesByKey.get(key);
  if (!entry || entry.statusVersion !== statusVersion) {
    const buildKey = `${key}\u0000${statusVersion}`;
    const inflight = preferenceBuilds.get(buildKey);
    if (inflight) return inflight;
    const startedUnder = statusVersion;
    const build = (async () => {
      let version = startedUnder;
      let preferences = await consolidateFrom(storages, options);
      const after = statusOf();
      if (after !== version) {
        // A newer read may already have built the entry for this version while this one was slow: use
        // it rather than read the corpus again, and do not overwrite it with an older read's result.
        const newer = preferencesByKey.get(key);
        if (newer && newer.statusVersion === after) return newer.preferences;
        // A deletion or status change landed during the read: read once more so
        // this answer reflects it. A change during the second read leaves the
        // entry keyed to the older version, so the next recall rebuilds again.
        version = after;
        preferences = await consolidateFrom(storages, options);
      }
      preferencesByKey.set(key, { preferences, loadedAt: Date.now(), statusVersion: version, refresh: null });
      return preferences;
    })();
    preferenceBuilds.set(buildKey, build);
    try {
      return await build;
    } finally {
      if (preferenceBuilds.get(buildKey) === build) preferenceBuilds.delete(buildKey);
    }
  }
  if (entry.refresh === null && now - entry.loadedAt >= PREFERENCE_REFRESH_MS) {
    entry.refresh = (async () => {
      try {
        entry.preferences = await consolidateFrom(storages, options);
        entry.loadedAt = Date.now();
      } catch (err) {
        log.debug(`preferences refresh failed (previous result kept): ${err}`);
      } finally {
        entry.refresh = null;
      }
    })();
  }
  return entry.preferences;
}
