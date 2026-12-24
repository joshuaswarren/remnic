/**
 * Recall right after a server restart, while the server's start-up work and other writers run.
 *
 * Run from the repo root:
 *   npm run bench:recall-after-restart -- [--scale smoke|standard|deployment] [--restarts N] \
 *     [--recalls N] [--load none|writes|foreign_writer]... [--budget-ms N] [--json FILE]
 *
 * Every restart is a new process of the standalone server, bundled as plain
 * JavaScript, on one prepared store. The first recall is sent as soon as the
 * server accepts connections. More follow on a schedule, and each counts from
 * its scheduled time, so a recall that waits behind start-up work is charged
 * for the wait.
 *
 * Loads:
 * - `none`: only the server's own start-up work.
 * - `writes`: a client stores memories through the same server.
 * - `foreign_writer`: a second process writes memories and rules to the store,
 *   as the extraction worker does. It keeps running through the restart.
 *
 * Exits non-zero when a recall failed or came back without the memory it asked
 * for, or when a p95 is over budget. A fast empty answer is a failure.
 *
 * On Linux the budget applies to the time without the server's main thread
 * waiting for a core ("adj"), as in `recall-concurrency-stress`. Elsewhere it
 * applies to the wall clock. Disk speed and processor speed still count, so
 * compare two builds in turns on the same host.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { build } from "esbuild";
import { z } from "zod";

import { parseConfig } from "../../packages/remnic-core/src/config.js";
import { Orchestrator } from "../../packages/remnic-core/src/orchestrator.js";
import { percentile } from "../../packages/remnic-core/src/testing/recall-stress-probes.js";
import {
  buildStressStore,
  ForeignProcess,
  RECALL_STRESS_BUDGET_MS,
  recallQuery,
  type SubjectMemory,
} from "../../packages/remnic-core/src/testing/recall-stress-fixture.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const TOKEN = "recall-after-restart";
const AUTHORIZED = { authorization: `Bearer ${TOKEN}` };
const RECALL_INTERVAL_MS = 250;
const WRITE_PAUSE_MS = 100;
const FOREIGN_RULE_EVERY = 5;
const LISTEN_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 15_000;

const SCALES = {
  smoke: { corpusSize: 300, ruleCount: 20, restarts: 1, recalls: 4 },
  standard: { corpusSize: 20_000, ruleCount: 200, restarts: 10, recalls: 20 },
  deployment: { corpusSize: 150_000, ruleCount: 400, restarts: 10, recalls: 20 },
} as const;

export const LOADS = ["none", "writes", "foreign_writer"] as const;
export type Load = (typeof LOADS)[number];

export interface RestartSample {
  ms: number;
  /** Part of `ms` in which the server's main thread was ready to run but had no core; null where unavailable. */
  hostWaitMs: number | null;
  /** True when the answer holds the memory that was asked for. */
  answered: boolean;
  /** For a wrong answer: what came back instead. */
  problem?: string;
}

export interface Restart {
  load: Load;
  /** From process start until the server accepted a connection. */
  listenMs: number;
  first: RestartSample;
  /** The recalls that follow on a schedule while start-up work may still run. */
  following: RestartSample[];
  /** Completed writes of the load while the recalls ran. */
  writes: number;
}

export interface PhaseReport {
  samples: number;
  p50: number;
  p95: number;
  max: number;
  /** The p95 without the wait for a core; null unless every sample measured it. */
  adjustedP95: number | null;
  wrong: number;
}

export interface LoadReport {
  load: Load;
  verdict: "ok" | "OVER" | "BAD";
  first: PhaseReport;
  following: PhaseReport;
  writes: number;
  listenP50Ms: number;
}

function phase(samples: readonly RestartSample[]): PhaseReport {
  const ms = samples.map((sample) => sample.ms);
  const at = (rank: number) => Math.round(percentile(ms, rank));
  const adjusted = samples.flatMap((sample) =>
    sample.hostWaitMs === null ? [] : [Math.max(0, sample.ms - sample.hostWaitMs)]);
  return {
    samples: samples.length,
    p50: at(0.5),
    p95: at(0.95),
    max: at(1),
    adjustedP95: adjusted.length === samples.length ? Math.round(percentile(adjusted, 0.95)) : null,
    wrong: samples.filter((sample) => !sample.answered).length,
  };
}

/** The p95 the verdict reads: without the wait for a core where that can be measured. */
function decidingP95(report: PhaseReport): number {
  return report.adjustedP95 ?? report.p95;
}

/** One report per load. A wrong answer outranks a slow one: it may be fast because it is wrong. */
export function summarize(restarts: readonly Restart[], budgetMs: number): LoadReport[] {
  return LOADS.flatMap((load) => {
    const runs = restarts.filter((restart) => restart.load === load);
    if (runs.length === 0) return [];
    const first = phase(runs.map((run) => run.first));
    const following = phase(runs.flatMap((run) => run.following));
    const slow = decidingP95(first) >= budgetMs || (following.samples > 0 && decidingP95(following) >= budgetMs);
    return [{
      load,
      verdict: first.wrong + following.wrong > 0 ? "BAD" : slow ? "OVER" : "ok",
      first,
      following,
      writes: runs.reduce((sum, run) => sum + run.writes, 0),
      listenP50Ms: Math.round(percentile(runs.map((run) => run.listenMs), 0.5)),
    } satisfies LoadReport];
  });
}

/** The parts of a server response the benchmark reads. A body that is not a recall answer holds no memories. */
export const AnswerSchema = z.object({
  memoryIds: z.array(z.string()).catch([]),
  sourcesUsed: z.unknown(),
  timings: z.unknown(),
  error: z.unknown(),
}).partial({ sourcesUsed: true, timings: true, error: true }).catch({ memoryIds: [] });
type Answer = z.infer<typeof AnswerSchema>;

/** What a wrong answer was: how many memories came back, from where, and what the server says it did. */
function describeAnswer(status: number, { memoryIds, sourcesUsed, timings, error }: Answer): string {
  const parts = [`HTTP ${status}`, `${memoryIds.length} other memories`];
  if (sourcesUsed !== undefined) parts.push(`sources ${JSON.stringify(sourcesUsed)}`);
  if (timings !== undefined) parts.push(`timings ${JSON.stringify(timings).slice(0, 300)}`);
  if (error !== undefined) parts.push(`error ${JSON.stringify(error).slice(0, 200)}`);
  return parts.join(", ");
}

/**
 * The run-queue time in a `/proc/<pid>/task/<tid>/schedstat` line, in milliseconds: how long the thread was
 * ready to run and had no core. Null when the line is not one.
 */
export function runQueueMsOf(schedstat: string): number | null {
  const fields = /^\d+ (\d+) \d+\s*$/.exec(schedstat);
  return fields ? Number(fields[1]) / 1e6 : null;
}

/** The standalone server as plain JavaScript, so a restart does not time a TypeScript loader. */
async function bundleServer(): Promise<string> {
  // Inside the repo, so that the native modules left out of the bundle resolve.
  const dir = path.join(REPO, "node_modules", ".cache", "recall-after-restart", String(process.pid));
  await mkdir(dir, { recursive: true });
  const outfile = path.join(dir, "server.mjs");
  await build({
    stdin: {
      contents: 'import { cliMain } from "./packages/remnic-server/src/index.ts";\nawait cliMain(process.argv.slice(2));\n',
      resolveDir: REPO,
      loader: "ts",
    },
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    conditions: ["remnic-source"],
    logLevel: "error",
    external: ["better-sqlite3", "@lancedb/*", "*.node"],
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  });
  await copyFile(
    path.join(REPO, "packages/remnic-core/src/corpus-scan-worker.entry.mjs"),
    path.join(dir, "corpus-scan-worker.entry.mjs"),
  );
  return outfile;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const listening = Promise.withResolvers<void>();
  probe.once("error", listening.reject);
  probe.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const { port } = z.object({ port: z.number() }).parse(probe.address());
  const closed = Promise.withResolvers<void>();
  probe.close(() => closed.resolve());
  await closed.promise;
  return port;
}

class Server {
  private constructor(
    private readonly child: ChildProcess,
    private readonly base: string,
    readonly listenMs: number,
  ) {}

  static async start(entry: string, memoryDir: string, home: string): Promise<Server> {
    const port = await freePort();
    const configPath = path.join(home, "config.json");
    await writeFile(configPath, JSON.stringify({
      remnic: {
        memoryDir,
        workspaceDir: path.join(home, "workspace"),
        openaiApiKey: false,
        qmdEnabled: false,
        embeddingFallbackEnabled: false,
        sharedContextEnabled: false,
      },
      server: {
        host: "127.0.0.1",
        port,
        authToken: TOKEN,
        backlogDrainEnabled: false,
        adminConsoleEnabled: false,
        writeRateLimitMaxRequests: 1_000_000,
      },
    }));
    const startedAt = performance.now();
    // A home of its own: never the configuration or state of a server on this host.
    // The recall time limits can be raised from outside, to check answers on a slow host.
    const { PATH, REMNIC_RECALL_QMD_MS, REMNIC_RECALL_LOCAL_READ_MS } = process.env;
    const child = spawn(process.execPath, [entry, "--config", configPath], {
      env: { PATH, HOME: home, REMNIC_RECALL_QMD_MS, REMNIC_RECALL_LOCAL_READ_MS },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on("data", (chunk: Buffer) => {
        log = (log + chunk.toString()).slice(-2_000);
      });
    }
    const base = `http://127.0.0.1:${port}/engram/v1`;
    while (true) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the server ended while it started:\n${log}`);
      if (performance.now() - startedAt > LISTEN_TIMEOUT_MS) {
        child.kill("SIGKILL");
        throw new Error(`the server did not listen within ${LISTEN_TIMEOUT_MS} ms:\n${log}`);
      }
      const live = await fetch(`${base}/live`, { headers: AUTHORIZED, signal: AbortSignal.timeout(5_000) })
        .then((response) => response.ok, () => false);
      if (live) return new Server(child, base, performance.now() - startedAt);
      await sleep(5);
    }
  }

  /** How long the server's main thread has waited for a core so far, or null where the kernel does not say. */
  async runQueueMs(): Promise<number | null> {
    const { pid } = this.child;
    return runQueueMsOf(await readFile(`/proc/${pid}/task/${pid}/schedstat`, "utf8").catch(() => ""));
  }

  async post(route: string, body: Record<string, string>): Promise<{ ok: boolean; status: number; answer: Answer }> {
    const response = await fetch(this.base + route, {
      method: "POST",
      headers: { ...AUTHORIZED, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    return { ok: response.ok, status: response.status, answer: AnswerSchema.parse(await response.json()) };
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = Promise.withResolvers<void>();
    this.child.once("exit", () => exited.resolve());
    this.child.kill("SIGTERM");
    const force = setTimeout(() => this.child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    await exited.promise;
    clearTimeout(force);
  }
}

export interface RestartBenchOptions {
  corpusSize: number;
  ruleCount: number;
  restarts: number;
  /** Scheduled recalls after the first one, per restart. */
  recalls: number;
  loads: readonly Load[];
  onProgress?: (line: string) => void;
}

export async function runRecallAfterRestart(options: RestartBenchOptions): Promise<Restart[]> {
  const { corpusSize, ruleCount, restarts, recalls, loads, onProgress = () => undefined } = options;
  // Each recall asks for a memory of its own. One restart per load is not counted.
  const mostRecalls = loads.length * (restarts + 1) * (recalls + 1);
  if (corpusSize < mostRecalls) throw new Error(`a store of ${corpusSize} memories is too small for ${mostRecalls} recalls`);

  const dir = await mkdtemp(path.join(os.tmpdir(), "recall-after-restart-"));
  const memoryDir = path.join(dir, "memory");
  const home = path.join(dir, "home");
  let entry: string | undefined;
  let foreign: ForeignProcess | undefined;
  let foreignWrites = 0;
  try {
    await mkdir(home, { recursive: true });
    entry = await bundleServer();
    const subjects = await seedStore(memoryDir, corpusSize, ruleCount);
    onProgress(`store of ${corpusSize} memories and ${ruleCount} rules is ready`);
    foreign = await ForeignProcess.start((event) => {
      if (event.failed === undefined) foreignWrites += 1;
    });
    const second = foreign;
    const serverEntry = entry;

    let cursor = 0;
    let written = 0;
    const recall = async (server: Server, scheduledAt: number): Promise<RestartSample> => {
      const subject = cursor;
      cursor += 1;
      const waitedBefore = await server.runQueueMs();
      const timed = async () => {
        const ms = performance.now() - scheduledAt;
        const waited = await server.runQueueMs();
        return { ms, hostWaitMs: waited === null || waitedBefore === null ? null : waited - waitedBefore };
      };
      try {
        const { ok, status, answer } = await server.post("/recall", { query: recallQuery(subject), sessionKey: `restart-${subject}` });
        const time = await timed();
        if (ok && answer.memoryIds.includes(subjects[subject]?.id ?? "")) return { ...time, answered: true };
        return { ...time, answered: false, problem: describeAnswer(status, answer) };
      } catch (error) {
        return { ...(await timed()), answered: false, problem: String(error) };
      }
    };

    const restartOnce = async (load: Load): Promise<Restart> => {
      foreignWrites = 0;
      if (load === "foreign_writer") {
        second.command({ type: "start", actor: "store_writer", memoryDir, intervalMs: WRITE_PAUSE_MS, ruleEvery: FOREIGN_RULE_EVERY });
      }
      const server = await Server.start(serverEntry, memoryDir, home);
      try {
        let writing = load === "writes";
        let ownWrites = 0;
        const writer = (async () => {
          while (writing) {
            written += 1;
            const stored = await server
              .post("/memories", { content: `Restart note ${written}: Topic${written} keeps a changelog of its own.`, category: "fact" })
              .catch(() => undefined);
            if (stored?.ok) ownWrites += 1;
            await sleep(WRITE_PAUSE_MS);
          }
        })();
        const foreignBefore = foreignWrites;
        const listeningAt = performance.now();
        const first = recall(server, listeningAt);
        const following: Array<Promise<RestartSample>> = [];
        for (let index = 1; index <= recalls; index += 1) {
          const scheduledAt = listeningAt + index * RECALL_INTERVAL_MS;
          await sleep(Math.max(0, scheduledAt - performance.now()));
          following.push(recall(server, scheduledAt));
        }
        const result = { first: await first, following: await Promise.all(following) };
        writing = false;
        await writer;
        return { load, listenMs: server.listenMs, ...result, writes: ownWrites + foreignWrites - foreignBefore };
      } finally {
        await server.stop();
        if (load === "foreign_writer") await second.stop();
      }
    };

    // The first start on a new store also builds indexes that later starts find saved.
    for (const load of loads) await restartOnce(load);
    const results: Restart[] = [];
    for (let round = 0; round < restarts; round += 1) {
      for (let index = 0; index < loads.length; index += 1) {
        const load = loads[(round + index) % loads.length];
        if (load === undefined) continue;
        const result = await restartOnce(load);
        results.push(result);
        onProgress(
          `${load}: listening after ${Math.round(result.listenMs)}ms, first recall ${Math.round(result.first.ms)}ms` +
            `${result.first.answered ? "" : " WITHOUT the memory"}`,
        );
      }
    }
    return results;
  } finally {
    foreign?.dispose();
    if (entry !== undefined) await rm(path.dirname(entry), { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function seedStore(memoryDir: string, corpusSize: number, ruleCount: number): Promise<SubjectMemory[]> {
  const orchestrator = new Orchestrator(parseConfig({
    openaiApiKey: false,
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    qmdEnabled: false,
    consolidationEnabled: false,
    embeddingFallbackEnabled: false,
    sharedContextEnabled: false,
  }));
  try {
    await orchestrator.initialize();
    return (await buildStressStore(orchestrator, memoryDir, corpusSize, ruleCount)).subjects;
  } finally {
    await orchestrator.destroy();
  }
}

function positiveInteger(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${flag} ${raw}: expected a positive integer`);
  return value;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scale: { type: "string", default: "standard" },
      restarts: { type: "string" },
      recalls: { type: "string" },
      load: { type: "string", multiple: true },
      "budget-ms": { type: "string" },
      json: { type: "string" },
    },
  });
  const scale = Object.entries(SCALES).find(([name]) => name === values.scale)?.[1];
  if (!scale) throw new Error(`--scale ${values.scale}: expected one of ${Object.keys(SCALES).join(", ")}`);
  for (const given of values.load ?? []) {
    if (!LOADS.some((load) => load === given)) throw new Error(`--load ${given}: expected one of ${LOADS.join(", ")}`);
  }
  const loads = LOADS.filter((load) => !values.load?.length || values.load.includes(load));
  const budgetMs = positiveInteger("budget-ms", values["budget-ms"], RECALL_STRESS_BUDGET_MS);
  const restarts = await runRecallAfterRestart({
    corpusSize: scale.corpusSize,
    ruleCount: scale.ruleCount,
    restarts: positiveInteger("restarts", values.restarts, scale.restarts),
    recalls: positiveInteger("recalls", values.recalls, scale.recalls),
    loads,
    onProgress: (line) => console.error(`  ${line}`),
  });
  const report = summarize(restarts, budgetMs);

  const cell = (value: number | string, width: number) => String(value).padStart(width);
  console.log(
    `store ${scale.corpusSize} memories, ${scale.ruleCount} rules; host ${process.platform}, ` +
      `${os.availableParallelism()} cpus, load ${os.loadavg()[0]?.toFixed(1)}; budget ${budgetMs}ms at p95`,
  );
  console.log(
    `\n${"".padEnd(5)} ${"load".padEnd(15)} ${"recalls".padEnd(10)} ${cell("n", 4)} ${cell("p50", 6)} ${cell("p95", 6)} ` +
      `${cell("max", 6)} ${cell("adj p95", 7)} ${cell("wrong", 6)} ${cell("writes", 7)} ${cell("listen", 7)}`,
  );
  for (const row of report) {
    for (const [name, part] of [["first", row.first], ["following", row.following]] as const) {
      console.log(
        `${(name === "first" ? row.verdict : "").padEnd(5)} ${row.load.padEnd(15)} ${name.padEnd(10)} ${cell(part.samples, 4)} ` +
          `${cell(part.p50, 6)} ${cell(part.p95, 6)} ${cell(part.max, 6)} ${cell(part.adjustedP95 ?? "-", 7)} ${cell(part.wrong, 6)} ` +
          `${cell(name === "first" ? row.writes : "", 7)} ${cell(name === "first" ? row.listenP50Ms : "", 7)}`,
      );
    }
  }
  console.log(
    "\ntimes in ms from the scheduled start; adj = without the server's wait for a core, and what the budget applies to; " +
      "wrong = failed, or answered without the memory that was asked for",
  );
  for (const load of loads) {
    const wrong = restarts
      .filter((restart) => restart.load === load)
      .flatMap((restart) => [restart.first, ...restart.following])
      .filter((sample) => !sample.answered);
    for (const sample of wrong.slice(0, 3)) console.log(`wrong, ${load}: ${Math.round(sample.ms)}ms, ${sample.problem}`);
  }
  if (values.json) await writeFile(values.json, `${JSON.stringify({ budgetMs, report, restarts }, null, 2)}\n`);
  if (report.some((row) => row.verdict !== "ok")) process.exitCode = 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
