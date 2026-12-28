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
import { isPlainRecord, mergeRemnicConfigForServer, resolveEffectiveServerRuntimeConfig } from "./index.js";
import { shutdownBacklogDrain, startBacklogScheduler } from "./backlog-drain-lifecycle.js";
import type { BacklogScheduler } from "@remnic/core/orchestration/backlog-scheduler.js";

/** The raw file+env record `mergeRemnicConfigForServer` hands to parseConfig. */
type MergedRemnicRecord = ReturnType<typeof mergeRemnicConfigForServer>;

export interface WorkerResult {
  stop(): Promise<void>;
}

/**
 * Worker-plane defaults: the background plane must never spawn duplicate
 * serving-plane work. The QMD daemon and wearables auto-sync are both
 * default-on in parseConfig (and, for wearables, gated on an enabled
 * source), so a split serve/worker deployment would otherwise run two
 * daemons and two sync loops against one store. startWorker disables
 * both unless the operator explicitly opts in — the opt-in reads the
 * *file* config, so a `qmdDaemonEnabled: true` (or wearables
 * `autoSyncEnabled: true`) in the config file survives, while an absent
 * or falsy value forces the plane default off. `merged` is the raw
 * file+env record before parseConfig applies its own defaults.
 */
export function applyWorkerPlaneDefaults(merged: MergedRemnicRecord): MergedRemnicRecord {
  const next = { ...merged };
  // Default off only when the operator left the field unset. JSON null is
  // treated as unset too: parseConfig would otherwise read `null !== false`
  // as enabled. Any other explicit value (including a truthy string or an
  // invalid type) is preserved so parseConfig reports it instead of this
  // gate silently masking it.
  if (next.qmdDaemonEnabled == null) next.qmdDaemonEnabled = false;
  const wearables = next.wearables;
  if (isPlainRecord(wearables)) {
    if (wearables.autoSyncEnabled == null) {
      next.wearables = { ...wearables, autoSyncEnabled: false };
    }
  } else if (wearables == null) {
    next.wearables = { autoSyncEnabled: false };
  }
  return next;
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
  const merged = mergeRemnicConfigForServer(fileConfig.remnic, envRemnic);
  const config = parseConfig(applyWorkerPlaneDefaults(merged));
  log.info(
    `remnic-worker: qmdDaemonEnabled=${config.qmdDaemonEnabled} wearables.autoSyncEnabled=${config.wearables.autoSyncEnabled} (worker plane defaults off unless explicitly opted in)`,
  );
  const codexRunner = getCodexSubscriptionRunnerForOwner(config);
  initLogger(undefined, config.debug);
  log.debug(`debug logging enabled from config (${resolvedConfigPath.source})`);

  const orchestrator = new Orchestrator(config);
  orchestrator.extractionQueueCoordinator.useDedicatedDrainWorkerSlots();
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
serve/background deployment.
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
