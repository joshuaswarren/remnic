/**
 * `remnic-worker` — the standalone background plane (issue #3867).
 *
 * Loads the same config as `remnic-server`, builds an Orchestrator, and runs
 * ONLY the write/background work: the bounded extraction-backlog drain
 * (durable `state/buffer/drain/` claims — the same protocol `remnic buffer
 * drain` speaks) plus the orchestrator's maintenance/compounding/governance
 * scheduling. There is no HTTP listener; a serving deployment pairs this
 * with `server.backlogDrainEnabled: false` on `remnic-server` so extraction
 * and compaction never share the recall process's event loop.
 *
 * Usage:
 *   npx --package @remnic/server remnic-worker [--config ./my-remnic.json]
 */

import { parseConfig, Orchestrator, initLogger, log, getCodexSubscriptionRunnerForOwner, beginCodexSubscriptionShutdown } from "@remnic/core";
import { probeBetterSqlite3Driver } from "@remnic/core/runtime/better-sqlite";
import { mergeRemnicConfigForServer, resolveEffectiveServerRuntimeConfig, type ServerConfig } from "./index.js";
import { isRecord } from "@remnic/core/store-contract.js";
import { shutdownBacklogDrain, startBacklogScheduler } from "./backlog-drain-lifecycle.js";
import type { BacklogScheduler } from "@remnic/core/orchestration/backlog-scheduler.js";

export interface WorkerResult {
  stop(): Promise<void>;
}

/**
 * Force the worker's background-plane defaults over the merged `remnic`
 * config: a worker sharing a host with `remnic-server` must never spawn a
 * second QMD daemon or a duplicate wearables auto-sync loop. Both stay
 * available as explicit opt-ins — an operator running the worker as the only
 * process sets the key to `true` and keeps the current behavior.
 */
export function applyWorkerBackgroundPlaneDefaults(
  mergedRemnic: ServerConfig["remnic"],
): ServerConfig["remnic"] {
  const wearables = mergedRemnic.wearables;
  let wearablesOut = wearables;
  if (wearables === undefined || isRecord(wearables)) {
    const wearablesRecord = wearables ?? {};
    const autoSync = wearablesRecord.autoSyncEnabled;
    wearablesOut = {
      ...wearablesRecord,
      autoSyncEnabled: autoSync === true || autoSync === "true" || autoSync === 1 || autoSync === "1",
    };
  }
  const qmdDaemon = mergedRemnic.qmdDaemonEnabled;
  return {
    ...mergedRemnic,
    qmdDaemonEnabled: qmdDaemon === true || qmdDaemon === "true" || qmdDaemon === 1 || qmdDaemon === "1",
    wearables: wearablesOut,
  };
}

export async function startWorker(options?: { configPath?: string }): Promise<WorkerResult> {
  initLogger();
  const driverProbe = probeBetterSqlite3Driver();
  if (!driverProbe.ok) {
    const detailSuffix = driverProbe.detail ? ` (${driverProbe.detail})` : "";
    const abiSuffix = driverProbe.nativeBindingMismatch
      ? " — the binding was built for a different Node.js ABI; rebuild it (`node scripts/ensure-better-sqlite3.mjs` or `pnpm rebuild better-sqlite3`)"
      : "";
    log.error(
      `better-sqlite3 native driver failed to load under the running process${detailSuffix}${abiSuffix}. SQLite-backed features will fall back to slower paths until fixed.`,
    );
  }

  const { resolvedConfigPath, fileConfig, envRemnic } = resolveEffectiveServerRuntimeConfig(options);
  const config = parseConfig(
    applyWorkerBackgroundPlaneDefaults(mergeRemnicConfigForServer(fileConfig.remnic, envRemnic)),
  );
  const codexRunner = getCodexSubscriptionRunnerForOwner(config);
  initLogger(undefined, config.debug);
  log.debug(`debug logging enabled from config (${resolvedConfigPath.source})`);

  const orchestrator = new Orchestrator(config);
  await orchestrator.initialize();
  orchestrator.maintenanceScheduler.armCompoundingWeeklyCron();
  const scheduler: BacklogScheduler = startBacklogScheduler(orchestrator);
  // The compounding cron and backlog poll timers are both unref'd; without a
  // referenced handle the process exits as soon as startup I/O drains.
  const keepAlive = setInterval(() => undefined, 2 ** 31 - 1);
  log.info("remnic-worker: background plane running (extraction backlog drain + maintenance)");

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    clearInterval(keepAlive);
    stopPromise ??= shutdownBacklogDrain(
      scheduler,
      () => orchestrator.destroy(),
      beginCodexSubscriptionShutdown(codexRunner),
    );
    return stopPromise;
  };
  return { stop };
}

export async function workerCliMain(argv: string[] = process.argv.slice(2)): Promise<void> {
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("--config requires a path");
      configPath = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`remnic-worker — standalone Remnic background plane

Usage:
  remnic-worker [options]

Options:
  --config <path>   Path to config file (default: remnic.config.json)
  --help            Show this help

Environment:
  REMNIC_CONFIG_PATH   Config file path (ENGRAM_CONFIG_PATH also supported)
  REMNIC_MEMORY_DIR    Override memory directory (ENGRAM_MEMORY_DIR also supported)
  OPENAI_API_KEY       OpenAI API key for extraction; ignored when config sets openaiApiKey=false

Runs the extraction backlog drain + maintenance without an HTTP listener.
Pair with server.backlogDrainEnabled=false on remnic-server for a split
serve/background deployment. qmdDaemonEnabled and wearables.autoSyncEnabled
default to OFF here so the worker never duplicates the server's QMD daemon or
wearables sync; set either to true in config to opt a worker-only deployment in.
`);
      return;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  const result = await startWorker({ configPath });
  const shutdown = async (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down...`);
    await result.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
