/**
 * `remnic backfill` binary command (Workbook #191 / #15269) — thin CLI entry
 * mirroring commands/location.ts. All parsing, planning, replay, and recall
 * scoring live in @remnic/core/backfill so every surface shares one
 * implementation; this wrapper only resolves the config and boots an
 * orchestrator lazily when a write or a recall is actually needed (never for
 * --help or --dry-run).
 */

import fs from "node:fs";
import os from "node:os";

import {
  EngramAccessService,
  Orchestrator,
  parseConfig,
  resolveRemnicConfigRecord,
  type EngramAccessRecallResponse,
  type PluginConfig,
} from "@remnic/core";
import { runBackfillCliCommand } from "@remnic/core/backfill";

import { resolveConfigPath } from "../config-path.js";

function recallCorpusFromResponse(response: EngramAccessRecallResponse): string[] {
  const parts: string[] = [];
  if (response.context.length > 0) parts.push(response.context);
  for (const result of response.results) {
    if (result.preview.length > 0) parts.push(result.preview);
    if (result.content !== undefined && result.content.length > 0) parts.push(result.content);
    if (result.entityRef !== undefined && result.entityRef.length > 0) parts.push(result.entityRef);
    for (const tag of result.tags) parts.push(tag);
  }
  return parts;
}

export async function runBackfillBinaryCommand(rest: string[]): Promise<void> {
  let config: PluginConfig;
  try {
    // Config failures get a constant message: parseConfig error strings can
    // embed config values (CodeQL js/clear-text-logging), so they must never
    // reach console output.
    const configPath = resolveConfigPath();
    const raw = fs.existsSync(configPath)
      ? JSON.parse(fs.readFileSync(configPath, "utf8"))
      : {};
    config = parseConfig(resolveRemnicConfigRecord(raw));
  } catch {
    console.error(
      "backfill: failed to load the Remnic config — run `remnic doctor` and check the config file for errors",
    );
    process.exitCode = 1;
    return;
  }

  let orchestrator: Orchestrator | undefined;
  let service: EngramAccessService | undefined;
  const ensureOrchestrator = async (): Promise<Orchestrator> => {
    if (orchestrator !== undefined) return orchestrator;
    const next = new Orchestrator(config);
    // Assign before the first await so the finally block can tear the
    // instance down even if initialize() or deferredReady rejects.
    orchestrator = next;
    await next.initialize();
    await next.deferredReady;
    return next;
  };

  try {
    const code = await runBackfillCliCommand(
      {
        homeDir: os.homedir(),
        memoryDir: config.memoryDir,
        io: {
          stdout: (text) => process.stdout.write(text),
          stderr: (text) => process.stderr.write(text),
        },
        ingest: async (turns) => {
          const active = await ensureOrchestrator();
          // Fail-closed: an explicit extraction failure rejects so the replay
          // leaves the session unrecorded and the next run retries it instead
          // of checkpointing a session that was never extracted.
          await active.ingestBulkImportBatch(turns, { failOnExtractionFailure: true });
        },
        recall: async (question) => {
          const active = await ensureOrchestrator();
          if (service === undefined) service = new EngramAccessService(active);
          const response = await service.recall({
            query: question,
            sessionKey: `remnic-cli:backfill-check:${process.pid}`,
          });
          return recallCorpusFromResponse(response);
        },
      },
      rest,
    );
    if (code !== 0) process.exitCode = code;
  } finally {
    if (orchestrator !== undefined) {
      try {
        orchestrator.abortDeferredInit();
        await orchestrator.destroy();
      } catch {
        // Best effort — shutdown errors must not mask the backfill result.
      }
    }
  }
}
