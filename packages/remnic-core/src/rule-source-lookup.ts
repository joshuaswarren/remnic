/**
 * Reads the source memories of rules that the projection does not list.
 *
 * Only a full rebuild adds memories to the projection, so it misses every
 * source written since then, and it never lists a deleted one. Each rebuild of
 * the rule view used to walk the whole store for those ids. On a store with
 * 150k files that took up to several seconds, and the recall waited.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readMemoriesByPath } from "./category-memory-view.js";
import { log } from "./logger.js";
import type { StorageManager } from "./storage.js";
import type { MemoryFile } from "./types.js";
import type { UnchangedReadStorage } from "./unchanged-memory-reads.js";
import { categoryDirName } from "./utils/category-dir.js";

type RuleSourceStorage = UnchangedReadStorage & Pick<StorageManager, "findExistingMemoryPaths">;

/** How long a source that a walk did not find is taken as gone before another walk looks for it. */
export const ABSENT_SOURCE_RECHECK_MS = 10 * 60_000;
const MAX_STORES = 64;
const MAX_IDS_PER_STORE = 20_000;
const PROBE_CONCURRENCY = 32;

/** What the last walk found out about an id: its file, or null when it has none. No memory content is kept. */
interface WalkResult {
  path: string | null;
  walkedAtMs: number;
}

const walkedByStore = new Map<string, Map<string, WalkResult>>();
const rechecks = new Map<string, Promise<void>>();

/** Forget every walk result. For tests. */
export function clearRuleSourceLookups(): void {
  walkedByStore.clear();
}

/** Resolves when no background recheck is running. For tests. */
export async function ruleSourceRechecksSettled(): Promise<void> {
  await Promise.all(rechecks.values());
}

/**
 * The place where `writeMemory` puts this id: `<category dir>/<day>/<id>.md`.
 * Null when the id does not have that form. The id comes from a memory file, so
 * it must not lead out of the store: the pattern allows no path separator.
 */
function usualRelativePath(id: string): string | null {
  const match = /^([a-z_]{1,32})-(\d{13})-[0-9a-f-]{1,64}$/.exec(id);
  if (!match?.[1] || !match[2]) return null;
  const dir = categoryDirName(match[1]);
  const day = new Date(Number(match[2])).toISOString().slice(0, 10);
  return dir === "corrections" ? path.join(dir, `${id}.md`) : path.join(dir, day, `${id}.md`);
}

/** Files that are at their usual place. As in the walk, a path through a symlink does not count. */
async function probeUsualPaths(memoryDir: string, ids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const root = await realpath(memoryDir).catch(() => null);
  if (root === null) return found;
  for (let start = 0; start < ids.length; start += PROBE_CONCURRENCY) {
    await Promise.all(ids.slice(start, start + PROBE_CONCURRENCY).map(async (id) => {
      const relative = usualRelativePath(id);
      if (relative === null) return;
      const real = await realpath(path.join(root, relative)).catch(() => null);
      if (real === path.join(root, relative)) found.set(id, path.join(memoryDir, relative));
    }));
  }
  return found;
}

/** Read each id's file into `sources` when the file really holds that id. */
async function readSources(
  storage: RuleSourceStorage,
  pathById: ReadonlyMap<string, string>,
  sources: Map<string, MemoryFile>,
): Promise<void> {
  const entries = [...pathById];
  const memories = await readMemoriesByPath(storage, entries.map(([, filePath]) => filePath));
  for (const [index, [id]] of entries.entries()) {
    const memory = memories[index];
    if (memory?.frontmatter.id === id) sources.set(id, memory);
  }
}

function remember(store: string, results: ReadonlyMap<string, WalkResult>): void {
  const walked = walkedByStore.get(store) ?? new Map<string, WalkResult>();
  walkedByStore.delete(store);
  walkedByStore.set(store, walked);
  for (const [id, result] of results) {
    walked.delete(id);
    walked.set(id, result);
  }
  for (const id of walked.keys()) {
    if (walked.size <= MAX_IDS_PER_STORE) break;
    walked.delete(id);
  }
  for (const key of walkedByStore.keys()) {
    if (walkedByStore.size <= MAX_STORES) break;
    walkedByStore.delete(key);
  }
}

/** List the whole store once (paths only), read the files named after `ids`, and remember what came of each id. */
async function walkForSources(
  storage: RuleSourceStorage,
  store: string,
  ids: readonly string[],
): Promise<Map<string, MemoryFile>> {
  const walkedAtMs = Date.now();
  const pathsById = await storage.findExistingMemoryPaths([...ids]);
  const sources = new Map<string, MemoryFile>();
  for (const [id, candidates] of pathsById) {
    for (const candidate of candidates) {
      const memory = await storage.readMemoryByPath(candidate);
      if (memory?.frontmatter.id === id) {
        sources.set(id, memory);
        break;
      }
    }
  }
  remember(store, new Map(ids.map((id) => [id, { path: sources.get(id)?.path ?? null, walkedAtMs }])));
  return sources;
}

async function recheck(storage: RuleSourceStorage, store: string, ids: readonly string[]): Promise<void> {
  try {
    await walkForSources(storage, store, ids);
  } catch (err) {
    log.debug(`rule source recheck failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    rechecks.delete(store);
  }
}

function recheckInBackground(storage: RuleSourceStorage, store: string, ids: readonly string[]): void {
  if (!rechecks.has(store)) rechecks.set(store, recheck(storage, store, ids));
}

/**
 * The memories with these ids. An id that has no active memory is left out.
 *
 * 1. Look where `writeMemory` puts the id. This runs every time, so a source
 *    that any process wrote a moment ago is found.
 * 2. Use what an earlier walk found. A source it did not find counts as absent;
 *    after {@link ABSENT_SOURCE_RECHECK_MS} a background walk looks again.
 * 3. Walk the store, and wait for it, for ids that no walk has looked for and
 *    for files that are no longer where a walk found them.
 */
export async function readUnprojectedRuleSources(
  storage: RuleSourceStorage,
  ids: readonly string[],
): Promise<Map<string, MemoryFile>> {
  const sources = new Map<string, MemoryFile>();
  if (ids.length === 0) return sources;
  const store = path.resolve(storage.dir);
  await readSources(storage, await probeUsualPaths(storage.dir, ids), sources);

  const known = walkedByStore.get(store);
  const remembered = new Map<string, string>();
  const absent = new Set<string>();
  const stale: string[] = [];
  for (const id of ids) {
    const earlier = sources.has(id) ? undefined : known?.get(id);
    if (earlier === undefined) continue;
    if (earlier.path !== null) {
      remembered.set(id, earlier.path);
      continue;
    }
    absent.add(id);
    if (Date.now() - earlier.walkedAtMs >= ABSENT_SOURCE_RECHECK_MS) stale.push(id);
  }
  await readSources(storage, remembered, sources);

  const unknown = ids.filter((id) => !sources.has(id) && !absent.has(id));
  if (unknown.length > 0) {
    // One walk answers for every id, so the stale ones come along.
    for (const [id, memory] of await walkForSources(storage, store, [...unknown, ...stale])) sources.set(id, memory);
  } else if (stale.length > 0) {
    recheckInBackground(storage, store, stale);
  }
  return sources;
}
