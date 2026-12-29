/**
 * The memory-file changes behind each recent corpus version, for one consumer: the cached rule view.
 *
 * The view used to be patched only if it was already cached at exactly the version a write started
 * from. A write that landed while the view was being built, or that overlapped another write, made it
 * worthless, so on a store with steady writes every recall rebuilt it. With the changes on record, a
 * view catches up by applying them in order. A version without a record (a write by another process,
 * a bulk change) cannot be skipped, so the view is rebuilt as before.
 */
import type { MemoryFile } from "../types.js";

/** What one corpus version changed. An empty change touched nothing the rule view holds. */
export interface RuleViewChange {
  added?: MemoryFile;
  removedPath?: string;
  /** Access counts written back for these memories, by resolved path. */
  access?: ReadonlyMap<string, { accessCount: number; lastAccessed: string }>;
}

interface ChangeRecord {
  keyId: string;
  /** Undefined while the write is still being read back. */
  change?: RuleViewChange;
  settled: Promise<void>;
  settle: () => void;
}

const MAX_RECORDS_PER_DIR = 512;

const recordsByDir = new Map<string, Map<number, ChangeRecord>>();
const activeBuildsByDir = new Map<string, number>();

/** Announce the version a write just produced, before its content is known. */
export function expectRuleViewChange(baseDir: string, version: number, keyId: string): void {
  const records = recordsByDir.get(baseDir) ?? new Map<number, ChangeRecord>();
  recordsByDir.set(baseDir, records);
  const { promise, resolve } = Promise.withResolvers<void>();
  records.set(version, { keyId, settled: promise, settle: resolve });
  for (const oldest of records.keys()) {
    if (records.size <= MAX_RECORDS_PER_DIR) break;
    dropRecord(records, oldest);
  }
}

function dropRecord(records: Map<number, ChangeRecord>, version: number): void {
  const record = records.get(version);
  records.delete(version);
  record?.settle();
}

/** Complete an announced change. Without one, the version counts as unknown and views are rebuilt. */
export function settleRuleViewChange(baseDir: string, version: number, change: RuleViewChange | undefined): void {
  const records = recordsByDir.get(baseDir);
  const record = records?.get(version);
  if (!records || !record) return;
  if (change === undefined) return dropRecord(records, version);
  record.change = change;
  record.settle();
}

/** The change behind `version`, a promise that settles when it is known, or null if there is no record. */
export function ruleViewChangeAt(baseDir: string, version: number, keyId: string): RuleViewChange | Promise<void> | null {
  const record = recordsByDir.get(baseDir)?.get(version);
  if (!record || record.keyId !== keyId) return null;
  return record.change ?? record.settled;
}

export function forgetRuleViewChanges(baseDir?: string): void {
  const dirs = baseDir === undefined ? [...recordsByDir.keys()] : [baseDir];
  for (const dir of dirs) {
    const records = recordsByDir.get(dir);
    recordsByDir.delete(dir);
    for (const record of records?.values() ?? []) record.settle();
  }
}

/** Run a view build. Writes made while it runs are recorded even if no view is cached yet. */
export async function duringRuleViewBuild<T>(baseDir: string, build: () => Promise<T>): Promise<T> {
  activeBuildsByDir.set(baseDir, (activeBuildsByDir.get(baseDir) ?? 0) + 1);
  try {
    return await build();
  } finally {
    const left = (activeBuildsByDir.get(baseDir) ?? 1) - 1;
    if (left > 0) activeBuildsByDir.set(baseDir, left);
    else activeBuildsByDir.delete(baseDir);
  }
}

export function ruleViewBuildRunning(baseDir: string): boolean {
  return activeBuildsByDir.has(baseDir);
}
