/**
 * Durable backfill state: which sessions were imported, the short fingerprint
 * of every turn already sent, and the recorded recall baselines.
 *
 * Stored at `<memoryDir>/state/backfill/state.json` with an atomic
 * write-then-rename so an interrupted run never leaves a half-written file.
 * A corrupt or foreign-version state file yields a fresh empty state plus a
 * warning instead of blocking a backfill run.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { isNotFoundError } from "../utils/errno.js";
import type { BackfillState } from "./types.js";

export const BACKFILL_STATE_VERSION = 1 as const;

const recallLanguageTallySchema = z.looseObject({
  hits: z.number(),
  total: z.number(),
});

const recallBaselineSchema = z.looseObject({
  recordedAt: z.string(),
  hits: z.number(),
  total: z.number(),
  byLanguage: z.record(z.string(), recallLanguageTallySchema),
});

const backfillStateSchema = z.looseObject({
  version: z.literal(BACKFILL_STATE_VERSION),
  firstImportAt: z.string().optional(),
  importedSessions: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  turnFingerprints: z.array(z.string()).optional(),
  recallBaselines: z.record(z.string(), recallBaselineSchema).optional(),
});

export function backfillStatePath(memoryDir: string): string {
  return path.join(memoryDir, "state", "backfill", "state.json");
}

export function emptyBackfillState(): BackfillState {
  return {
    version: BACKFILL_STATE_VERSION,
    importedSessions: {},
    turnFingerprints: [],
    recallBaselines: {},
  };
}

export interface LoadedBackfillState {
  state: BackfillState;
  warning?: string;
}

export async function loadBackfillState(memoryDir: string): Promise<LoadedBackfillState> {
  const statePath = backfillStatePath(memoryDir);
  let rawText: string;
  try {
    rawText = await readFile(statePath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return { state: emptyBackfillState() };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      state: emptyBackfillState(),
      warning: `ignoring unreadable backfill state at ${statePath}`,
    };
  }
  const validated = backfillStateSchema.safeParse(parsed);
  if (!validated.success) {
    return {
      state: emptyBackfillState(),
      warning: `ignoring invalid backfill state at ${statePath}`,
    };
  }
  const data = validated.data;
  const state: BackfillState = {
    version: BACKFILL_STATE_VERSION,
    importedSessions: data.importedSessions ?? {},
    turnFingerprints: data.turnFingerprints ?? [],
    recallBaselines: data.recallBaselines ?? {},
  };
  if (data.firstImportAt !== undefined) state.firstImportAt = data.firstImportAt;
  return { state };
}

export async function saveBackfillState(memoryDir: string, state: BackfillState): Promise<string> {
  const statePath = backfillStatePath(memoryDir);
  const dir = path.dirname(statePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tempPath, statePath);
  return statePath;
}
