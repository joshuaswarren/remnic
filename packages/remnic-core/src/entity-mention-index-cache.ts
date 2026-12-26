import path from "node:path";
import type { Stats } from "node:fs";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { raceAbort } from "./abort-error.js";
import { entityMentionEpoch } from "./entity-mention-epoch.js";
import { log } from "./logger.js";
import { compareStrings } from "./eval-trajectory-contracts.js";

/**
 * In-memory entity mention index.
 *
 * Scope (namespaces, dirs, secure-store key, alias map, native revision) is
 * the cache key. Mention epoch and entity-file mutation are identity inside
 * the slot, not part of the key:
 *
 * - metadata-only corpus bumps do not move the epoch, so the next recall hits
 * - entity-file changes rebuild from entity files before the recall returns,
 *   reusing memory snippets (no fact scan). A new entity is visible on that
 *   recall; its memory snippets arrive with the next full reconcile. A new
 *   canonical id schedules that reconcile. Callers share one scan. One
 *   caller's abort stops that caller waiting and leaves the scan running
 *   for the others
 * - memory create/edit/delete moves the epoch. The recall serves the last
 *   index immediately and one background reconcile runs, plus at most one
 *   follow-up if that scan overlaps a later write. A recall during either
 *   scan does not grant another follow-up. Further rescans wait for the
 *   next recall. After writes quiesce and `settleEntityMentionIndex`
 *   finishes, the index matches a full rebuild
 * - secure-store key, alias map, and native revision stay in the key, so a
 *   change is a miss and awaits a full rebuild. A locked store never reads
 *   another key's plaintext. Evicting that older scope also stops its scan
 *   from publishing the persisted index
 * - a persisted index is readable per storage root. A process-wide cache
 *   clear blocks every root until that root's own post-clear build publishes.
 *   One root publishing does not reopen another root's file
 */

const MAX_SLOTS = 32;
const SETTLE_ROUNDS = 8;

export type EntityMentionIdentity = {
  mentionEpoch: string;
  entityMutation: string;
};

type ScopedStorage = {
  dir: string;
  hotCacheKeyId?(): string;
  /**
   * Stable fingerprint of the secure-store key BYTES (issue #1902 across a
   * restart): `hotCacheKeyId` is a process-local instance id, so two keys
   * can share its id after a restart — only the fingerprint keeps a keyed
   * store from serving an index another key wrote.
   */
  secureStoreKeyFingerprint?(): string;
  entityAliases?: Readonly<Record<string, string>> | null;
  getEntityMutationVersion?(): number;
};

type Slot = {
  scopeKey: string;
  index: unknown;
  identity: EntityMentionIdentity;
  token: number;
  rebuild: Promise<void> | null;
  entityJob: Promise<void> | null;
  again: boolean;
  followUps: number;
  currentIdentity: () => EntityMentionIdentity;
  buildFull: (abortSignal?: AbortSignal) => Promise<unknown>;
};

const slots = new Map<string, Slot>();
const rebuildsByScope = new Map<string, number>();
const GENERATION_STRIDE = 1_000_000_000;
let clearEpoch = 0;
const localGenerationByDir = new Map<string, number>();
const publishedGenerationByDir = new Map<string, number>();
const persistTailByDir = new Map<string, Promise<void>>();

let persistedReadObserverForTest: ((file: string) => void) | undefined;

/** Test-only: observe every whole-file read of a persisted mention index (#3752). */
export function setPersistedMentionIndexReadObserverForTest(observer?: (file: string) => void): void {
  persistedReadObserverForTest = observer;
}

function notePersistedMentionIndexRead(file: string): void {
  persistedReadObserverForTest?.(file);
}

function resolveMentionDir(dir: string): string {
  return path.resolve(dir);
}

export function entityMentionCacheGeneration(dir: string): number {
  const resolved = resolveMentionDir(dir);
  return clearEpoch * GENERATION_STRIDE + (localGenerationByDir.get(resolved) ?? 0);
}

export function entityMentionPersistedIndexReadable(dir: string): boolean {
  const resolved = resolveMentionDir(dir);
  const local = localGenerationByDir.get(resolved) ?? 0;
  if (clearEpoch === 0 && local === 0) return true;
  return publishedGenerationByDir.get(resolved) === entityMentionCacheGeneration(resolved);
}

function dirsInScope(scopeKey: string): string[] {
  const nsEnd = scopeKey.indexOf("\u001e");
  const storageEnd = nsEnd === -1 ? -1 : scopeKey.indexOf("\u001e", nsEnd + 1);
  if (nsEnd === -1 || storageEnd === -1) return [];
  return scopeKey
    .slice(nsEnd + 1, storageEnd)
    .split("\u001f")
    .map((part) => part.split("\u001d")[0] ?? "")
    .filter((dir) => dir.length > 0)
    .map((dir) => resolveMentionDir(dir));
}

function persistedMentionIndexFiles(scopeKey: string): string[] {
  return dirsInScope(scopeKey).map(persistedIndexFile);
}

function bumpScopeDirs(scopeKey: string): void {
  for (const dir of dirsInScope(scopeKey)) {
    localGenerationByDir.set(dir, (localGenerationByDir.get(dir) ?? 0) + 1);
  }
}

function captureDirGenerations(scopeKey: string): Map<string, number> {
  const captured = new Map<string, number>();
  for (const dir of dirsInScope(scopeKey)) captured.set(dir, entityMentionCacheGeneration(dir));
  return captured;
}

function generationsCurrent(captured: Map<string, number>): boolean {
  for (const [dir, generation] of captured) {
    if (entityMentionCacheGeneration(dir) !== generation) return false;
  }
  return true;
}

function publishDirGenerations(captured: Map<string, number>): void {
  for (const [dir, generation] of captured) {
    if (entityMentionCacheGeneration(dir) === generation) publishedGenerationByDir.set(dir, generation);
  }
}

type PersistedFileIdentity = { size: number; mtimeMs: number; ctimeMs: number; ino: number };

/** `digest` hashes the persisted entities; `key` hashes everything the file renders. */
export type PersistedMentionIndexSummary = { digest: string; key: string };

type PersistedEntry = {
  identity: PersistedFileIdentity;
  key: string;
  // Absent after this process writes the file: the next reader parses it once.
  loaded?: { index: unknown; digest: string };
};

// One parsed copy per persisted index file, reused while the file identity holds.
// Each whole-file decode of the incident's 30.5 MB file was a 58.2 MiB two-byte
// string; recalls and rebuilds paid it every time, concurrently (#3752).
const persistedByFile = new Map<string, PersistedEntry>();
const persistedLoads = new Map<string, Promise<PersistedEntry | null>>();

/** Test-only: the persisted index files currently held in memory. */
export function persistedMentionIndexCachedFilesForTest(): string[] {
  return [...persistedByFile.keys()];
}

function persistedIndexFile(dir: string): string {
  return path.join(resolveMentionDir(dir), "state", "entity-mention-index.json");
}

/**
 * Sidecar for the identity a persisted index was built at. Kept OUT of the
 * index file itself: the file's content key stays stable when a rebuild only
 * moves freshness, so an unchanged rebuild updates this small file instead of
 * rewriting the whole index (#3752). Consumers compare the sidecar's recorded
 * `key` against the index's own key before trusting `mentionIdentity`.
 */
export function persistedMentionIndexMetaFile(dir: string): string {
  return `${persistedIndexFile(dir)}.meta`;
}

// Least-recently-used: a long-running process that touches many storage roots
// keeps at most MAX_SLOTS parsed indexes, the same bound as `slots` (#3752 review).
function rememberPersisted(file: string, entry: PersistedEntry): void {
  persistedByFile.delete(file);
  persistedByFile.set(file, entry);
  for (const oldest of persistedByFile.keys()) {
    if (persistedByFile.size <= MAX_SLOTS) break;
    persistedByFile.delete(oldest);
  }
}

function fileIdentity(st: Stats): PersistedFileIdentity {
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}

function sameFileIdentity(left: PersistedFileIdentity, right: PersistedFileIdentity): boolean {
  return left.size === right.size && left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs && left.ino === right.ino;
}

async function loadPersistedEntry<T>(
  file: string,
  parse: (raw: string) => T | null,
  summarize: (index: T) => PersistedMentionIndexSummary,
): Promise<PersistedEntry | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    persistedByFile.delete(file);
    return null;
  }
  try {
    // The identity comes from the handle that is read, so it always matches the bytes parsed.
    const identity = fileIdentity(await handle.stat());
    const cached = persistedByFile.get(file);
    if (cached?.loaded && sameFileIdentity(cached.identity, identity)) {
      rememberPersisted(file, cached);
      return cached;
    }
    notePersistedMentionIndexRead(file);
    const index = parse(await handle.readFile("utf-8"));
    if (!index) {
      persistedByFile.delete(file);
      return null;
    }
    const { digest, key } = summarize(index);
    const entry: PersistedEntry = { identity, key, loaded: { index, digest } };
    rememberPersisted(file, entry);
    return entry;
  } catch {
    persistedByFile.delete(file);
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Read the persisted index for `dir`. Concurrent callers share one load, and an
 * unchanged file is never decoded again. Treat the returned index as read-only:
 * every caller shares it. A missing or unreadable file reads as null.
 */
export async function readPersistedEntityMentionIndex<T>(
  dir: string,
  parse: (raw: string) => T | null,
  summarize: (index: T) => PersistedMentionIndexSummary,
  abortSignal?: AbortSignal,
): Promise<{ index: T; digest: string } | null> {
  const file = persistedIndexFile(dir);
  let load = persistedLoads.get(file);
  if (!load) {
    const started = loadPersistedEntry(file, parse, summarize);
    load = started.finally(() => {
      if (persistedLoads.get(file) === load) persistedLoads.delete(file);
    });
    persistedLoads.set(file, load);
  }
  const entry = await raceAbort(load, abortSignal, "entity recall aborted");
  if (!entry?.loaded) return null;
  // SAFETY: an entry is loaded only through `parse`, and every reader of a
  // persisted index file passes the same parser, so the stored index is its T.
  return { index: entry.loaded.index as T, digest: entry.loaded.digest };
}

/**
 * A warm slot just served this scope: its index is what the persisted file
 * already renders (equal keys mean equal file content), so let it answer the
 * next persisted load without a parse. The write path deliberately leaves
 * `loaded` absent — every written file must be parsed once — but a slot that
 * already passed its freshness check is that parse, one recall earlier (#3529).
 */
export function noteWarmPersistedMentionIndex<T>(
  dir: string,
  summarize: () => PersistedMentionIndexSummary,
  index: T,
): void {
  const file = persistedIndexFile(dir);
  const cached = persistedByFile.get(file);
  if (!cached || cached.loaded) return;
  // The summary walks every entity (~45 MB of JSON + sha256 on the #3752
  // host); pay it only when an un-parsed entry can actually be filled.
  const summary = summarize();
  if (cached.key !== summary.key) return;
  rememberPersisted(file, { ...cached, loaded: { index, digest: summary.digest } });
}

export async function writePersistedEntityMentionIndex(
  dir: string,
  generation: number,
  key: string,
  render: () => Iterable<string>,
): Promise<void> {
  const resolved = resolveMentionDir(dir);
  const previous = persistTailByDir.get(resolved) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    if (entityMentionCacheGeneration(resolved) !== generation) return;
    const file = persistedIndexFile(resolved);
    await mkdir(path.dirname(file), { recursive: true });
    // Unchanged content is detected from the key of the bytes last seen on disk,
    // with the file identity proving nobody rewrote them since; the file is never
    // decoded just to compare it (#3752).
    const known = persistedByFile.get(file);
    if (known?.key === key) {
      const current = await stat(file).catch(() => null);
      if (current && sameFileIdentity(known.identity, fileIdentity(current))) return;
    }
    if (entityMentionCacheGeneration(resolved) !== generation) return;
    // Chunks go straight to the file, so no concatenated copy of the content is built.
    await writeFile(file, render(), "utf-8");
    rememberPersisted(file, { identity: fileIdentity(await stat(file)), key });
  });
  persistTailByDir.set(resolved, run.then(() => undefined, () => undefined));
  await run;
}

function discardPersistedMentionIndex(scopeKey: string): void {
  for (const dir of dirsInScope(scopeKey)) {
    void rm(persistedIndexFile(dir), { force: true }).catch(() => undefined);
    void rm(persistedMentionIndexMetaFile(dir), { force: true }).catch(() => undefined);
  }
}

function throwIfMentionAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error ? reason : new Error("entity mention rebuild aborted");
}

function deduped(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sameEntityMentionIdentity(left: EntityMentionIdentity, right: EntityMentionIdentity): boolean {
  return left.mentionEpoch === right.mentionEpoch && left.entityMutation === right.entityMutation;
}

function sameIdentity(left: EntityMentionIdentity, right: EntityMentionIdentity): boolean {
  return sameEntityMentionIdentity(left, right);
}

function noteRebuild(scopeKey: string): void {
  rebuildsByScope.set(scopeKey, (rebuildsByScope.get(scopeKey) ?? 0) + 1);
}

function scopeFamily(scopeKey: string): string {
  const segments = scopeKey.split("\u001e");
  const namespaceKey = segments[0] ?? "";
  const storageKey = segments[1] ?? "";
  const dirs = storageKey
    .split("\u001f")
    .map((part) => part.split("\u001d")[0] ?? "")
    .join("\u001f");
  // The corpus filter mode (segment 4, WB #377) keeps its own family so two
  // modes over the same scope never evict each other's warm slot on every
  // recall. Only the stable mode name before its version suffix joins the
  // family: obsolete revisions and lifecycle generations within one mode
  // still share it and replace one another.
  const mode = (segments[3] ?? "").split(":")[0] ?? "";
  return `${namespaceKey}\u001e${dirs}\u001e${mode}`;
}

function forgetScope(scopeKey: string, bumpPersisted = false): void {
  const slot = slots.get(scopeKey);
  if (slot) {
    slot.token += 1;
    slot.again = false;
  }
  if (bumpPersisted) bumpScopeDirs(scopeKey);
  // An evicted scope releases its parsed persisted indexes along with its slot.
  for (const file of persistedMentionIndexFiles(scopeKey)) persistedByFile.delete(file);
  slots.delete(scopeKey);
  rebuildsByScope.delete(scopeKey);
}

function evictOldest(scopeKey: string): void {
  if (slots.size < MAX_SLOTS || slots.has(scopeKey)) return;
  const oldest = slots.keys().next().value;
  if (typeof oldest === "string") forgetScope(oldest);
}

function evictSameFamily(scopeKey: string): void {
  const family = scopeFamily(scopeKey);
  for (const key of [...slots.keys()]) {
    if (key !== scopeKey && scopeFamily(key) === family) forgetScope(key, true);
  }
}

function wantsSnippetReconcile(index: unknown): boolean {
  return (
    !!index &&
    typeof index === "object" &&
    (index as { pendingSnippetReconcile?: boolean }).pendingSnippetReconcile === true
  );
}

function armRebuild(slot: Slot): void {
  // A recall that arrives while a scan is already running must not grant
  // another follow-up. The chain stops after the one already armed.
  if (!slot.rebuild) slot.followUps = 1;
  startRebuild(slot);
}

function startRebuild(slot: Slot): void {
  // A recall that arrives during a scan is not a write. The follow-up is
  // armed only when the scan's end identity differs from the identity it
  // started with. Setting `again` here made every concurrent recall pay a
  // second full corpus scan after a stable rebuild.
  if (slot.rebuild) return;
  const token = slot.token;
  const captured = captureDirGenerations(slot.scopeKey);
  noteRebuild(slot.scopeKey);
  const started = slot.currentIdentity();
  slot.again = false;
  const handle: { pending: Promise<void> | null } = { pending: null };
  handle.pending = slot
    .buildFull(undefined)
    .then((index) => {
      if (slot.token !== token || !generationsCurrent(captured)) return;
      publishDirGenerations(captured);
      const ended = slot.currentIdentity();
      slot.index = index;
      if (sameIdentity(started, ended)) {
        slot.identity = ended;
        return;
      }
      // Scan overlapped later writes. Keep the start identity so the next
      // recall stays stale and exactly one follow-up reconcile runs.
      slot.identity = started;
      slot.again = true;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`entity mention index rebuild failed: ${message}`);
    })
    .finally(() => {
      if (slot.rebuild === handle.pending) slot.rebuild = null;
      // One automatic follow-up per caller-started rebuild. A store that keeps
      // changing during every scan waits for the next recall (or settle) instead
      // of chaining full scans with nobody waiting.
      if (!slot.again || slot.followUps <= 0) return;
      slot.again = false;
      slot.followUps -= 1;
      startRebuild(slot);
    });
  slot.rebuild = handle.pending;
}

export function entityMentionScopeKey(
  namespaces: readonly string[] | undefined,
  storages: readonly ScopedStorage[],
  nativeRevision: string,
  mode = "",
): string {
  const namespaceKey = deduped(namespaces ?? []).join("\u001f");
  const storageKey = storages
    .map((storage) => {
      const aliases = Object.entries(storage.entityAliases ?? {}).sort(([left], [right]) =>
        compareStrings(left, right),
      );
      return `${path.resolve(storage.dir)}\u001d${storage.secureStoreKeyFingerprint?.() ?? storage.hotCacheKeyId?.() ?? ""}\u001d${JSON.stringify(aliases)}`;
    })
    .join("\u001f");
  // `mode` rides as a fourth segment so corpora filtered differently never
  // share a warm slot or a persisted cold-serve; dirsInScope/scopeFamily only
  // read the first two segments, so their parsing is unchanged.
  return `${namespaceKey}\u001e${storageKey}\u001e${nativeRevision}${mode ? `\u001e${mode}` : ""}`;
}

export function entityMentionIdentity(storages: readonly ScopedStorage[]): EntityMentionIdentity {
  return {
    mentionEpoch: storages.map((storage) => String(entityMentionEpoch.current(storage.dir))).join("\u001f"),
    entityMutation: storages.map((storage) => String(storage.getEntityMutationVersion?.() ?? 0)).join("\u001f"),
  };
}

export function entityMentionFullRebuildsStarted(scopeKey: string): number {
  return rebuildsByScope.get(scopeKey) ?? 0;
}

export function entityMentionIndexScopeKeys(): string[] {
  return [...slots.keys()];
}

export function dropEntityMentionIndexCache(scopeKey?: string): void {
  if (scopeKey === undefined) {
    clearEpoch += 1;
    persistedByFile.clear();
    for (const key of [...slots.keys()]) {
      discardPersistedMentionIndex(key);
      forgetScope(key);
    }
    return;
  }
  discardPersistedMentionIndex(scopeKey);
  forgetScope(scopeKey, true);
}

/**
 * Test-only: drop every in-memory structure a process restart resets —
 * slots, parsed persisted entries, in-flight loads, and generation maps —
 * while leaving all on-disk state (the persisted index file and the version
 * sentinel logs) untouched. `dropEntityMentionIndexCache` cannot simulate a
 * restart: it also deletes the persisted index file.
 */
export function resetEntityMentionIndexMemoryForTest(): void {
  clearEpoch = 0;
  slots.clear();
  rebuildsByScope.clear();
  localGenerationByDir.clear();
  publishedGenerationByDir.clear();
  persistTailByDir.clear();
  persistedByFile.clear();
  persistedLoads.clear();
}

export async function settleEntityMentionIndex(scopeKey?: string): Promise<void> {
  const matches = (slot: Slot) => scopeKey === undefined || slot.scopeKey === scopeKey;
  for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
    for (const slot of slots.values()) {
      if (!matches(slot)) continue;
      if (!slot.rebuild && slot.again) {
        slot.again = false;
        startRebuild(slot);
      }
    }
    const pending = [...slots.values()].filter((slot) => matches(slot) && slot.rebuild).map((slot) => slot.rebuild!);
    if (pending.length === 0) return;
    await Promise.all(pending);
  }
}

/**
 * The index a fully current slot would serve without any I/O (issue #3529).
 * Used by the recall path to run its fast absence check on the warm index
 * instead of rereading the persisted index file. The gate is stricter than
 * `resolveEntityMentionIndex`'s serve rule on purpose: resolve serves a
 * mention-epoch-drifted slot while arming its background reconciliation,
 * but a peek that served the same stale slot would bypass resolve entirely
 * and the rebuild would never be scheduled. Any identity drift — mutation
 * or mention epoch — must fall through to the resolver.
 */
export function peekWarmEntityMentionIndex<T>(
  scopeKey: string,
  currentIdentity: () => EntityMentionIdentity,
): T | undefined {
  const existing = slots.get(scopeKey);
  if (!existing) return undefined;
  if (!sameIdentity(existing.identity, currentIdentity())) return undefined;
  // SAFETY: the slot stores whatever index T this scope's resolver built;
  // sameIdentity above established the slot belongs to this scope's caller.
  return existing.index as T;
}

export async function resolveEntityMentionIndex<T>(options: {
  scopeKey: string;
  currentIdentity: () => EntityMentionIdentity;
  buildFull: (abortSignal?: AbortSignal) => Promise<T>;
  rebuildEntities: (previous: T, abortSignal?: AbortSignal) => Promise<T>;
  /**
   * A persisted index the caller already loaded for this scope, offered with
   * the identity recorded when it was built. Served only when that identity
   * still equals the live identity — i.e. no corpus or entity write has
   * landed since the publish — in which case the cold slot is seeded with it
   * and `buildFull`'s full corpus scan is skipped entirely. Any drift falls
   * through to the normal build path; a write racing the serve leaves the
   * slot one identity behind, which the next recall reconciles exactly like
   * a warm slot's.
   */
  loadServablePersisted?: () => { index: T; identity: EntityMentionIdentity } | null;
  abortSignal?: AbortSignal;
}): Promise<T> {
  const live = options.currentIdentity();
  const existing = slots.get(options.scopeKey);
  if (!existing) {
    evictSameFamily(options.scopeKey);
    evictOldest(options.scopeKey);
    // Generations captured before the persisted read: a clear or family
    // eviction landing mid-read must not let the serve re-publish the files
    // it just invalidated, same rule as the buildFull path below.
    const serveCaptured = captureDirGenerations(options.scopeKey);
    const persisted = options.loadServablePersisted?.() ?? null;
    if (
      persisted &&
      sameIdentity(persisted.identity, options.currentIdentity()) &&
      generationsCurrent(serveCaptured)
    ) {
      publishDirGenerations(serveCaptured);
      slots.set(options.scopeKey, {
        scopeKey: options.scopeKey,
        index: persisted.index,
        identity: persisted.identity,
        token: 0,
        rebuild: null,
        entityJob: null,
        again: false,
        followUps: 0,
        currentIdentity: options.currentIdentity,
        buildFull: options.buildFull,
      });
      return persisted.index;
    }
    noteRebuild(options.scopeKey);
    const captured = captureDirGenerations(options.scopeKey);
    const started = options.currentIdentity();
    const index = await options.buildFull(options.abortSignal);
    // A clear or family eviction during this first scan must not publish it.
    if (!generationsCurrent(captured)) return index;
    publishDirGenerations(captured);
    const ended = options.currentIdentity();
    evictSameFamily(options.scopeKey);
    evictOldest(options.scopeKey);
    const slot: Slot = {
      scopeKey: options.scopeKey,
      index,
      identity: sameIdentity(started, ended) ? ended : started,
      token: 0,
      rebuild: null,
      entityJob: null,
      again: false,
      followUps: 0,
      currentIdentity: options.currentIdentity,
      buildFull: options.buildFull,
    };
    slots.set(options.scopeKey, slot);
    if (!sameIdentity(started, ended)) armRebuild(slot);
    return index;
  }
  existing.currentIdentity = options.currentIdentity;
  existing.buildFull = options.buildFull;
  while (existing.identity.entityMutation !== options.currentIdentity().entityMutation) {
    throwIfMentionAborted(options.abortSignal);
    const pending = existing.entityJob;
    if (pending) {
      await raceAbort(pending, options.abortSignal, "entity mention rebuild aborted");
      continue;
    }
    const liveNow = options.currentIdentity();
    const epochBefore = existing.identity.mentionEpoch;
    const mutationBefore = liveNow.entityMutation;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    existing.entityJob = gate;
    existing.token += 1;
    existing.again = false;
    const token = existing.token;
    const captured = captureDirGenerations(existing.scopeKey);
    // Shared scan. This caller's abort stops its wait and leaves the scan
    // running. Publish when the scan settles, even if this caller has left.
    // A family eviction bumps the token and the root generation; this scan
    // must not install its result or start a follow-up that would republish.
    const scan = options.rebuildEntities(existing.index as T, undefined);
    void scan
      .then(
        (rebuilt) => {
          if (existing.token !== token || !generationsCurrent(captured)) return;
          const now = options.currentIdentity();
          existing.index = rebuilt;
          const epochStable = epochBefore === liveNow.mentionEpoch && epochBefore === now.mentionEpoch;
          const mutationStable = mutationBefore === now.entityMutation;
          existing.identity = {
            entityMutation: mutationStable ? now.entityMutation : mutationBefore,
            mentionEpoch: epochStable ? now.mentionEpoch : epochBefore,
          };
          if (existing.identity.mentionEpoch !== now.mentionEpoch || wantsSnippetReconcile(rebuilt)) {
            armRebuild(existing);
          }
        },
        () => {},
      )
      .finally(() => {
        if (existing.entityJob === gate) existing.entityJob = null;
        release();
      });
    const rebuilt = await raceAbort(scan, options.abortSignal, "entity mention rebuild aborted");
    throwIfMentionAborted(options.abortSignal);
    return rebuilt;
  }
  if (existing.identity.mentionEpoch !== live.mentionEpoch) {
    armRebuild(existing);
    return existing.index as T;
  }
  return existing.index as T;
}

entityMentionEpoch.registerReset(() => {
  dropEntityMentionIndexCache();
});
