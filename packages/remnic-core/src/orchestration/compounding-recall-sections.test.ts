import test, { type TestContext } from "node:test";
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
import { asRunningRecall } from "../recall-priority.js";
import { createRecallSectionMetricRecorder, type RecallSectionMetric, yieldToEventLoop } from "../recall-qos.js";
import { StorageManager } from "../storage.js";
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
  readMemoryByPath(filePath: string): Promise<MemoryFile | null>;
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
    async readMemoryByPath(filePath) {
      return this.corpus.find((candidate) => candidate.path === filePath) ?? null;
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

test("a status change elsewhere in the store never makes recall read the corpus again", async () => {
  const store = fakeStore("/prefs-unrelated", [memory("The user likes React for dashboards.")]);
  const before = await readConsolidatedPreferences([store], {}, Date.now());
  for (let i = 0; i < 5; i++) {
    store.statusVersion += 1;
    assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), before);
  }
  assert.equal(store.reads, 1);
});

test("a removed preference is left out at once, and the rebuild that fills its place is not waited for", async () => {
  const react = memory("The user likes React for dashboards.");
  const docker = memory("The user never uses Docker for deployments.");
  const store = fakeStore("/prefs-status", [react, docker]);
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 2);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  store.corpus = [{ ...react, frontmatter: { ...react.frontmatter, status: "superseded" } }, docker, memory("The user likes Svelte for dashboards.")];
  store.statusVersion += 1;

  const dockerOnly = ["The user would not prefer Docker for deployments"];
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, Date.now())), dockerOnly);
  assert.deepEqual(statements(await readConsolidatedPreferences([store], {}, Date.now())), dockerOnly);
  assert.equal(store.reads, 2, "one rebuild runs in the background");

  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await readConsolidatedPreferences([store], {}, Date.now())).length, 2, "the replacement is picked up");
  assert.equal(store.reads, 2);
});

test("a rebuild that began before a deletion does not bring the preference back", async () => {
  const store = fakeStore("/prefs-overtaken", [memory("The user likes React for dashboards.")]);
  await readConsolidatedPreferences([store], {}, Date.now());
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  await readConsolidatedPreferences([store], {}, Date.now() + PREFERENCE_REFRESH_MS + 1);
  assert.equal(store.reads, 2, "the rebuild has read the preference");
  store.corpus = [];
  store.statusVersion += 1;
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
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
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await readConsolidatedPreferences([store], {}, Date.now()), []);
  assert.equal(store.reads, 2, "one background rebuild, then the cached answer is current");
});

/** Every look at the clock takes 1 ms, so a slice holds as many memories on a busy host as on an idle one. */
function tickingClock(t: TestContext): void {
  let nowMs = 0;
  t.mock.method(performance, "now", () => (nowMs += 1));
}

/** Memories that count how often their text is read, in total and at most within one event-loop turn. */
function countedCorpus(size: number, text: (index: number) => string) {
  const reads = { total: 0, inTurn: 0, mostInTurn: 0 };
  const corpus = Array.from({ length: size }, (_, index) => {
    const entry = memory(text(index));
    const { content } = entry;
    return Object.defineProperty(entry, "content", {
      get() {
        if (reads.inTurn === 0) setImmediate(() => { reads.inTurn = 0; });
        reads.total += 1;
        reads.inTurn += 1;
        reads.mostInTurn = Math.max(reads.mostInTurn, reads.inTurn);
        return content;
      },
    });
  });
  return { corpus, reads };
}

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await yieldToEventLoop();
}

const plainFact = (index: number) => `Build ${index} finished in the usual time.`;

test("a corpus scan lets other work in after a few memories, however large the store is", async (t) => {
  tickingClock(t);
  for (const size of [200, 2_000]) {
    const { corpus, reads } = countedCorpus(size, plainFact);
    assert.deepEqual(await readConsolidatedPreferences([fakeStore(`/prefs-sliced-${size}`, corpus)], {}, Date.now()), []);
    assert.ok(reads.total >= size, "every memory was read");
    assert.ok(reads.mostInTurn <= 20, `${reads.mostInTurn} reads in one turn of a store of ${size}`);
  }
});

test("a warmup scan stands still while a recall runs that does not need it", async (t) => {
  tickingClock(t);
  const { corpus, reads } = countedCorpus(500, plainFact);
  const answer = Promise.withResolvers<void>();
  const recall = asRunningRecall(() => answer.promise);
  const warmup = readConsolidatedPreferences([fakeStore("/prefs-gives-way", corpus)], {}, Date.now(), "warmup");
  await turns(5);
  const before = reads.total;
  await turns(100);
  assert.equal(reads.total, before, "the scan went on during the recall");
  assert.ok(before <= 20, `${before} reads before the scan gave way`);
  answer.resolve();
  await recall;
  await warmup;
  assert.ok(reads.total >= 500);
});

test("a recall that needs a warmup scan is not held up by it standing still", async (t) => {
  tickingClock(t);
  // Standing still ends by a timer or with the recall. No timer fires here, so waiting for each other would hang.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { corpus } = countedCorpus(500, (index) => (index === 400 ? "The user likes React for dashboards." : plainFact(index)));
  const store = fakeStore("/prefs-joined", corpus);
  const other = Promise.withResolvers<void>();
  const otherRecall = asRunningRecall(() => other.promise);
  const warmup = readConsolidatedPreferences([store], {}, Date.now(), "warmup");
  await turns(20);
  let answered: string[] | undefined;
  const recall = asRunningRecall(async () => {
    answered = statements(await readConsolidatedPreferences([store], {}, Date.now()));
  });
  await turns(1_000);
  assert.equal(answered?.length, 1, "the recall got its preferences while both recalls were running");
  assert.equal(store.reads, 1, "it joined the warmup scan");
  other.resolve();
  await Promise.all([otherRecall, recall, warmup]);
});

test("a write during a paused scan makes it neither skip a memory nor keep a deleted one", async (t) => {
  tickingClock(t);
  const kept = memory("The user likes React for dashboards.");
  const deleted = memory("The user likes Vim for quick edits.");
  const corpus = Array.from({ length: 200 }, (_, index) => memory(plainFact(index)));
  corpus[40] = kept;
  corpus[41] = deleted;
  const store = fakeStore("/prefs-write-while-paused", corpus);
  const scan = readConsolidatedPreferences([store], {}, Date.now());
  await turns(3);
  // The cache changes its list in place, so everything behind the removed memories moves up.
  corpus.splice(41, 1);
  corpus.splice(0, 40);
  store.statusVersion += 1;
  assert.deepEqual((await scan).flatMap((preference) => preference.sourceIds), [kept.frontmatter.id]);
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

test("recalls that wait for a first read a deletion overtook all see the deletion", async () => {
  const store = fakeStore("/prefs-singleflight-status", [memory("The user likes React for dashboards.")]);
  const gate = Promise.withResolvers<void>();
  store.gate = gate.promise;
  const older = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  store.statusVersion = 1; // a deletion landed: the read in flight does not reflect it
  store.corpus = [];
  const newer = readConsolidatedPreferences([store], {}, Date.now());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.reads, 1, "the second recall waits for the same read");
  gate.resolve();
  assert.deepEqual(await Promise.all([older, newer]), [[], []]);
});

test("on a real store, only a change to a preference's own file changes the answer", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "prefs-real-store-"));
  try {
    const storage = new StorageManager(dir);
    await storage.ensureDirectories();
    const react = await storage.writeMemory("preference", "The user likes React for dashboards.", { source: "conversation" });
    const older = await storage.writeMemory("fact", "The launch port is 8312.", { source: "conversation" });
    const newer = await storage.writeMemory("fact", "The launch port is 9000.", { source: "conversation" });
    const before = await readConsolidatedPreferences([storage], {});
    assert.deepEqual(before.map((preference) => preference.sourceIds), [[react.id]]);

    let corpusReads = 0;
    const readAllMemories = storage.readAllMemories.bind(storage);
    storage.readAllMemories = (options) => {
      corpusReads += 1;
      return readAllMemories(options);
    };
    const reactFile = await storage.getMemoryById(react.id);
    assert.ok(reactFile);
    assert.equal(
      await storage.flushAccessTracking([
        { memoryId: react.id, memoryPath: reactFile.path, newCount: 3, lastAccessed: "2026-01-02T00:00:00.000Z" },
      ]),
      1,
    );
    assert.ok(await storage.supersedeMemory(older.id, newer.id, "the port changed"));
    corpusReads = 0;
    assert.deepEqual(await readConsolidatedPreferences([storage], {}), before);
    assert.equal(corpusReads, 0, "neither an access count nor another memory's status concerns the preference");

    const svelte = await storage.writeMemory("preference", "The user likes Svelte for dashboards.", { source: "conversation" });
    assert.ok(await storage.supersedeMemory(react.id, svelte.id, "the preference changed"));
    const after = await readConsolidatedPreferences([storage], {});
    assert.ok(!after.some((preference) => preference.sourceIds.includes(react.id)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    "dir" | "hotCacheKeyId" | "isHotCacheEnabled" | "getMemoryLifecycleVersion" | "readAllMemories" | "readMemoryByPath"
  > = store;
  // SAFETY: readConsolidatedPreferences uses only these six members.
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
