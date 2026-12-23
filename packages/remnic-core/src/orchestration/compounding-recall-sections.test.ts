import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

import {
  buildCompoundingRecallSection,
  buildIrcPreferencesRecallSection,
  PREFERENCE_REFRESH_MS,
  readConsolidatedPreferences,
} from "./compounding-recall-sections.js";
import type { RecallInternalDeps } from "./recall-internal-deps.js";
import { recordCausalTrajectory } from "../causal-trajectory.js";
import type { CompoundingEngine } from "../compounding/engine.js";
import { parseConfig } from "../config.js";
import { createRecallSectionMetricRecorder, type RecallSectionMetric } from "../recall-qos.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile, PluginConfig, RecallSectionConfig } from "../types.js";

function memory(content: string): MemoryFile {
  // SAFETY: consolidatePreferences reads only path, content and these frontmatter fields.
  return {
    path: `/synthetic/${content}.md`,
    content,
    frontmatter: {
      id: `memory-${content}`,
      category: "fact",
      confidence: 0.8,
      status: "active",
      created: "2026-01-01T00:00:00.000Z",
    },
  } as MemoryFile;
}

interface FakeStore {
  dir: string;
  keyId: string;
  corpus: MemoryFile[];
  reads: number;
  gate: Promise<void> | null;
  statusVersion: number;
  hotCache: boolean;
  hotCacheKeyId(): string;
  isHotCacheEnabled(): boolean;
  getMemoryLifecycleVersion(): number;
  readAllMemories(): Promise<MemoryFile[]>;
}

function fakeStore(dir: string, corpus: MemoryFile[], keyId = ""): FakeStore {
  return {
    dir,
    keyId,
    corpus,
    reads: 0,
    gate: null,
    statusVersion: 0,
    hotCache: true,
    hotCacheKeyId() {
      return this.keyId;
    },
    isHotCacheEnabled() {
      return this.hotCache;
    },
    getMemoryLifecycleVersion() {
      return this.statusVersion;
    },
    async readAllMemories() {
      this.reads += 1;
      const corpusAtCall = this.corpus;
      if (this.gate) await this.gate;
      return corpusAtCall;
    },
  };
}

const statements = (prefs: Array<{ statement: string }>): string[] => prefs.map((p) => p.statement);

test("with the hot-memories cache turned off, every recall reads disk and nothing is cached", async () => {
  const store = fakeStore("/prefs-nocache", [memory("The user likes React for dashboards.")]);
  store.hotCache = false;
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  store.corpus = [];
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "each recall reads the corpus");

  store.hotCache = true;
  store.corpus = [memory("The user likes React for dashboards.")];
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  assert.equal(store.reads, 3, "nothing was retained while the cache was off");
});

test("preferences read the corpus once, then serve the result without another corpus read", async () => {
  const store = fakeStore("/prefs-once", [memory("The user likes React for dashboards.")]);
  const first = await readConsolidatedPreferences([store], {}, Date.now());
  const second = await readConsolidatedPreferences([store], {}, Date.now());
  assert.deepEqual(statements(second), statements(first));
  assert.equal(first.length, 1);
  assert.equal(store.reads, 1, "a fresh result must not re-read the corpus");
});

test("stale preferences return at once and one background rebuild picks up new corpus content", async () => {
  const store = fakeStore("/prefs-stale", [memory("The user likes React for dashboards.")]);
  const before = await readConsolidatedPreferences([store], {}, Date.now());
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  store.corpus = [memory("The user never uses Docker for deployments.")];
  const later = Date.now() + PREFERENCE_REFRESH_MS + 1;

  const stale = await readConsolidatedPreferences([store], {}, later);
  const staleAgain = await readConsolidatedPreferences([store], {}, later);
  assert.deepEqual(statements(stale), statements(before), "recall must not wait for the slow corpus read");
  assert.deepEqual(statements(staleAgain), statements(before));
  assert.equal(store.reads, 2, "concurrent stale reads start exactly one rebuild");

  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const refreshed = await readConsolidatedPreferences([store], {}, Date.now());
  assert.deepEqual(statements(refreshed), ["The user would not prefer Docker for deployments"]);
  assert.equal(store.reads, 2);
});

test("a failed background rebuild keeps the previous preferences and retries on the next stale read", async () => {
  const store = fakeStore("/prefs-fail", [memory("The user likes React for dashboards.")]);
  const before = await readConsolidatedPreferences([store], {}, Date.now());
  const later = Date.now() + PREFERENCE_REFRESH_MS + 1;
  store.readAllMemories = async function () {
    this.reads += 1;
    throw new Error("disk gone");
  };
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, later)), statements(before));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, later)), statements(before));
  assert.equal(store.reads, 3, "the second stale read retries the rebuild");
});

test("a deletion or status change rebuilds before answering, so a removed preference never comes back", async () => {
  const store = fakeStore("/prefs-status", [memory("The user likes React for dashboards.")]);
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1);
  store.corpus = [];
  store.statusVersion += 1;
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2);
});

test("a deletion that lands during the rebuild read is reflected in the answer and the cache", async () => {
  const store = fakeStore("/prefs-midread", [memory("The user likes React for dashboards.")]);
  const read = store.readAllMemories.bind(store);
  store.readAllMemories = async () => {
    const corpusAtStart = await read();
    if (store.reads === 1) {
      store.corpus = [];
      store.statusVersion += 1;
    }
    return corpusAtStart;
  };
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "the rebuild reads again after the mid-read change");
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "the cached answer is keyed to the new version");
});

test("a different secure-store key identity never receives another key's preferences", async () => {
  const unlocked = fakeStore("/prefs-key", [memory("The user likes React for dashboards.")], "key-a");
  await readConsolidatedPreferences([unlocked], {}, Date.now());

  const locked = fakeStore("/prefs-key", [], "");
  const lockedPrefs = await readConsolidatedPreferences([locked], {}, Date.now());
  assert.deepEqual(lockedPrefs, []);
  assert.equal(locked.reads, 1, "the locked store reads its own corpus");
});

test("concurrent recalls on a cold cache share one corpus read", async () => {
  const store = fakeStore("/prefs-singleflight", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  const calls = Array.from({ length: 5 }, () => readConsolidatedPreferences([store], {}, Date.now()));
  await new Promise((resolve) => setImmediate(resolve)); // every caller is past the cache check
  assert.equal(store.reads, 1, "five waiting recalls must not each re-read the whole corpus");
  gate.resolve();
  const results = await Promise.all(calls);
  assert.equal(store.reads, 1);
  for (const result of results) assert.deepEqual(statements(result), statements(results[0]!));
  assert.equal(results[0]!.length, 1);
});

test("a failed shared corpus read rejects every waiter and the next recall starts a fresh read", async () => {
  const store = fakeStore("/prefs-singleflight-fail", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise.then(() => {
    throw new Error("disk read failed");
  });
  const waiters = [0, 1, 2].map(() =>
    readConsolidatedPreferences([store], {}, Date.now()).then(
      () => "resolved",
      (err: Error) => err.message,
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual(await Promise.all(waiters), ["disk read failed", "disk read failed", "disk read failed"]);
  assert.equal(store.reads, 1);
  store.gate = null;
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 1, "the failure is not cached");
  assert.equal(store.reads, 2);
});

test("a recall that sees a newer memory lifecycle version does not reuse an older in-flight read", async () => {
  const store = fakeStore("/prefs-singleflight-status", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  const older = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  store.statusVersion = 1; // a deletion landed: a build started under version 0 may not reflect it
  store.corpus = [];
  const newer = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(store.reads >= 2, "the newer-version recall starts its own read");
  gate.resolve();
  const [, fresh] = await Promise.all([older, newer]);
  assert.deepEqual(fresh, [], "the newer-version recall sees the deletion");
});

test("a slow older read that finishes after a newer one reuses the newer entry instead of re-reading", async () => {
  const store = fakeStore("/prefs-singleflight-late", [memory("The user likes React for dashboards.")]);
  const slow = Promise.withResolvers<void>();
  store.gate = slow.promise;
  const older = readConsolidatedPreferences([store], {}, Date.now()); // starts under status 0, blocked on `slow`
  await new Promise((resolve) => setImmediate(resolve));
  store.statusVersion = 1; // a deletion lands
  store.corpus = [];
  store.gate = null;
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), [], "the newer read sees the deletion");
  assert.equal(store.reads, 2);
  slow.resolve();
  assert.deepEqual(await older, [], "the older caller gets the answer the newer read already built");
  assert.equal(store.reads, 2, "the finishing older read must not run a third corpus read");
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "and the cache still holds the newer entry");
});

// ─── buildCompoundingRecallSection / buildIrcPreferencesRecallSection ────────

interface SectionHarness {
  deps: RecallInternalDeps;
  metrics: RecallSectionMetric[];
  record: ReturnType<typeof createRecallSectionMetricRecorder>;
  engineCalls: Array<{ query: string; opts?: { maxPatterns?: number; maxRubrics?: number } }>;
  enabledChecks: Array<[string, boolean | undefined]>;
  numberLookups: Array<[string, keyof RecallSectionConfig]>;
}

function sectionHarness(options: {
  config?: Partial<PluginConfig>;
  engine?: boolean;
  sectionEnabled?: boolean;
  numbers?: Partial<Record<keyof RecallSectionConfig, number>>;
  engineResult?: string | null;
}): SectionHarness {
  const metrics: RecallSectionMetric[] = [];
  const inner = createRecallSectionMetricRecorder({ logger: { info() {}, debug() {} } });
  const engineCalls: SectionHarness["engineCalls"] = [];
  const enabledChecks: SectionHarness["enabledChecks"] = [];
  const numberLookups: SectionHarness["numberLookups"] = [];
  const fakeEngine: Pick<CompoundingEngine, "buildRecallSection"> = {
    async buildRecallSection(query: string, opts?: { maxPatterns?: number; maxRubrics?: number }) {
      engineCalls.push({ query, opts });
      return options.engineResult === undefined ? "## Compounding\n- pattern" : options.engineResult;
    },
  };
  const fakeDeps: Pick<
    RecallInternalDeps,
    "compounding" | "config" | "isRecallSectionEnabled" | "getRecallSectionNumber"
  > = {
    // SAFETY: the section builder only calls buildRecallSection on the engine.
    compounding: options.engine === false ? undefined : (fakeEngine as CompoundingEngine),
    config: { ...parseConfig({ memoryDir: "/synthetic/sections" }), ...options.config },
    isRecallSectionEnabled(sectionId: string, defaultEnabled?: boolean) {
      enabledChecks.push([sectionId, defaultEnabled]);
      return options.sectionEnabled ?? true;
    },
    getRecallSectionNumber(sectionId: string, key: keyof RecallSectionConfig) {
      numberLookups.push([sectionId, key]);
      return options.numbers?.[key];
    },
  };
  return {
    // SAFETY: both section builders read only the four members fakeDeps defines.
    deps: fakeDeps as RecallInternalDeps,
    metrics,
    record: (metric: RecallSectionMetric) => {
      metrics.push(metric);
      return inner(metric);
    },
    engineCalls,
    enabledChecks,
    numberLookups,
  };
}

function preferenceMemory(content: string, category: "preference" | "correction", confidence = 0.8): MemoryFile {
  const built = memory(content);
  return { ...built, frontmatter: { ...built.frontmatter, category, confidence } };
}

function profileStorages(store: FakeStore): StorageManager[] {
  const view: Pick<
    StorageManager,
    "dir" | "hotCacheKeyId" | "isHotCacheEnabled" | "getMemoryLifecycleVersion" | "readAllMemories"
  > = store;
  // SAFETY: readConsolidatedPreferences uses only these five members.
  return [view as StorageManager];
}

test("compounding section is skipped without an engine, with compoundingInjectEnabled off, or with the section turned off", async () => {
  const cases: Array<[string, Parameters<typeof sectionHarness>[0]]> = [
    ["no engine", { engine: false, config: { compoundingInjectEnabled: true } }],
    ["inject off", { config: { compoundingInjectEnabled: false } }],
    ["section off", { config: { compoundingInjectEnabled: true }, sectionEnabled: false }],
  ];
  for (const [label, setup] of cases) {
    const h = sectionHarness(setup);
    const section = await buildCompoundingRecallSection({
      deps: h.deps,
      record: h.record,
      retrievalQuery: "deploy the api",
      deadlineMs: 250,
    });
    assert.equal(section, null, label);
    assert.equal(h.engineCalls.length, 0, `${label}: the engine is not asked`);
    assert.deepEqual(
      h.metrics,
      [{ section: "compounding", priority: "enrichment", durationMs: 0, deadlineMs: 250, source: "skip", success: true, timing: "skip" }],
      label,
    );
  }
});

test("compounding section asks for the compounding section with default-on and skips the engine when both limits are 0", async () => {
  const h = sectionHarness({
    config: { compoundingInjectEnabled: true },
    numbers: { maxPatterns: 0, maxRubrics: 0 },
  });
  const section = await buildCompoundingRecallSection({
    deps: h.deps,
    record: h.record,
    retrievalQuery: "deploy the api",
    deadlineMs: 250,
  });
  assert.equal(section, null);
  assert.deepEqual(h.enabledChecks, [["compounding", true]]);
  assert.deepEqual(h.numberLookups, [["compounding", "maxPatterns"], ["compounding", "maxRubrics"]]);
  assert.equal(h.engineCalls.length, 0);
  assert.equal(h.metrics.length, 1);
  assert.equal(h.metrics[0].source, "skip");
  assert.equal(h.metrics[0].timing, "skip(limit=0)");
});

test("compounding section passes the retrieval query with default limits 40/4 and returns the engine's section", async () => {
  const h = sectionHarness({ config: { compoundingInjectEnabled: true } });
  const section = await buildCompoundingRecallSection({
    deps: h.deps,
    record: h.record,
    retrievalQuery: "deploy the api",
    deadlineMs: 250,
  });
  assert.equal(section, "## Compounding\n- pattern");
  assert.deepEqual(h.engineCalls, [{ query: "deploy the api", opts: { maxPatterns: 40, maxRubrics: 4 } }]);
  assert.equal(h.metrics.length, 1);
  const [metric] = h.metrics;
  assert.equal(metric.section, "compounding");
  assert.equal(metric.source, "fresh");
  assert.equal(metric.success, true);
  assert.equal(metric.deadlineMs, 250);
  assert.equal(metric.timing, undefined);
});

test("compounding section forwards configured limits, and one zero limit still builds the section", async () => {
  const h = sectionHarness({
    config: { compoundingInjectEnabled: true },
    numbers: { maxPatterns: 0, maxRubrics: 2 },
    engineResult: null,
  });
  const section = await buildCompoundingRecallSection({
    deps: h.deps,
    record: h.record,
    retrievalQuery: "rubric only",
    deadlineMs: 100,
  });
  assert.equal(section, null, "the engine's null passes through");
  assert.deepEqual(h.engineCalls, [{ query: "rubric only", opts: { maxPatterns: 0, maxRubrics: 2 } }]);
  assert.equal(h.metrics[0].source, "fresh");
});

test("preferences section is skipped with IRC off or the section turned off, without reading the profile stores", async () => {
  const cases: Array<[string, Parameters<typeof sectionHarness>[0]]> = [
    ["irc off", { config: { ircEnabled: false } }],
    ["section off", { config: { ircEnabled: true }, sectionEnabled: false }],
  ];
  for (const [label, setup] of cases) {
    const store = fakeStore(`/irc-skip-${label}`, [preferenceMemory("The user likes React for dashboards.", "preference")]);
    const h = sectionHarness(setup);
    const section = await buildIrcPreferencesRecallSection({
      deps: h.deps,
      record: h.record,
      retrievalQuery: "React dashboards",
      deadlineMs: 300,
      profileStorages: profileStorages(store),
    });
    assert.equal(section, null, label);
    assert.equal(store.reads, 0, `${label}: no corpus read`);
    assert.deepEqual(
      h.metrics,
      [{ section: "preferences", priority: "enrichment", durationMs: 0, deadlineMs: 300, source: "skip", success: true, timing: "skip" }],
      label,
    );
  }
});

test("preferences section renders the preferences that match the query from the profile stores", async () => {
  const store = fakeStore("/irc-query", [
    preferenceMemory("The user likes React for dashboards.", "preference"),
    preferenceMemory("The user prefers tabs in Go code.", "preference"),
  ]);
  const h = sectionHarness({ config: { ircEnabled: true, cmcBehaviorLearningEnabled: false } });
  const section = await buildIrcPreferencesRecallSection({
    deps: h.deps,
    record: h.record,
    retrievalQuery: "React dashboards",
    deadlineMs: 300,
    profileStorages: profileStorages(store),
  });
  assert.ok(section, "a section is built");
  assert.match(section, /## User Preferences \(Consolidated\)/);
  assert.match(section, /React for dashboards/);
  assert.doesNotMatch(section, /Go code/, "a preference that does not match the query is left out");
  assert.deepEqual(h.enabledChecks, [["preferences", true]]);
  assert.equal(store.reads, 1);
  assert.equal(h.metrics.length, 1);
  assert.equal(h.metrics[0].section, "preferences");
  assert.equal(h.metrics[0].source, "fresh");
});

test("preferences section applies ircMinConfidence and ircIncludeCorrections to the corpus", async () => {
  const corpus = [
    preferenceMemory("The user likes React for dashboards.", "preference", 0.5),
    preferenceMemory("Use pnpm, not npm, in the dashboards repo.", "correction", 0.9),
  ];
  const strict = sectionHarness({
    config: { ircEnabled: true, cmcBehaviorLearningEnabled: false, ircMinConfidence: 0.6, ircIncludeCorrections: false },
  });
  const strictSection = await buildIrcPreferencesRecallSection({
    deps: strict.deps,
    record: strict.record,
    retrievalQuery: "dashboards",
    deadlineMs: 300,
    profileStorages: profileStorages(fakeStore("/irc-strict", corpus)),
  });
  assert.equal(strictSection, null, "the low-confidence preference and the correction are both filtered out");

  const loose = sectionHarness({
    config: { ircEnabled: true, cmcBehaviorLearningEnabled: false, ircMinConfidence: 0.3, ircIncludeCorrections: true },
  });
  const looseSection = await buildIrcPreferencesRecallSection({
    deps: loose.deps,
    record: loose.record,
    retrievalQuery: "dashboards",
    deadlineMs: 300,
    profileStorages: profileStorages(fakeStore("/irc-loose", corpus)),
  });
  assert.ok(looseSection);
  assert.match(looseSection, /React for dashboards/);
  assert.match(looseSection, /pnpm/);
});

test("preferences section adds causal behavior preferences only when cmcBehaviorLearning is on", async (t) => {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "remnic-irc-behavior-"));
  t.after(() => rm(memoryDir, { recursive: true, force: true }));
  for (let i = 0; i < 4; i++) {
    await recordCausalTrajectory({
      memoryDir,
      record: {
        schemaVersion: 1,
        trajectoryId: `traj-irc-${i}`,
        recordedAt: new Date(Date.now() - i * 86_400_000).toISOString(),
        sessionKey: `session-${i}`,
        goal: "Fix authentication error handling",
        actionSummary: "Patched login handler",
        observationSummary: "Tests pass",
        outcomeKind: "success",
        outcomeSummary: "Auth fixed",
      },
    });
  }
  const behavior = {
    ircEnabled: true,
    memoryDir,
    causalTrajectoryStoreDir: "",
    cmcBehaviorMinFrequency: 3,
    cmcBehaviorMinSessions: 2,
    cmcBehaviorConfidenceThreshold: 0.6,
  };

  const off = sectionHarness({ config: { ...behavior, cmcBehaviorLearningEnabled: false } });
  const offSection = await buildIrcPreferencesRecallSection({
    deps: off.deps,
    record: off.record,
    retrievalQuery: "authentication error handling",
    deadlineMs: 300,
    profileStorages: profileStorages(fakeStore(`${memoryDir}/off`, [])),
  });
  assert.equal(offSection, null, "no corpus preferences and no behavior learning means no section");

  const on = sectionHarness({ config: { ...behavior, cmcBehaviorLearningEnabled: true } });
  const onSection = await buildIrcPreferencesRecallSection({
    deps: on.deps,
    record: on.record,
    retrievalQuery: "authentication error handling",
    deadlineMs: 300,
    profileStorages: profileStorages(fakeStore(`${memoryDir}/on`, [])),
  });
  assert.ok(onSection, "the trajectory store yields a behavior preference");
  assert.match(onSection, /frequently works on/);
  assert.match(onSection, /Fix authentication error handling/i);
});
