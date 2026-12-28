/**
 * recall-stress-fixture.ts — cold recall under concurrent reads, writes and
 * extraction, on one shared memory store.
 *
 * The sibling latency fixtures time one recall at a time on an idle store.
 * This one asks what a recall costs while the store is busy, which is when the
 * memory projection's journal mode (#3978), cross-process cache invalidation
 * (#3981) and main-thread blocking decide the answer. No network, no model, no
 * `qmd` binary.
 *
 * What a run does:
 * - Seeds a store of `corpusSize` fact memories and `ruleCount` rules with
 *   source memories, builds the memory projection, then leaves a few rule
 *   sources deleted and a few newer than the projection.
 * - Runs every scenario below in two recall modes. `interactive` has QMD down,
 *   so the answer must come from the projection's FTS5 index. `full` is the
 *   whole recall pipeline with QMD answered by an instant stub, so the numbers
 *   are the part Remnic owns.
 * - Issues recalls open-loop: each one has a scheduled time, and its response
 *   time counts from that time. A recall that could not start because the
 *   event loop was blocked is charged for the wait instead of vanishing from
 *   the numbers.
 * - Every recall asks about a subject no earlier recall asked about, under a
 *   new session key, so nothing is answered from a cached recall.
 *
 * Scenarios (see {@link STRESS_SCENARIOS}): no load, four recalls at once,
 * in-process memory writes, in-process extraction runs with a stubbed
 * extractor, a second process holding a write transaction on the projection,
 * the forked projection rebuild the server itself schedules, a second process
 * writing memories and rules, and all of these together. Legs run in a fixed
 * order on the one store, so later legs see what earlier ones wrote.
 *
 * What it reports per leg: response-time percentiles, the same with the time
 * the main thread waited for a core taken out (Linux), how many recalls missed
 * the budget, and for the slowest of those what the thread was doing. A recall
 * that is fast because it did not find the memory, or because it answered from
 * another source, is counted and not hidden.
 *
 * Out of scope: consolidation is off (it needs a model), and QMD's own latency
 * is external.
 */

import { type ChildProcess, fork } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { EngramAccessService } from "../access-service.js";
import { parseConfig } from "../config.js";
import { computeContentHash } from "../content-hash.js";
import { rebuildMemoryProjection } from "../maintenance/rebuild-memory-projection.js";
import { bumpMemoryCorpusVersionForDir } from "../memory-corpus-version.js";
import { getMemoryProjectionPath } from "../memory-projection-store.js";
import { forkProjectionRebuild } from "../orchestration/projection-rebuild-schedule.js";
import { Orchestrator } from "../orchestrator.js";
import { openBetterSqlite3 } from "../runtime/better-sqlite.js";
import type { BufferTurn, ExtractionResult, QmdSearchResult } from "../types.js";
import { composeMemoryEnvelope } from "../write-envelope.js";
import {
  type ForeignCommand,
  type ForeignMessage,
  RECALL_STRESS_FOREIGN_FLAG,
} from "./recall-stress-foreign-process.js";
import {
  type CapturedCpuProfile,
  LoopStallMonitor,
  percentile,
  startCpuProfile,
  ThreadSchedReader,
  topFramesInWindows,
  type WindowProfile,
} from "./recall-stress-probes.js";

/** The cold-recall budget every leg is measured against. */
export const RECALL_STRESS_BUDGET_MS = 200;

/** Event-loop turns at or above this are recorded as stalls. */
export const LOOP_STALL_THRESHOLD_MS = 25;

export const STRESS_MODES = ["interactive", "full"] as const;
export type StressMode = (typeof STRESS_MODES)[number];

export const STRESS_SCENARIOS = [
  "baseline",
  "readers",
  "writes",
  "extraction",
  "projection_writer",
  "projection_rebuild",
  "foreign_writer",
  "combined",
] as const;
export type StressScenario = (typeof STRESS_SCENARIOS)[number];

export type StressActor = "writes" | "extraction" | "projection_writer" | "projection_rebuild" | "foreign_writer";

/** The source a recall must report for its mode; anything else is off the measured path. */
export const REQUIRED_SOURCE = { interactive: "local_fts5", full: "hot_qmd" } satisfies Record<StressMode, string>;

// Load shape. A stress, not a traffic model: each actor is as busy as its real
// counterpart gets in a burst, held for the whole leg.
const IN_PROCESS_WRITE_PAUSE_MS = 100;
const EXTRACTION_PAUSE_MS = 50;
const EXTRACTION_FACTS = 4;
/**
 * Entities every extraction run may update. They are written while the store
 * is still empty, so a leg pays for a new entity only when it means to: the
 * first extraction run of each leg introduces one, the rest update these.
 * No name ends in a number: such names are merged into one entity and start a
 * whole-store migration on every write (#3996).
 */
const KNOWN_ENTITIES = ["Aurora Gateway", "Harbor Ledger", "Quartz Relay"];
// Longer than the budget on purpose: a recall that waits for this lock misses it.
const PROJECTION_HOLD_MS = 300;
const PROJECTION_GAP_MS = 300;
const FOREIGN_WRITE_PAUSE_MS = 100;
const FOREIGN_RULE_EVERY = 5;
const QMD_STUB_RESULTS = 24;
const SPIKES_PER_LEG = 12;
const CORPUS_SPAN_DAYS = 90;
const UNPROJECTED_RULE_SOURCES = 5;
/**
 * A leg keeps recalling past its planned arrivals until each of its actors has
 * finished a cycle, up to this many times the plan: a forked rebuild takes
 * seconds, the other actors well under one. An actor that still has not
 * finished shows zero cycles in the report.
 */
const REBUILD_LEG_STRETCH = 16;
const ACTOR_LEG_STRETCH = 2;
const TEMPLATE_BODY = "RECALL-STRESS-TEMPLATE-BODY";

interface ScenarioPlan {
  /** Recalls issued at each arrival. */
  readers: number;
  actors: readonly StressActor[];
}

const SCENARIO_PLANS = {
  baseline: { readers: 1, actors: [] },
  readers: { readers: 4, actors: [] },
  writes: { readers: 1, actors: ["writes"] },
  extraction: { readers: 1, actors: ["extraction"] },
  projection_writer: { readers: 1, actors: ["projection_writer"] },
  projection_rebuild: { readers: 1, actors: ["projection_rebuild"] },
  foreign_writer: { readers: 1, actors: ["foreign_writer"] },
  combined: {
    readers: 2,
    actors: ["writes", "extraction", "projection_writer", "projection_rebuild", "foreign_writer"],
  },
} satisfies Record<StressScenario, ScenarioPlan>;

function legStretch(actors: readonly StressActor[]): number {
  if (actors.includes("projection_rebuild")) return REBUILD_LEG_STRETCH;
  return actors.length > 0 ? ACTOR_LEG_STRETCH : 1;
}

export interface RecallStressOptions {
  /** Fact memories in the store. Must cover one subject per recall. */
  corpusSize?: number;
  /** Rules with a source memory each. */
  ruleCount?: number;
  /** Recall arrivals per leg; a leg with several readers issues that many recalls per arrival. */
  samplesPerLeg?: number;
  /** Time between arrivals. */
  recallIntervalMs?: number;
  modes?: readonly StressMode[];
  scenarios?: readonly StressScenario[];
  budgetMs?: number;
  /** Profile the main thread and attribute the over-budget recall windows. */
  cpuProfile?: boolean;
  onProgress?: (line: string) => void;
}

export interface Distribution {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export type SpikeCause = "host_scheduler" | "loop_stall" | "main_thread_cpu" | "off_thread_wait";

/** One recall that missed the budget, with what the main thread did meanwhile. */
export interface StressSpike {
  responseMs: number;
  /** Response time minus the time the main thread waited for a core. */
  hostAdjustedMs: number | null;
  /** Scheduled time to actual start: the event loop was not free. */
  startDelayMs: number;
  /** Main-thread CPU between start and end, all work on the thread included. */
  cpuMs: number | null;
  runQueueMs: number | null;
  longestStallMs: number;
  /** Actors with a cycle that overlapped the recall. */
  overlapping: StressActor[];
  sources: string[];
  /** The slowest pipeline phases the recall reported, e.g. `verifiedRules=233ms`. */
  slowestPhases: string[];
  cause: SpikeCause;
}

export interface StressLegReport {
  name: string;
  mode: StressMode;
  scenario: StressScenario;
  readers: number;
  samples: number;
  /** Recalls that threw. */
  errors: number;
  /** Recalls whose result did not include the memory that was asked for. */
  unanswered: number;
  /** Recalls answered without the source the mode requires. */
  offPath: number;
  /** Recalls counted in any of the three above; one recall can be in two. */
  wrong: number;
  response: Distribution;
  hostAdjusted: Distribution | null;
  overBudget: number;
  overBudgetHostAdjusted: number | null;
  wallMs: number;
  /** Main-thread totals over the leg. */
  mainThread: { cpuMs: number; runQueueMs: number } | null;
  stalls: { count: number; longestMs: number; totalMs: number };
  actorCycles: Partial<Record<StressActor, number>>;
  /** The longest completed cycle per actor, in ms. */
  actorLongestMs: Partial<Record<StressActor, number>>;
  actorFailures: Partial<Record<StressActor, number>>;
  /** The error message of each actor's first failed cycle in the leg. */
  actorFailureReasons: Partial<Record<StressActor, string>>;
  /** Recalls whose window overlapped at least one actor cycle. */
  recallsUnderLoad: number;
  spikes: StressSpike[];
  spikeCauses: Partial<Record<SpikeCause, number>>;
  /** Where the main thread spent the over-budget windows; only with `cpuProfile`. */
  profile?: WindowProfile;
}

export interface RecallStressReport {
  budgetMs: number;
  corpusSize: number;
  ruleCount: number;
  samplesPerLeg: number;
  recallIntervalMs: number;
  /** Journal mode of the projection as this build writes it. */
  journalMode: string;
  /** False where per-thread accounting is unavailable: host-adjusted numbers are then null. */
  threadAccounting: boolean;
  host: { platform: string; cpus: number; loadAverage: number[] };
  setupMs: { seed: number; projection: number };
  /** The first recall of each mode in this process: nothing warm. One sample each. */
  firstRecallMs: Partial<Record<StressMode, number>>;
  /** Requests that reached the stub model endpoint. The fixture needs none. */
  modelCalls: number;
  legs: StressLegReport[];
}

export interface SubjectMemory {
  id: string;
  path: string;
}

interface ActorEvent {
  actor: StressActor;
  startMs: number;
  endMs: number;
}

interface Sample {
  scheduledAtMs: number;
  startedAtMs: number;
  endedAtMs: number;
  cpuMs: number | null;
  runQueueMs: number | null;
  answered: boolean;
  sources: string[];
  timings: Record<string, string>;
  error?: string;
}

/**
 * Every word of the query is in the subject's memory, so the projection's FTS5
 * index finds exactly that memory and a recall that returns another one has
 * left the measured path. A question in natural language does not qualify: on
 * the local path it matches no row on all its words and falls back to an
 * unranked window (#3998), which is a retrieval problem this fixture does not
 * measure.
 */
export function recallQuery(subject: number): string {
  return `Subject${subject} launch protocol`;
}

const WORD_STEMS = ["kestrel", "marble", "lantern", "orbit", "velvet", "quartz", "harbor", "cinder"];
const WORDS_PER_MEMORY = 14;

/**
 * Deterministic corpus line: the subject, then words drawn from 4096 by a
 * generator seeded with the subject number. Two memories share almost no
 * words, as in a real store. Memories that differ in one number only would be
 * merged by recall's duplicate-claim pass, and every leg would measure that.
 */
function subjectContent(subject: number): string {
  let state = (subject * 2654435761 + 0x9e3779b9) >>> 0;
  const words: string[] = [];
  for (let index = 0; index < WORDS_PER_MEMORY; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const pick = state >>> 20;
    words.push(`${WORD_STEMS[pick % WORD_STEMS.length]}${(pick >>> 3).toString(36)}`);
  }
  return `Subject${subject} launch protocol notes: ${words.join(" ")}.`;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

function distribution(values: readonly number[]): Distribution {
  return {
    p50: round1(percentile(values, 0.5)),
    p95: round1(percentile(values, 0.95)),
    p99: round1(percentile(values, 0.99)),
    max: round1(percentile(values, 1)),
  };
}

/**
 * Clone one memory the storage layer wrote into `corpusSize` valid ones. Going
 * through `writeMemory` for each would take minutes at the sizes that matter;
 * cloning a real file keeps the frontmatter exactly what this build writes.
 */
async function seedSubjects(orchestrator: Orchestrator, corpusSize: number): Promise<SubjectMemory[]> {
  const written = await orchestrator.storage.writeSealedMemory(
    composeMemoryEnvelope({ category: "fact", content: TEMPLATE_BODY }, { source: "recall-stress-fixture" }),
  );
  const templatePath = written.memory?.path;
  const created = written.memory?.frontmatter.created;
  if (!templatePath || !created) throw new Error("the template memory was not written");
  const template = await readFile(templatePath, "utf8");
  const templateHash = computeContentHash(TEMPLATE_BODY);
  for (const part of [written.id, created, `contentHash: ${templateHash}`, TEMPLATE_BODY]) {
    if (!template.includes(part)) {
      throw new Error("the memory file format changed: the stress corpus cannot be cloned from the template");
    }
  }
  await rm(templatePath);

  const factsRoot = path.dirname(path.dirname(templatePath));
  const stepMs = Math.max(1, Math.floor((CORPUS_SPAN_DAYS * 86_400_000) / corpusSize));
  const newestMs = Date.now() - 60_000;
  const subjects = new Array<SubjectMemory>(corpusSize);
  for (let start = 0; start < corpusSize; start += 256) {
    const batch = Array.from({ length: Math.min(256, corpusSize - start) }, (_, offset) => {
      const subject = start + offset;
      const atMs = newestMs - subject * stepMs;
      const iso = new Date(atMs).toISOString();
      // The id carries its timestamp and the file sits in that day's directory,
      // which is where `writeMemory` puts a memory with this id.
      const id = `fact-${atMs}-00000000-0000-4000-8000-${subject.toString(16).padStart(12, "0")}`;
      const body = subjectContent(subject);
      const markdown = template
        .replaceAll(written.id, id)
        .replaceAll(created, iso)
        .replace(templateHash, computeContentHash(body))
        .replace(TEMPLATE_BODY, body);
      return { subject, id, dir: path.join(factsRoot, iso.slice(0, 10)), markdown };
    });
    for (const dir of new Set(batch.map((entry) => entry.dir))) await mkdir(dir, { recursive: true });
    await Promise.all(batch.map(async (entry) => {
      const filePath = path.join(entry.dir, `${entry.id}.md`);
      await writeFile(filePath, entry.markdown);
      subjects[entry.subject] = { id: entry.id, path: filePath };
    }));
  }
  return subjects;
}

async function writeRule(orchestrator: Orchestrator, label: string): Promise<string> {
  const source = await orchestrator.storage.writeSealedMemory(
    composeMemoryEnvelope(
      { category: "fact", content: `Episode ${label}: the Topic${label} release waited for the review to finish.` },
      { source: "recall-stress-fixture" },
    ),
    { memoryKind: "episode" },
  );
  await orchestrator.storage.writeSealedMemory(
    composeMemoryEnvelope(
      { category: "rule", content: `IF the Topic${label} release is pending THEN wait for the review of ${label} to finish.` },
      { source: "semantic-rule-promotion" },
    ),
    { memoryKind: "note", sourceMemoryId: source.id },
  );
  const sourcePath = source.memory?.path;
  if (!sourcePath) throw new Error(`rule source ${label} was not written`);
  return sourcePath;
}

/** Fill an empty store with subjects and rules, and build its projection as a scheduled rebuild leaves it. */
export async function buildStressStore(
  orchestrator: Orchestrator,
  memoryDir: string,
  corpusSize: number,
  ruleCount: number,
): Promise<{ subjects: SubjectMemory[]; setupMs: RecallStressReport["setupMs"] }> {
  const seedStartMs = performance.now();
  const subjects = await seedSubjects(orchestrator, corpusSize);
  const sourcePaths: string[] = [];
  for (let rule = 0; rule < ruleCount; rule += 1) sourcePaths.push(await writeRule(orchestrator, `seed${rule}`));
  // One rule in twenty points at a source that is gone.
  for (let rule = 0; rule < ruleCount; rule += 20) await rm(sourcePaths[rule] ?? "");
  const seedMs = performance.now() - seedStartMs;

  const projectionStartMs = performance.now();
  await rebuildMemoryProjection({ memoryDir, storage: orchestrator.storage, dryRun: false });
  const projectionMs = performance.now() - projectionStartMs;
  // A few rule sources newer than the projection, as after any write since the last rebuild.
  for (let rule = 0; rule < Math.min(UNPROJECTED_RULE_SOURCES, ruleCount); rule += 1) await writeRule(orchestrator, `late${rule}`);
  bumpMemoryCorpusVersionForDir(memoryDir);
  return { subjects, setupMs: { seed: Math.round(seedMs), projection: Math.round(projectionMs) } };
}

/** A loopback endpoint in place of the model API: nothing leaves the host, and calls are counted. */
async function startModelStub(): Promise<{ url: string; calls: () => number; close: () => Promise<void> }> {
  let calls = 0;
  const server = http.createServer((request, response) => {
    calls += 1;
    request.resume();
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "the recall stress fixture has no model" } }));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  // SAFETY: a TCP server bound to a host and port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls: () => calls,
    close: async () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

/** The second process: forked once, told per leg which actors to run. */
export class ForeignProcess {
  private stopped: (() => void) | undefined;
  private stopping: Promise<void> | undefined;

  private constructor(private readonly child: ChildProcess) {}

  static async start(onEvent: (message: ForeignMessage & { type: "event" }) => void): Promise<ForeignProcess> {
    const modulePath = fileURLToPath(new URL("./recall-stress-foreign-process.ts", import.meta.url));
    // The child loads TypeScript sources the way this process does. Debugger
    // and profiler flags stay with the parent.
    const execArgv = process.execArgv.filter((arg) => !arg.startsWith("--inspect") && !arg.startsWith("--cpu-prof"));
    if (!execArgv.some((arg) => arg.includes("tsx"))) execArgv.unshift("--import", "tsx");
    const child = fork(modulePath, [RECALL_STRESS_FOREIGN_FLAG], {
      execArgv,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const foreign = new ForeignProcess(child);
    const ready = Promise.withResolvers<void>();
    child.once("error", ready.reject);
    child.once("exit", (code) => ready.reject(new Error(`the second process exited ${code ?? "null"} before it was ready`)));
    child.on("message", (raw) => {
      // SAFETY: the only sender is recall-stress-foreign-process.ts, which posts ForeignMessage values.
      const message = raw as ForeignMessage;
      if (message.type === "ready") ready.resolve();
      else if (message.type === "event") onEvent(message);
      else foreign.stopped?.();
    });
    await ready.promise;
    return foreign;
  }

  command(command: ForeignCommand): void {
    this.child.send(command);
  }

  /** Stops every actor in the child. A leg with two of them stops both with one request. */
  stop(): Promise<void> {
    if (!this.stopping) {
      const done = Promise.withResolvers<void>();
      this.stopped = () => {
        this.stopping = undefined;
        done.resolve();
      };
      this.stopping = done.promise;
      this.command({ type: "stop" });
    }
    return this.stopping;
  }

  dispose(): void {
    this.child.removeAllListeners("exit");
    this.child.kill();
  }
}

interface Harness {
  orchestrator: Orchestrator;
  service: EngramAccessService;
  memoryDir: string;
  subjects: SubjectMemory[];
  foreign: ForeignProcess;
  sched: ThreadSchedReader;
  events: ActorEvent[];
  failures: Map<StressActor, number>;
  failureReasons: Map<StressActor, string>;
  nextSubject: () => number;
  /** Makes the next extraction run report an entity the store has not seen. */
  introduceEntity: () => void;
  /** True once the running leg has issued its planned arrivals. */
  legPlanMet: boolean;
  samplesPerLeg: number;
  recallIntervalMs: number;
  budgetMs: number;
}

/**
 * Run `cycle` back to back until stopped; each completed cycle is one event.
 * `onceIsEnough` is for a cycle that takes longer than the leg: it is not
 * started again once the leg has what it planned, so the leg does not end by
 * waiting out a cycle nobody measures.
 */
function startInProcessActor(
  harness: Harness,
  actor: StressActor,
  pauseMs: number,
  cycle: (count: number) => Promise<void>,
  onceIsEnough = false,
): () => Promise<void> {
  let active = true;
  let count = 0;
  const loop = (async () => {
    while (active && !(onceIsEnough && count > 0 && harness.legPlanMet)) {
      const startMs = performance.now();
      count += 1;
      try {
        await cycle(count);
        harness.events.push({ actor, startMs, endMs: performance.now() });
      } catch (error) {
        harness.failures.set(actor, (harness.failures.get(actor) ?? 0) + 1);
        if (!harness.failureReasons.has(actor)) {
          harness.failureReasons.set(actor, error instanceof Error ? error.message : String(error));
        }
      }
      await sleep(pauseMs);
    }
  })();
  return async () => {
    active = false;
    await loop;
  };
}

function startActor(harness: Harness, actor: StressActor, leg: string): () => Promise<void> {
  const { orchestrator, memoryDir, foreign } = harness;
  switch (actor) {
    case "writes":
      return startInProcessActor(harness, actor, IN_PROCESS_WRITE_PAUSE_MS, async (count) => {
        await orchestrator.storage.writeSealedMemory(composeMemoryEnvelope(
          { category: "fact", content: `In-process note ${leg} ${count}: Topic${count} tracks its own release notes.` },
          { source: "recall-stress-fixture" },
        ));
      });
    case "extraction":
      harness.introduceEntity();
      return startInProcessActor(harness, actor, EXTRACTION_PAUSE_MS, (count) =>
        extractOnce(orchestrator, `stress-extraction-${leg}`, count));
    case "projection_rebuild":
      // The server's own scheduled rebuild: a forked runner that builds a side
      // file and swaps it in.
      return startInProcessActor(harness, actor, 0, async () => {
        await forkProjectionRebuild({ memoryDir, defaultNamespace: "default", now: new Date() });
      }, true);
    case "projection_writer":
      foreign.command({ type: "start", actor, memoryDir, holdMs: PROJECTION_HOLD_MS, gapMs: PROJECTION_GAP_MS });
      return () => foreign.stop();
    case "foreign_writer":
      foreign.command({
        type: "start",
        actor: "store_writer",
        memoryDir,
        intervalMs: FOREIGN_WRITE_PAUSE_MS,
        ruleEvery: FOREIGN_RULE_EVERY,
      });
      return () => foreign.stop();
  }
}

/** One extraction run through the real run boundary; the stubbed engine decides what it "found". */
async function extractOnce(orchestrator: Orchestrator, sessionKey: string, round: number): Promise<void> {
  const timestamp = new Date().toISOString();
  const turns: BufferTurn[] = [
    { role: "user", content: `Please remember round ${round} of ${sessionKey}.`, timestamp, sessionKey },
    { role: "assistant", content: "Noted.", timestamp, sessionKey },
  ];
  const result = await orchestrator.runExtraction(turns, {
    skipCharThreshold: true,
    skipUserTurnThreshold: true,
    bufferKey: sessionKey,
  });
  if (result.status !== "completed" || result.persistedCount === 0) {
    throw new Error(`extraction ${round} of ${sessionKey} persisted nothing`);
  }
}

/** `12ms` and `2ms (cached)` are phase durations; `skip`, plan names and the total are not. */
function slowestPhases(timings: Record<string, string>, limit = 3): string[] {
  const phases: Array<[string, number]> = [];
  for (const [name, value] of Object.entries(timings)) {
    if (name === "total") continue;
    const ms = Number.parseInt(value, 10);
    if (Number.isFinite(ms) && value.slice(String(ms).length, String(ms).length + 2) === "ms") phases.push([name, ms]);
  }
  return phases.sort((a, b) => b[1] - a[1]).slice(0, limit).filter(([, ms]) => ms > 0).map(([name, ms]) => `${name}=${ms}ms`);
}

async function recallOnce(harness: Harness, mode: StressMode, scheduledAtMs: number): Promise<Sample> {
  const subject = harness.nextSubject();
  const startedAtMs = performance.now();
  const before = harness.sched.read();
  let answered = false;
  let sources: string[] = [];
  let timings: Record<string, string> = {};
  let error: string | undefined;
  try {
    const response = await harness.service.recall({
      query: recallQuery(subject),
      sessionKey: `stress-recall-${subject}`,
      interactiveRecall: mode === "interactive",
    });
    answered = response.memoryIds.includes(harness.subjects[subject]?.id ?? "");
    sources = response.sourcesUsed ?? [];
    timings = response.timings ?? {};
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const endedAtMs = performance.now();
  const after = harness.sched.read();
  return {
    scheduledAtMs,
    startedAtMs,
    endedAtMs,
    cpuMs: before && after ? after.cpuMs - before.cpuMs : null,
    runQueueMs: before && after ? after.runQueueMs - before.runQueueMs : null,
    answered,
    sources,
    timings,
    error,
  };
}

async function runLeg(
  harness: Harness,
  mode: StressMode,
  scenario: StressScenario,
): Promise<{ report: StressLegReport; windows: Array<{ startMs: number; endMs: number }> }> {
  const plan: ScenarioPlan = SCENARIO_PLANS[scenario];
  const name = `${mode}/${scenario}`;
  // One untimed recall absorbs what the previous leg left to settle.
  await recallOnce(harness, mode, performance.now());
  harness.events.length = 0;
  harness.failures.clear();
  harness.failureReasons.clear();
  harness.legPlanMet = false;

  const stops = plan.actors.map((actor) => startActor(harness, actor, `${mode}-${scenario}`));
  const monitor = new LoopStallMonitor(harness.sched, LOOP_STALL_THRESHOLD_MS);
  monitor.start();
  const schedAtStart = harness.sched.read();
  const legStartMs = performance.now();
  const settled = (actor: StressActor) =>
    harness.events.some((event) => event.actor === actor) || (harness.failures.get(actor) ?? 0) > 0;

  // Recalls keep arriving until the actors have stopped, not only until they
  // were told to: the cycle an actor is in when the leg has enough samples is
  // load too, and a stall in it must land on a recall.
  const inFlight: Array<Promise<Sample>> = [];
  const firstArrivalMs = legStartMs + 10;
  let stopping: Promise<void> | undefined;
  let actorsStopped = plan.actors.length === 0;
  const stopActors = (): Promise<void> => {
    stopping ??= Promise.all(stops.map((stop) => stop())).then(() => {
      actorsStopped = true;
    });
    return stopping;
  };
  for (let arrival = 0; arrival < harness.samplesPerLeg * legStretch(plan.actors); arrival += 1) {
    harness.legPlanMet = arrival >= harness.samplesPerLeg;
    if (harness.legPlanMet && plan.actors.every(settled)) void stopActors();
    if (harness.legPlanMet && actorsStopped) break;
    const scheduledAtMs = firstArrivalMs + arrival * harness.recallIntervalMs;
    const waitMs = scheduledAtMs - performance.now();
    if (waitMs > 0) await sleep(waitMs);
    for (let reader = 0; reader < plan.readers; reader += 1) inFlight.push(recallOnce(harness, mode, scheduledAtMs));
  }
  harness.legPlanMet = true;
  await stopActors();
  const samples = await Promise.all(inFlight);
  const wallMs = performance.now() - legStartMs;
  const schedAtEnd = harness.sched.read();
  monitor.stop();

  // A late start is time inside an event-loop stall. The stall's own split says
  // how much of it the thread spent waiting for a core; the share that falls
  // after the scheduled time is charged to the host, the rest to Remnic.
  const hostWaitMs = (sample: Sample): number | null => {
    if (sample.runQueueMs === null) return null;
    const startDelayMs = sample.startedAtMs - sample.scheduledAtMs;
    const stall = monitor.longestOverlapping(sample.scheduledAtMs, sample.startedAtMs);
    const stallMs = stall ? stall.endMs - stall.startMs : 0;
    const share = stall && stallMs > 0 ? Math.min(1, startDelayMs / stallMs) * (stall.runQueueMs ?? 0) : 0;
    return sample.runQueueMs + Math.min(startDelayMs, share);
  };
  const responseOf = (sample: Sample) => sample.endedAtMs - sample.scheduledAtMs;
  const adjustedOf = (sample: Sample) => {
    const wait = hostWaitMs(sample);
    return wait === null ? null : Math.max(0, responseOf(sample) - wait);
  };

  const responses = samples.map(responseOf);
  const adjusted = samples.map(adjustedOf).filter((value): value is number => value !== null);
  const overlapping = (sample: Sample): StressActor[] => [...new Set(harness.events
    .filter((event) => event.startMs <= sample.endedAtMs && event.endMs >= sample.scheduledAtMs)
    .map((event) => event.actor))];

  const slow = samples.filter((sample) => responseOf(sample) >= harness.budgetMs)
    .sort((a, b) => responseOf(b) - responseOf(a));
  const spikeCauses: Partial<Record<SpikeCause, number>> = {};
  const describe = (sample: Sample): StressSpike => {
    const responseMs = responseOf(sample);
    const hostAdjustedMs = adjustedOf(sample);
    const stall = monitor.longestOverlapping(sample.scheduledAtMs, sample.endedAtMs);
    const longestStallMs = stall ? stall.endMs - stall.startMs : 0;
    let cause: SpikeCause = "off_thread_wait";
    if (hostAdjustedMs !== null && hostAdjustedMs < harness.budgetMs) cause = "host_scheduler";
    else if (longestStallMs >= responseMs / 2) cause = "loop_stall";
    else if (sample.cpuMs !== null && sample.cpuMs >= (sample.endedAtMs - sample.startedAtMs) / 2) cause = "main_thread_cpu";
    spikeCauses[cause] = (spikeCauses[cause] ?? 0) + 1;
    return {
      responseMs: round1(responseMs),
      hostAdjustedMs: hostAdjustedMs === null ? null : round1(hostAdjustedMs),
      startDelayMs: round1(sample.startedAtMs - sample.scheduledAtMs),
      cpuMs: sample.cpuMs === null ? null : round1(sample.cpuMs),
      runQueueMs: sample.runQueueMs === null ? null : round1(sample.runQueueMs),
      longestStallMs: round1(longestStallMs),
      overlapping: overlapping(sample),
      sources: sample.sources,
      slowestPhases: slowestPhases(sample.timings),
      cause,
    };
  };
  const spikes = slow.map(describe).slice(0, SPIKES_PER_LEG);

  const actorCycles: Partial<Record<StressActor, number>> = {};
  const actorLongestMs: Partial<Record<StressActor, number>> = {};
  for (const event of harness.events) {
    actorCycles[event.actor] = (actorCycles[event.actor] ?? 0) + 1;
    actorLongestMs[event.actor] = Math.max(actorLongestMs[event.actor] ?? 0, Math.round(event.endMs - event.startMs));
  }
  const stallMs = monitor.stalls.map((stall) => stall.endMs - stall.startMs);

  const report: StressLegReport = {
    name,
    mode,
    scenario,
    readers: plan.readers,
    samples: samples.length,
    errors: samples.filter((sample) => sample.error !== undefined).length,
    unanswered: samples.filter((sample) => sample.error === undefined && !sample.answered).length,
    offPath: samples.filter((sample) => sample.error === undefined && !sample.sources.includes(REQUIRED_SOURCE[mode])).length,
    wrong: samples.filter((sample) => !sample.answered || !sample.sources.includes(REQUIRED_SOURCE[mode])).length,
    response: distribution(responses),
    hostAdjusted: adjusted.length === samples.length ? distribution(adjusted) : null,
    overBudget: slow.length,
    overBudgetHostAdjusted: adjusted.length === samples.length
      ? adjusted.filter((value) => value >= harness.budgetMs).length
      : null,
    wallMs: Math.round(wallMs),
    mainThread: schedAtStart && schedAtEnd
      ? { cpuMs: Math.round(schedAtEnd.cpuMs - schedAtStart.cpuMs), runQueueMs: Math.round(schedAtEnd.runQueueMs - schedAtStart.runQueueMs) }
      : null,
    stalls: {
      count: stallMs.length,
      longestMs: round1(Math.max(0, ...stallMs)),
      totalMs: round1(stallMs.reduce((sum, ms) => sum + ms, 0)),
    },
    actorCycles,
    actorLongestMs,
    actorFailures: Object.fromEntries(harness.failures),
    actorFailureReasons: Object.fromEntries(harness.failureReasons),
    recallsUnderLoad: samples.filter((sample) => overlapping(sample).length > 0).length,
    spikes,
    spikeCauses,
  };
  return { report, windows: slow.map((sample) => ({ startMs: sample.scheduledAtMs, endMs: sample.endedAtMs })) };
}

/** Product source only: the fixture's own frames must not take the blame for what they call. */
function isProductFrame(url: string): boolean {
  return url.includes("/packages/remnic-core/src/") && !url.includes("/src/testing/") && !url.includes("/node_modules/");
}

export async function runRecallStressFixture(options: RecallStressOptions = {}): Promise<RecallStressReport> {
  const {
    corpusSize = 2_000,
    ruleCount = 40,
    samplesPerLeg = 16,
    recallIntervalMs = 250,
    modes = STRESS_MODES,
    scenarios = STRESS_SCENARIOS,
    budgetMs = RECALL_STRESS_BUDGET_MS,
    cpuProfile = false,
    onProgress = () => undefined,
  } = options;

  // Every recall needs a subject of its own, or a later one is answered from
  // cache. Count the most a run can issue: a leg with actors may stretch.
  const mostRecalls = modes.length * (1 + scenarios.reduce((sum, scenario) => {
    const plan: ScenarioPlan = SCENARIO_PLANS[scenario];
    return sum + 1 + plan.readers * samplesPerLeg * legStretch(plan.actors);
  }, 0));
  if (corpusSize < mostRecalls) {
    throw new Error(`corpusSize ${corpusSize} cannot give each of up to ${mostRecalls} recalls a subject of its own`);
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "recall-stress-"));
  const memoryDir = path.join(dir, "memory");
  const model = await startModelStub();
  const sched = new ThreadSchedReader();
  let orchestrator: Orchestrator | undefined;
  let foreign: ForeignProcess | undefined;
  try {
    orchestrator = new Orchestrator(parseConfig({
      openaiApiKey: "recall-stress-fixture-not-used",
      openaiBaseUrl: model.url,
      memoryDir,
      workspaceDir: path.join(memoryDir, "workspace"),
      qmdEnabled: true,
      qmdSearchStrategy: "hybrid",
      // Writes and extraction must never start a real `qmd` process.
      qmdMaintenanceEnabled: false,
      consolidationEnabled: false,
      embeddingFallbackEnabled: false,
      recallPlannerEnabled: false,
      sharedContextEnabled: false,
      namespacesEnabled: false,
      recallRecognitionTier: false,
    }));
    // Stub the daemon probe before initialize(): on a host with qmd installed
    // the startup probe would exec the real binary against this throwaway store.
    orchestrator.qmd.probe = async () => false;
    orchestrator.qmd.isAvailable = () => false;
    await orchestrator.initialize();
    const live = orchestrator;

    let extractions = 0;
    let newEntities = 0;
    let introduceEntity = false;
    const extraction = {
      extract: async (): Promise<ExtractionResult> => {
        extractions += 1;
        let project = KNOWN_ENTITIES[extractions % KNOWN_ENTITIES.length] ?? "";
        if (introduceEntity) {
          introduceEntity = false;
          newEntities += 1;
          const stem = WORD_STEMS[newEntities % WORD_STEMS.length] ?? "";
          project = `${stem.charAt(0).toUpperCase()}${stem.slice(1)} Initiative ${"ABCDEFGH".charAt(Math.floor(newEntities / WORD_STEMS.length) % 8)}`;
        }
        return {
          facts: Array.from({ length: EXTRACTION_FACTS }, (_, index) => ({
            content: `Extracted note ${extractions}-${index}: Topic${extractions} moved its review to slot ${index}.`,
            category: "fact" as const,
            confidence: 0.9,
            tags: ["recall-stress"],
          })),
          entities: [{ name: project, type: "project", facts: [`${project} shipped build ${extractions}.`] }],
          questions: [],
          profileUpdates: [],
        };
      },
    };
    // SAFETY: the extraction engine is orchestrator-private; the fixture swaps
    // in a stub that answers without a model, and `runExtraction` calls only
    // `extract` on it.
    Object.assign(live, { extraction });
    for (let round = 0; round < KNOWN_ENTITIES.length; round += 1) await extractOnce(live, "stress-setup", round);

    const { subjects, setupMs } = await buildStressStore(live, memoryDir, corpusSize, ruleCount);

    const projection = openBetterSqlite3(getMemoryProjectionPath(memoryDir), { readonly: true, fileMustExist: true });
    let journalMode: string;
    try {
      journalMode = String(projection.pragma("journal_mode", { simple: true }));
    } finally {
      projection.close();
    }

    const events: ActorEvent[] = [];
    const failures = new Map<StressActor, number>();
    const failureReasons = new Map<StressActor, string>();
    foreign = await ForeignProcess.start((message) => {
      const actor: StressActor = message.actor === "store_writer" ? "foreign_writer" : "projection_writer";
      if (message.failed !== undefined) {
        failures.set(actor, (failures.get(actor) ?? 0) + 1);
        if (!failureReasons.has(actor)) failureReasons.set(actor, message.failed);
        return;
      }
      // The child reports wall-clock times; this process measures from its own time origin.
      events.push({
        actor,
        startMs: message.startEpochMs - performance.timeOrigin,
        endMs: message.endEpochMs - performance.timeOrigin,
      });
    });

    let subjectCursor = 0;
    const harness: Harness = {
      orchestrator: live,
      service: new EngramAccessService(live),
      memoryDir,
      subjects,
      foreign,
      sched,
      events,
      failures,
      failureReasons,
      nextSubject: () => subjectCursor++,
      introduceEntity: () => {
        introduceEntity = true;
      },
      legPlanMet: false,
      samplesPerLeg,
      recallIntervalMs,
      budgetMs,
    };

    const stopProfile = cpuProfile ? await startCpuProfile() : undefined;
    const legs: StressLegReport[] = [];
    const windowsByLeg: Array<Array<{ startMs: number; endMs: number }>> = [];
    const firstRecallMs: Partial<Record<StressMode, number>> = {};
    for (const mode of modes) {
      if (mode === "interactive") {
        live.qmd.probe = async () => false;
        live.qmd.isAvailable = () => false;
      } else {
        live.qmd.probe = async () => true;
        live.qmd.isAvailable = () => true;
        // Recall reaches QMD through the namespace search router. The asked
        // memory comes back first, instantly, and well ahead of the unrelated
        // rows behind it, as an exact match is: recall's recency boosts reorder
        // rows that score within a few hundredths of each other.
        live.searchAcrossNamespaces = async (search) => {
          const subject = Number(/Subject(\d{1,9})/.exec(search.query)?.[1] ?? Number.NaN);
          if (!subjects[subject]) return [];
          return Array.from({ length: QMD_STUB_RESULTS }, (_, rank): QmdSearchResult => {
            const neighbour = (subject + rank * 7919) % subjects.length;
            return {
              docid: subjects[neighbour]?.id ?? "",
              path: subjects[neighbour]?.path ?? "",
              score: rank === 0 ? 0.97 : 0.6 - rank * 0.01,
              snippet: subjectContent(neighbour),
              transport: "daemon",
            };
          });
        };
      }
      const first = await recallOnce(harness, mode, performance.now());
      firstRecallMs[mode] = round1(first.endedAtMs - first.startedAtMs);
      for (const scenario of scenarios) {
        const leg = await runLeg(harness, mode, scenario);
        legs.push(leg.report);
        windowsByLeg.push(leg.windows);
        onProgress(
          `${leg.report.name}: n=${leg.report.samples} p50=${leg.report.response.p50}ms ` +
            `p99=${leg.report.response.p99}ms over=${leg.report.overBudget}`,
        );
      }
    }

    if (stopProfile) {
      const profile: CapturedCpuProfile = await stopProfile();
      legs.forEach((leg, index) => {
        const windows = windowsByLeg[index] ?? [];
        if (windows.length > 0) leg.profile = topFramesInWindows(profile, windows, isProductFrame);
      });
    }

    return {
      budgetMs,
      corpusSize,
      ruleCount,
      samplesPerLeg,
      recallIntervalMs,
      journalMode,
      threadAccounting: sched.available,
      host: { platform: process.platform, cpus: os.availableParallelism(), loadAverage: os.loadavg().map(round1) },
      setupMs,
      firstRecallMs,
      modelCalls: model.calls(),
      legs,
    };
  } finally {
    foreign?.dispose();
    // The orchestrator holds sqlite handles and background timers.
    await orchestrator?.destroy();
    sched.close();
    await model.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
