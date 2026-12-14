import { resolveNamespaceCapabilities } from "./capabilities.js";
import { readNativeChunks } from "./entity-recall-reads.js";
import { renderAuthorityBoundContent } from "./recall-context-composition.js";
import { createHash } from "node:crypto";
import { sanitizeMemoryContent } from "./sanitize.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { NativeKnowledgeChunk } from "./native-knowledge.js";
import { compareEntityTimestamps, normalizeEntityName, type StorageManager } from "./storage.js";
import { normalizeEntityText, resolveRequestedEntitySectionKeys } from "./entity-schema.js";
import type { EntityStructuredSection, MemoryFile, PluginConfig, TranscriptEntry } from "./types.js";
import { truncateGraphemeSafe } from "./whitespace.js";
import { prepareAliasQuery, scoreAliasMatch, tokenize } from "./entity-alias-score.js";
import {
  detectEntityQueryMode,
  isStructuralEntityFollowUpQuery,
  type EntityQueryMode,
} from "./entity-retrieval-i18n.js";
import { buildOriginStructuredSections, sanitizeOriginatedFacts, type EntityOriginStructuredSection } from "./entity-origin-fields.js";
import {
  checkEntityRecallAbort,
  entityRecallSectionAbsent,
  yieldEntityRecallScan,
  yieldEntityRecallScanEvery,
} from "./entity-recall-cancellation.js";
import { applyCarriedMemorySnippets } from "./entity-mention-carry.js";
import {
  entityMentionCacheGeneration,
  entityMentionIdentity,
  entityMentionPersistedIndexReadable,
  entityMentionScopeKey,
  noteWarmPersistedMentionIndex,
  peekWarmEntityMentionIndex,
  persistedMentionIndexMetaFile,
  readPersistedEntityMentionIndex,
  resolveEntityMentionIndex,
  writePersistedEntityMentionIndex,
  type EntityMentionIdentity,
  type PersistedMentionIndexSummary,
} from "./entity-mention-index-cache.js";
const ENTITY_INDEX_VERSION = 3;
const RECENT_TRANSCRIPT_LOOKBACK_HOURS = 24;
const INSTRUCTION_LIKE_RE = /\b(always|never|must|should|remember to|do not|don't|process|workflow|template|checklist|instruction)\b/i;
const METADATA_WRAPPER_RE = /^(source|context|metadata|notes?):/i;
const BELIEF_LEDGER_SECTION_KEY = "belief_ledger";
const BELIEF_LEDGER_FACT_RE = /^claim=([^;]+);\s*status=([^;]+);\s*updatedAt=([^;]+);\s*(.+)$/;
type EntityMentionIndexEntry = {
  canonicalId: string;
  name: string;
  type: string;
  summary?: string;
  aliases: string[];
  facts: string[];
  timelineFacts: string[];
  timelineFactOrigins?: Array<string | undefined>;
  structuredSections: EntityOriginStructuredSection[];
  timeline: Array<{
    timestamp: string;
    text: string;
    source?: string;
    sessionKey?: string;
    principal?: string;
    origin?: string;
  }>;
  relationships: Array<{ target: string; label: string }>;
  activity: Array<{ date: string; note: string }>;
  factCount: number;
  memorySnippets: string[]; memorySnippetOrigins?: Array<string | undefined>;
  nativeChunks: Array<{
    chunkId: string;
    title: string;
    sourceKind: NativeKnowledgeChunk["sourceKind"];
    sourcePath: string;
    snippet: string;
    derivedDate?: string;
  }>;
};
type EntityMentionIndex = {
  version: number;
  updatedAt: string;
  entityStatusVersion?: number;
  entities: EntityMentionIndexEntry[];
  /** In-memory only. A new canonical id had no snippets to carry. */
  pendingSnippetReconcile?: boolean;
};
type EntityCandidate = {
  entry: EntityMentionIndexEntry;
  alias: string;
  score: number;
  source: "query" | "recent_turn";
};
type EntityHintSnippet = {
  text: string;
  score: number;
  kind: "summary" | "fact" | "section" | "relationship" | "activity" | "memory" | "native"; origin?: string;
};
export interface BuildEntityRecallSectionOptions {
  config: PluginConfig;
  storage: StorageManager;
  namespaceStorage?: (namespace: string) => Promise<StorageManager>;
  query: string;
  recallNamespaces?: string[];
  recentTurns: number;
  maxHints: number;
  maxSupportingFacts: number;
  maxRelatedEntities: number;
  maxChars: number;
  transcriptEntries: TranscriptEntry[];
  originAuthorityEnabled?: boolean; untrustedOrigins?: readonly string[];
  /**
   * Cancels the build at its next checkpoint (issue #2291).  Entity recall reads
   * every entity and memory file across the recalled namespaces, which is
   * minutes of work on a large or slow store; without this the scan kept running
   * after the recall that asked for it had been abandoned.
   */
  abortSignal?: AbortSignal;
}
function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}
/**
 * COS-825: the output only depends on the first maxLength display units, so
 * normalization runs over a bounded prefix. Inputs longer than the prefix
 * always take the truncate path (no short-circuit), so ordinary content keeps
 * its exact output; only content whose first 4 KiB collapses to under one
 * line of text (pathological leading whitespace) can differ.
 */
const COMPACT_LINE_PRESLICE_UNITS = 4_096;

function compactLine(value: string, maxLength: number = 220): string {
  let sliced = value.length > COMPACT_LINE_PRESLICE_UNITS ? value.slice(0, COMPACT_LINE_PRESLICE_UNITS) : value;
  // Never split a surrogate pair at the prefix boundary: a lone high surrogate
  // would survive normalization and render as a malformed snippet (COS-825
  // review round 3).
  if (sliced.length > 0) {
    const last = sliced.charCodeAt(sliced.length - 1);
    if (last >= 0xd800 && last <= 0xdbff && sliced.length < value.length) sliced = sliced.slice(0, -1);
  }
  const normalized = sliced.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength && sliced === value) return normalized;
  return `${truncateGraphemeSafe(normalized, maxLength - 1).trimEnd()}…`;
}
function dedupeHintSnippetsByText(snippets: EntityHintSnippet[]): EntityHintSnippet[] {
  const deduped = new Map<string, EntityHintSnippet>();
  for (const snippet of snippets) {
    const key = normalizeEntityText(snippet.text);
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, snippet);
      continue;
    }
    if (existing.origin !== snippet.origin) {
      existing.origin = undefined;
    }
  }
  return [...deduped.values()];
}
function isBeliefLedgerSection(section: Pick<EntityStructuredSection, "key">): boolean {
  return normalizeEntityText(section.key).replace(/\s+/g, "_") === BELIEF_LEDGER_SECTION_KEY;
}
function beliefLedgerFactKeys(sections: EntityStructuredSection[]): Set<string> {
  const keys = new Set<string>();
  for (const section of sections) {
    if (!isBeliefLedgerSection(section)) continue;
    for (const fact of section.facts) {
      keys.add(normalizeEntityText(fact));
    }
  }
  return keys;
}
type RecalledEntityFact = { text: string; sourceIndex: number };
function recallFactsForStructuredSection(section: EntityStructuredSection): RecalledEntityFact[] {
  if (!isBeliefLedgerSection(section)) {
    return section.facts.map((text, sourceIndex) => ({ text, sourceIndex }));
  }
  return currentActiveBeliefLedgerFactTexts(section.facts);
}
function currentActiveBeliefLedgerFactTexts(facts: string[]): RecalledEntityFact[] {
  const byClaim = new Map<string, { status: string; updatedAtMs: number; texts: RecalledEntityFact[] }>();
  for (const [sourceIndex, fact] of facts.entries()) {
    const match = BELIEF_LEDGER_FACT_RE.exec(fact.trim());
    if (!match) continue;
    const [, claimId, status, updatedAt, text] = match;
    const updatedAtMs = Date.parse(updatedAt);
    if (!claimId?.trim() || !status?.trim() || !Number.isFinite(updatedAtMs) || !text?.trim()) continue;
    const normalizedStatus = status.trim().toLowerCase();
    const normalizedClaimId = claimId.trim();
    const current = byClaim.get(normalizedClaimId);
    const inactiveTieWins =
      current &&
      updatedAtMs === current.updatedAtMs &&
      current.status === "active" &&
      normalizedStatus !== "active";
    if (!current || updatedAtMs > current.updatedAtMs || inactiveTieWins) {
      byClaim.set(normalizedClaimId, { status: normalizedStatus, updatedAtMs, texts: [{ text: text.trim(), sourceIndex }] });
      continue;
    }
    if (updatedAtMs === current.updatedAtMs && current.status === normalizedStatus) {
      current.texts.push({ text: text.trim(), sourceIndex });
    }
  }
  return [...byClaim.values()].flatMap((current) => current.status === "active" ? current.texts : []);
}
function relationLine(entry: EntityMentionIndexEntry, relationship: { target: string; label: string }): string {
  const normalizedLabel = relationship.label.replace(/\s+/g, " ").trim();
  if (normalizedLabel.length === 0) return `${entry.name} is connected to ${relationship.target}`;
  return `${entry.name} ${normalizedLabel} ${relationship.target}`;
}
function isLikelyInstructionLike(value: string): boolean {
  return INSTRUCTION_LIKE_RE.test(value) || METADATA_WRAPPER_RE.test(value);
}
function sanitizeEntityFact(fact: string): string {
  const sanitized = sanitizeMemoryContent(fact);
  const clean = sanitized.text.trim();
  if (!clean) return "";
  if (INSTRUCTION_LIKE_RE.test(clean) && clean.length > 100) return "";
  return clean;
}
function scoreHintSnippet(snippet: EntityHintSnippet, queryTokens: string[]): EntityHintSnippet | null {
  const normalized = normalizeEntityText(snippet.text);
  if (!normalized) return null;
  const scored = { ...snippet };
  if (isLikelyInstructionLike(scored.text) && scored.kind !== "summary") {
    scored.score -= 3;
  }
  const overlap = queryTokens.filter((token) => normalized.includes(token)).length;
  scored.score += overlap * 2;
  if (METADATA_WRAPPER_RE.test(scored.text)) scored.score -= 2;
  if (scored.text.length <= 160) scored.score += 1;
  return scored.score > 0 ? scored : null;
}
function sortTimelineEntriesDesc(
  left: EntityMentionIndexEntry["timeline"][number],
  right: EntityMentionIndexEntry["timeline"][number],
): number {
  const timestampOrder = compareEntityTimestamps(right.timestamp, left.timestamp);
  if (timestampOrder !== 0) {
    return timestampOrder;
  }
  return right.text.localeCompare(left.text);
}
function jaccardSimilarity(a: string, b: string): number {
  const aTokens = new Set(tokenize(a));
  const bTokens = new Set(tokenize(b));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let intersection = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) intersection += 1;
  }
  const union = new Set([...aTokens, ...bTokens]).size;
  return union === 0 ? 0 : intersection / union;
}
function buildAliasIndex(entries: EntityMentionIndexEntry[]): Map<string, EntityMentionIndexEntry[]> {
  const index = new Map<string, EntityMentionIndexEntry[]>();
  for (const entry of entries) {
    const aliases = uniqueStrings([entry.name, ...entry.aliases]).map(normalizeEntityText).filter(Boolean);
    for (const alias of aliases) {
      const existing = index.get(alias) ?? [];
      existing.push(entry);
      index.set(alias, existing);
    }
  }
  return index;
}
async function resolveEntityIndexStorages(
  storage: StorageManager,
  config: PluginConfig,
  recallNamespaces?: string[],
  namespaceStorage?: (namespace: string) => Promise<StorageManager>,
): Promise<StorageManager[]> {
  if (
    !resolveNamespaceCapabilities(config).namespaces ||
    !namespaceStorage ||
    !recallNamespaces ||
    recallNamespaces.length === 0
  ) {
    return [storage];
  }
  const storages: StorageManager[] = [];
  const seenDirs = new Set<string>();
  for (const namespace of uniqueStrings(recallNamespaces)) {
    try {
      const scopedStorage = await namespaceStorage(namespace);
      const storageDir = path.resolve(scopedStorage.dir);
      if (seenDirs.has(storageDir)) continue;
      seenDirs.add(storageDir);
      storages.push(scopedStorage);
    } catch {
      continue;
    }
  }
  return storages.length > 0 ? storages : [storage];
}
function parseEntityIndex(raw: string): EntityMentionIndex | null {
  try {
    const parsed = JSON.parse(raw) as Partial<EntityMentionIndex>;
    if (parsed.version !== ENTITY_INDEX_VERSION || !Array.isArray(parsed.entities)) return null;
    return parsed as EntityMentionIndex;
  } catch {
    return null;
  }
}

/**
 * sha256 of `JSON.stringify(entries)`, fed one entry at a time so the
 * whole-array string (45.4 MiB two-byte on the #3752 host) is never built.
 */
function entitiesDigest(entries: readonly EntityMentionIndexEntry[]): string {
  const hash = createHash("sha256").update("[");
  entries.forEach((entry, i) => {
    if (i > 0) hash.update(",");
    hash.update(JSON.stringify(entry));
  });
  return hash.update("]").digest("hex");
}

/** Everything `writeEntityIndexState` renders, so equal keys mean equal file content. */
function persistedIndexKey(index: EntityMentionIndex, digest: string): string {
  return JSON.stringify([index.version, index.updatedAt, index.entityStatusVersion ?? null, digest]);
}

function summarizeEntityIndex(index: EntityMentionIndex): PersistedMentionIndexSummary {
  const digest = entitiesDigest(index.entities);
  return { digest, key: persistedIndexKey(index, digest) };
}

async function readEntityIndexState(
  storage: StorageManager,
  abortSignal?: AbortSignal,
): Promise<{ index: EntityMentionIndex; digest: string } | null> {
  checkEntityRecallAbort(abortSignal);
  const persisted = await readPersistedEntityMentionIndex(storage.dir, parseEntityIndex, summarizeEntityIndex, abortSignal);
  checkEntityRecallAbort(abortSignal);
  return persisted;
}
async function readCurrentPersistedEntityIndex(
  storage: StorageManager,
  config: PluginConfig,
  recallNamespaces: string[] | undefined,
  namespaceStorage: ((namespace: string) => Promise<StorageManager>) | undefined,
  scopeKey: string,
  abortSignal?: AbortSignal,
): Promise<{ index: EntityMentionIndex; mentionIdentity: EntityMentionIdentity | null } | null> {
  if (
    resolveNamespaceCapabilities(config).namespaces &&
    namespaceStorage &&
    recallNamespaces &&
    recallNamespaces.length > 0
  ) {
    return null;
  }
  // Cheap generation gate first: an unreadable index is never worth loading.
  if (!entityMentionPersistedIndexReadable(storage.dir)) return null;
  const state = await readEntityIndexState(storage, abortSignal);
  // Recheck after the load: a cache clear during the read must not let an
  // invalidated index answer the negative-mention shortcut.
  if (!entityMentionPersistedIndexReadable(storage.dir) || !state || state.index.entityStatusVersion !== storage.getMemoryStatusVersion()) {
    return null;
  }
  const mentionIdentity = await readPersistedMentionIdentity(
    storage.dir,
    persistedIndexKey(state.index, state.digest),
    scopeKey,
  );
  return { index: state.index, mentionIdentity };
}
type CarriedMemorySnippets = Map<string, { memorySnippets: string[]; memorySnippetOrigins?: (string | undefined)[] }>;

function carriedMemorySnippets(index: EntityMentionIndex): CarriedMemorySnippets {
  return new Map(index.entities.map((entry) => [entry.canonicalId, {
    memorySnippets: entry.memorySnippets.slice(),
    memorySnippetOrigins: entry.memorySnippetOrigins?.slice(),
  }]));
}

function nativeEntityIndexRevision(chunks: NativeKnowledgeChunk[]): string {
  const projection = chunks.map((chunk) => [
    chunk.chunkId,
    chunk.sourcePath,
    chunk.title,
    chunk.sourceKind,
    uniqueStrings(chunk.aliases ?? []),
    compactLine(chunk.content, 180),
    chunk.derivedDate ?? null,
  ]);
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

async function writeEntityIndexState(
  storage: StorageManager,
  index: EntityMentionIndex,
  digest: string,
  persistGeneration: number,
  mentionIdentity: EntityMentionIdentity | undefined,
  scopeKey: string | undefined,
): Promise<void> {
  const key = persistedIndexKey(index, digest);
  await writePersistedEntityMentionIndex(
    storage.dir,
    persistGeneration,
    key,
    () => [JSON.stringify(index, null, 2), "\n"],
  );
  // The identity sidecar is a cold process's only freshness proof for the
  // index. Written after the index and bound to its content key AND scope
  // (alias map, secure-store key, native revision), so a partially published
  // or scope-drifted pair can only under-claim — a mismatch at read falls
  // back to a rebuild, never a stale serve.
  if (mentionIdentity && scopeKey && entityMentionCacheGeneration(storage.dir) === persistGeneration) {
    await writeFile(
      persistedMentionIndexMetaFile(storage.dir),
      JSON.stringify({ key, mentionIdentity, scopeKey }),
      "utf-8",
    );
  }
}

/**
 * The mention identity a persisted index was built at, or null when the
 * sidecar is absent, unreadable, or does not describe the current index
 * bytes. Only a matching identity lets a cold process serve the file without
 * rescanning the corpus.
 */
async function readPersistedMentionIdentity(
  dir: string,
  expectedKey: string,
  expectedScopeKey: string,
): Promise<EntityMentionIdentity | null> {
  try {
    const meta = JSON.parse(await readFile(persistedMentionIndexMetaFile(dir), "utf-8")) as {
      key?: unknown;
      scopeKey?: unknown;
      mentionIdentity?: { mentionEpoch?: unknown; entityMutation?: unknown };
    } | null;
    if (
      meta?.key !== expectedKey ||
      meta.scopeKey !== expectedScopeKey ||
      typeof meta.mentionIdentity?.mentionEpoch !== "string" ||
      typeof meta.mentionIdentity?.entityMutation !== "string"
    ) {
      return null;
    }
    return {
      mentionEpoch: meta.mentionIdentity.mentionEpoch,
      entityMutation: meta.mentionIdentity.entityMutation,
    };
  } catch {
    return null;
  }
}

function nativePseudoCanonicalId(chunk: NativeKnowledgeChunk): string {
  return `native:${createHash("sha256").update(chunk.sourcePath).digest("hex").slice(0, 12)}`;
}

function createPseudoNativeEntry(chunk: NativeKnowledgeChunk): EntityMentionIndexEntry {
  const canonicalId = nativePseudoCanonicalId(chunk);
  return {
    canonicalId,
    name: chunk.title,
    type: chunk.sourceKind,
    aliases: uniqueStrings(chunk.aliases ?? []),
    facts: [],
    structuredSections: [],
    timelineFacts: [],
    timeline: [],
    relationships: [],
    activity: [],
    factCount: 0,
    memorySnippets: [],
    nativeChunks: [
      {
        chunkId: chunk.chunkId,
        title: chunk.title,
        sourceKind: chunk.sourceKind,
        sourcePath: chunk.sourcePath,
        snippet: compactLine(chunk.content, 180),
        derivedDate: chunk.derivedDate,
      },
    ],
  };
}

function mergeNativeChunk(entry: EntityMentionIndexEntry, chunk: NativeKnowledgeChunk): void {
  const existing = entry.nativeChunks.find((item) => item.chunkId === chunk.chunkId);
  if (existing) return;
  entry.nativeChunks.push({
    chunkId: chunk.chunkId,
    title: chunk.title,
    sourceKind: chunk.sourceKind,
    sourcePath: chunk.sourcePath,
    snippet: compactLine(chunk.content, 180),
    derivedDate: chunk.derivedDate,
  });
  entry.aliases = uniqueStrings([...entry.aliases, ...(chunk.aliases ?? [])]);
}

function hasFreshNativeExplicitMention(
  index: EntityMentionIndex,
  nativeChunks: NativeKnowledgeChunk[],
  query: string,
): boolean {
  if (nativeChunks.length === 0) return false;
  const nativeCanonicalIds = new Set(nativeChunks.map(nativePseudoCanonicalId));
  const freshNativeIndex: EntityMentionIndex = {
    ...index,
    entities: [
      ...index.entities.filter((entry) => !nativeCanonicalIds.has(entry.canonicalId)),
      ...nativeChunks.map(createPseudoNativeEntry),
    ],
  };
  return resolveLanguageIndependentExplicitCandidates(freshNativeIndex, query).length > 0;
}

async function buildEntityMentionIndex(
  storage: StorageManager,
  config: PluginConfig,
  recallNamespaces?: string[],
  namespaceStorage?: (namespace: string) => Promise<StorageManager>,
  nativeChunksOverride?: NativeKnowledgeChunk[],
  resolvedStorages?: StorageManager[],
  abortSignal?: AbortSignal,
  carrySnippets?: CarriedMemorySnippets,
): Promise<EntityMentionIndex> {
  checkEntityRecallAbort(abortSignal);
  const storages = resolvedStorages ?? await resolveEntityIndexStorages(
    storage,
    config,
    recallNamespaces,
    namespaceStorage,
  );
  const shouldPersistIndex =
    storages.length === 1 && path.resolve(storages[0]!.dir) === path.resolve(storage.dir);
  const persistGeneration = entityMentionCacheGeneration(storage.dir);
  const entityStatusVersionBefore = shouldPersistIndex ? storage.getMemoryStatusVersion() : undefined;
  // Identity at build start, persisted with the index. A write that lands
  // mid-build leaves this stale at write time, so the file simply falls back
  // to a rebuild on next read — never a wrong serve.
  const mentionIdentityBefore = shouldPersistIndex ? entityMentionIdentity(storages) : undefined;
  const [previous, entityFileSets, memorySets, nativeChunks] = await Promise.all([
    shouldPersistIndex ? readEntityIndexState(storage, abortSignal) : Promise.resolve(null),
    Promise.all(storages.map((scopedStorage) => scopedStorage.readAllEntityFiles({ abortSignal }))),
    carrySnippets
      ? Promise.resolve([])
      : Promise.all(storages.map((scopedStorage) => scopedStorage.readAllMemories({ abortSignal }))),
    nativeChunksOverride ? Promise.resolve(nativeChunksOverride) : readNativeChunks(config, recallNamespaces, abortSignal),
  ]);
  // The bulk reads now stop at their own scan boundaries (issue #2307); this
  // checkpoint still guards the (larger) indexing pass over their results.
  checkEntityRecallAbort(abortSignal);
  // Pair each entity with the storage that owns it (#1534): canonical ids must
  // reflect that store's aliases and historical migration mappings, never another
  // namespace's.
  const entityRecords = entityFileSets.flatMap((set, index) =>
    set.map((entity) => ({ entity, storage: storages[index]! })),
  );
  const memories = memorySets.flat();

  // The two passes over the corpus below never await real I/O, so without an
  // explicit yield they hold the event loop and no recall section deadline can
  // fire during them (issue #2291).
  let scanned = 0;
  const entities = new Map<string, EntityMentionIndexEntry>();
  for (const { entity, storage: entityStorage } of entityRecords) {
    scanned += 1;
    await yieldEntityRecallScanEvery(scanned, abortSignal);
    const canonicalId =
      typeof entityStorage.normalizeEntityName === "function"
        ? entityStorage.normalizeEntityName(entity.name, entity.type)
        : normalizeEntityName(entity.name, entity.type, entityStorage.entityAliases);
    const rawStructuredSections = entity.structuredSections ?? [];
    const rawBeliefLedgerFactKeys = beliefLedgerFactKeys(rawStructuredSections);
    const sanitizedFacts = entity.facts
      .map((fact) => sanitizeEntityFact(fact))
      .filter(Boolean)
      .filter((fact) => !rawBeliefLedgerFactKeys.has(normalizeEntityText(fact)))
      .map((fact) => compactLine(fact, 180));
    const { facts: timelineFacts, origins: timelineFactOrigins } = sanitizeOriginatedFacts(
      entity.timeline,
      sanitizeEntityFact,
      compactLine,
      true,
    );
    const structuredSections = buildOriginStructuredSections(
      rawStructuredSections,
      recallFactsForStructuredSection,
      sanitizeEntityFact,
      compactLine,
    );
    entities.set(canonicalId, {
      canonicalId,
      name: entity.name,
      type: entity.type,
      aliases: uniqueStrings(entity.aliases),
      summary: entity.synthesis?.trim() || entity.summary?.trim() || undefined,
      facts: sanitizedFacts,
      timelineFacts,
      ...(timelineFactOrigins.some((origin) => origin !== undefined) ? { timelineFactOrigins } : {}),
      structuredSections,
      timeline: entity.timeline.map((entry) => ({ ...entry })),
      relationships: entity.relationships.map((relationship) => ({ ...relationship })),
      activity: entity.activity.map((activity) => ({ ...activity })),
      factCount: sanitizedFacts.length,
      memorySnippets: [],
      nativeChunks: [],
    });
  }

  scanned = 0;
  const pendingSnippetReconcile = carrySnippets
    ? applyCarriedMemorySnippets(entities.values(), carrySnippets)
    : false;
  if (!carrySnippets) {
    for (const memory of memories) {
      scanned += 1;
      await yieldEntityRecallScanEvery(scanned, abortSignal);
      const entry = typeof memory.frontmatter.entityRef === "string" ? entities.get(memory.frontmatter.entityRef) : undefined;
      if (!entry) continue;
      const snippet = await readMemorySnippet(memory);
      if (entry.memorySnippets.includes(snippet)) continue;
      entry.memorySnippets.push(snippet);
      entry.memorySnippetOrigins = [...(entry.memorySnippetOrigins ?? []), memory.frontmatter.origin];
    }
  }
  // Each remaining phase is another synchronous pass over the whole index
  // (alias map, native-chunk merge, sort, two full serializations). Yield between
  // them so a section deadline can fire between passes instead of only after all
  // of them (issue #2291).
  await yieldEntityRecallScan(abortSignal);
  const aliasIndex = buildAliasIndex([...entities.values()]);
  for (const chunk of nativeChunks) {
    const existingPseudo = entities.get(nativePseudoCanonicalId(chunk));
    if (existingPseudo) {
      mergeNativeChunk(existingPseudo, chunk);
      continue;
    }
    const candidateAliases = uniqueStrings([chunk.title, ...(chunk.aliases ?? [])]).map(normalizeEntityText).filter(Boolean);
    let matched = false;
    for (const alias of candidateAliases) {
      for (const entry of aliasIndex.get(alias) ?? []) {
        mergeNativeChunk(entry, chunk);
        matched = true;
      }
    }
    if (matched) continue;
    const pseudoEntry = createPseudoNativeEntry(chunk);
    entities.set(pseudoEntry.canonicalId, pseudoEntry);
  }

  await yieldEntityRecallScan(abortSignal);
  const sortedEntities = [...entities.values()].sort((left, right) => left.name.localeCompare(right.name));
  await yieldEntityRecallScan(abortSignal);
  const nextDigest = entitiesDigest(sortedEntities);
  const entityStatusVersionAfter = shouldPersistIndex ? storage.getMemoryStatusVersion() : undefined;
  const canPersistIndex = shouldPersistIndex && entityStatusVersionBefore === entityStatusVersionAfter && persistGeneration === entityMentionCacheGeneration(storage.dir);
  const index: EntityMentionIndex = {
    version: ENTITY_INDEX_VERSION,
    updatedAt:
      previous && previous.digest === nextDigest
        ? previous.index.updatedAt
        : new Date().toISOString(),
    entityStatusVersion: canPersistIndex ? entityStatusVersionAfter : undefined,
    entities: sortedEntities,
  };
  if (canPersistIndex) {
    checkEntityRecallAbort(abortSignal);
    await writeEntityIndexState(
      storage,
      index,
      nextDigest,
      persistGeneration,
      mentionIdentityBefore,
      entityMentionScopeKey(recallNamespaces, storages, nativeEntityIndexRevision(nativeChunks)),
    );
  }
  if (pendingSnippetReconcile) index.pendingSnippetReconcile = true;
  return index;
}

function resolveExplicitCandidates(
  index: EntityMentionIndex,
  query: string,
): EntityCandidate[] {
  const candidates: EntityCandidate[] = [];
  const aliasQuery = prepareAliasQuery(query);
  for (const entry of index.entities) {
    const aliases = uniqueStrings([entry.name, ...entry.aliases]);
    let bestAlias = "";
    let bestScore = 0;
    for (const alias of aliases) {
      const score = scoreAliasMatch(aliasQuery, alias);
      if (score > bestScore) {
        bestAlias = alias;
        bestScore = score;
      }
    }
    if (bestScore <= 0) continue;
    candidates.push({ entry, alias: bestAlias, score: bestScore, source: "query" });
  }
  return candidates.sort((left, right) => right.score - left.score);
}

const EXPLICIT_ENTITY_MENTION_SCORE = 9;

const IMPLICIT_ENTITY_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "for",
  "from",
  "has",
  "how",
  "i",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "the",
  "to",
  "was",
  "what",
  "when",
  "where",
  "who",
  "why",
  "with",
  "you",
  "your",
]);

function isDistinctiveImplicitAlias(normalizedAlias: string): boolean {
  const tokens = normalizedAlias.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => IMPLICIT_ENTITY_STOP_WORDS.has(token))) return false;
  if (tokens.length !== 1) return true;
  const token = tokens[0]!;
  return Array.from(token).length > 1 && !IMPLICIT_ENTITY_STOP_WORDS.has(token);
}

function isShortLatinAlias(alias: string): boolean {
  return /^[A-Za-z]{2,3}$/.test(alias.trim());
}

function hasStrongShortLatinAliasMention(query: string, alias: string): boolean {
  const normalizedAlias = alias.trim();
  const titleCaseAlias = `${normalizedAlias[0]!.toUpperCase()}${normalizedAlias.slice(1).toLowerCase()}`;
  const forms = new Set([normalizedAlias, normalizedAlias.toUpperCase(), titleCaseAlias]);
  return [...forms].some((form) => {
    if (form === form.toLowerCase()) return false;
    const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^A-Za-z0-9])${escaped}(?:$|[^A-Za-z0-9])`).test(query);
  });
}

function resolveLanguageIndependentExplicitCandidates(
  index: EntityMentionIndex,
  query: string,
): EntityCandidate[] {
  const canonicalIdsByAlias = new Map<string, Set<string>>();
  for (const entry of index.entities) {
    for (const alias of uniqueStrings([entry.name, ...entry.aliases])) {
      const normalizedAlias = normalizeEntityText(alias);
      if (!normalizedAlias) continue;
      const canonicalIds = canonicalIdsByAlias.get(normalizedAlias) ?? new Set<string>();
      canonicalIds.add(entry.canonicalId);
      canonicalIdsByAlias.set(normalizedAlias, canonicalIds);
    }
  }

  const candidates: EntityCandidate[] = [];
  const aliasQuery = prepareAliasQuery(query);
  for (const entry of index.entities) {
    let bestAlias = "";
    let bestScore = 0;
    for (const alias of uniqueStrings([entry.name, ...entry.aliases])) {
      const normalizedAlias = normalizeEntityText(alias);
      const score = scoreAliasMatch(aliasQuery, alias);
      if (
        !normalizedAlias ||
        !isDistinctiveImplicitAlias(normalizedAlias) ||
        (isShortLatinAlias(alias) && !hasStrongShortLatinAliasMention(query, alias)) ||
        canonicalIdsByAlias.get(normalizedAlias)?.size !== 1 ||
        score < EXPLICIT_ENTITY_MENTION_SCORE ||
        score <= bestScore
      ) {
        continue;
      }
      bestAlias = alias;
      bestScore = score;
    }
    if (bestAlias) {
      candidates.push({ entry, alias: bestAlias, score: bestScore, source: "query" });
    }
  }

  return candidates.sort(
    (left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name),
  );
}

function resolveRecentTurnCandidates(
  index: EntityMentionIndex,
  transcriptEntries: TranscriptEntry[],
  recentTurns: number,
): EntityCandidate[] {
  if (recentTurns <= 0 || transcriptEntries.length === 0) return [];
  const recentEntries = transcriptEntries.slice(-recentTurns);
  const candidates = new Map<string, EntityCandidate>();
  for (let indexOffset = recentEntries.length - 1; indexOffset >= 0; indexOffset -= 1) {
    const turn = recentEntries[indexOffset];
    const recencyBoost = recentEntries.length - indexOffset;
    const roleWeight = turn.role === "user" ? 2 : turn.role === "assistant" ? -1 : 0;
    const turnQuery = prepareAliasQuery(turn.content);
    for (const entry of index.entities) {
      const aliases = uniqueStrings([entry.name, ...entry.aliases]);
      for (const alias of aliases) {
        const score = scoreAliasMatch(turnQuery, alias);
        if (score <= 0) continue;
        const current = candidates.get(entry.canonicalId);
        const weightedScore = score + Math.max(0, 6 - recencyBoost) + roleWeight;
        if (!current || weightedScore > current.score) {
          candidates.set(entry.canonicalId, {
            entry,
            alias,
            score: weightedScore,
            source: "recent_turn",
          });
        }
      }
    }
  }
  return [...candidates.values()].sort((left, right) => right.score - left.score);
}

async function readMemorySnippet(memory: MemoryFile): Promise<string> {
  // compactLine normalizes (bounded pre-slice, COS-825); a pre-normalized
  // full-content pass here is redundant work on every entity-linked memory.
  return compactLine(memory.content, 180);
}

async function buildHintSnippets(
  entry: EntityMentionIndexEntry,
  queryTokens: string[],
  mode: EntityQueryMode,
  maxSupportingFacts: number,
  requestedSectionKeys: Set<string>,
): Promise<EntityHintSnippet[]> {
  const snippets: EntityHintSnippet[] = [];
  const aliasTokens = new Set(tokenize(uniqueStrings([entry.name, ...entry.aliases]).join(" ")));
  if (entry.summary) {
    snippets.push({ text: compactLine(entry.summary, 180), score: 10, kind: "summary" });
  }
  if (requestedSectionKeys.size > 0) {
    for (const section of entry.structuredSections) {
      if (!requestedSectionKeys.has(normalizeEntityText(section.key).replace(/\s+/g, "_"))) continue;
      for (const [index, fact] of section.facts.entries()) {
        snippets.push({
          text: fact,
          score: mode === "direct" ? 8 : 9,
          kind: "section",
          origin: section.factOrigins?.[index],
        });
      }
    }
  } else {
    for (const [index, fact] of entry.timelineFacts.entries()) {
      snippets.push({
        text: fact,
        score: mode === "direct" ? 6 : 7,
        kind: "fact",
        origin: entry.timelineFactOrigins?.[index],
      });
    }
    for (const section of entry.structuredSections) {
      for (const [index, fact] of section.facts.entries()) {
        const normalizedFact = normalizeEntityText(fact);
        const hasNonAliasQueryOverlap = queryTokens.some((token) =>
          !aliasTokens.has(token) && normalizedFact.includes(token)
        );
        if (entry.timelineFacts.length > 0 && !hasNonAliasQueryOverlap) {
          continue;
        }
        snippets.push({
          text: fact,
          score: mode === "direct" ? 6 : 7,
          kind: "fact",
          origin: section.factOrigins?.[index],
        });
      }
    }
    if (entry.timelineFacts.length === 0 && entry.structuredSections.length === 0) {
      for (const fact of entry.facts) {
        if (!fact.trim()) continue;
        snippets.push({ text: fact, score: mode === "direct" ? 6 : 7, kind: "fact" });
      }
    }
  }

  if (requestedSectionKeys.size === 0) {
    for (const relationship of entry.relationships) {
      snippets.push({
        text: compactLine(relationLine(entry, relationship), 180),
        score: mode === "direct" && entry.type.toLowerCase() === "person" ? 6 : 4,
        kind: "relationship",
      });
    }

    for (const activity of entry.activity) {
      snippets.push({
        text: compactLine(`${activity.date}: ${activity.note}`, 180),
        score: 4,
        kind: "activity",
      });
    }

    for (const [index, memorySnippet] of entry.memorySnippets.slice(0, Math.min(maxSupportingFacts, 4)).entries()) {
      snippets.push({ text: memorySnippet, score: 5, kind: "memory", origin: entry.memorySnippetOrigins?.[index] });
    }

    for (const chunk of entry.nativeChunks) {
      snippets.push({
        text: compactLine(chunk.snippet, 180),
        score: 3,
        kind: "native",
      });
    }
  }

  const deduped = new Map<string, EntityHintSnippet>();
  for (const snippet of snippets) {
    const scored = scoreHintSnippet(snippet, queryTokens);
    if (!scored) continue;
    const normalized = normalizeEntityText(scored.text);
    const existing = deduped.get(normalized);
    if (!existing) {
      deduped.set(normalized, scored);
    } else if (existing.origin !== scored.origin) {
      deduped.set(normalized, { ...(scored.score > existing.score ? scored : existing), origin: undefined });
    } else if (scored.score > existing.score) {
      deduped.set(normalized, scored);
    }
  }

  return [...deduped.values()]
    .filter((snippet) => snippet.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, maxSupportingFacts);
}

function summarizeUncertainty(snippets: EntityHintSnippet[]): string | null {
  const direct = snippets.filter((snippet) =>
    snippet.kind === "summary"
    || snippet.kind === "fact"
    || snippet.kind === "section"
    || snippet.kind === "memory"
  );
  if (direct.length < 2) return null;
  for (let index = 0; index < direct.length; index += 1) {
    for (let compare = index + 1; compare < direct.length; compare += 1) {
      if (jaccardSimilarity(direct[index].text, direct[compare].text) < 0.2) {
        return "Evidence is mixed across stored facts; treat the hints below as partial and verify before answering definitively.";
      }
    }
  }
  return null;
}

function formatEntityHintSection(
  candidates: Array<{
    candidate: EntityCandidate;
    snippets: EntityHintSnippet[];
    uncertainty: string | null;
  }>,
  queryTokens: string[],
  mode: EntityQueryMode,
  maxRelatedEntities: number,
  maxChars: number,
  originAuthorityEnabled: boolean, untrustedOrigins: readonly string[],
): string | null {
  if (candidates.length === 0) return null;
  const lines: string[] = ["## entity_answer_hints", ""];
  // #1955 review: non-native snippet kinds may embed extraction-written content
  // without per-field origin — fence as unknown (least privilege; plumbing #2397).
  const renderSnippet = (snippet: EntityHintSnippet): string => snippet.kind !== "native"
    ? renderAuthorityBoundContent(snippet.text, snippet.origin, { enabled: originAuthorityEnabled, untrustedOrigins }) : snippet.text;
  // (see comment above)
  // #1955 review: inline fields (names/types/aliases/targets) cannot carry the
  // multi-line block fence without collapsing the hint list structure —
  // per-field origin plumbing is tracked in #2397.
  for (const { candidate, snippets, uncertainty } of candidates) {
    const hasSummary = Boolean(candidate.entry.summary?.trim());
    const preferredTopSnippets = hasSummary
      ? snippets.filter((snippet) => snippet.kind !== "fact")
      : snippets;
    let topSnippets = (
      preferredTopSnippets.length > 0 ? preferredTopSnippets : snippets
    ).slice(0, 3);
    const buildTimelineSnippets = (seedExcludedTexts: Set<string>): EntityHintSnippet[] => {
      const explicitTimelinePool = dedupeHintSnippetsByText(
        (candidate.entry.timeline ?? [])
          .slice()
          .sort(sortTimelineEntriesDesc)
          .map((entry) => {
            const text = sanitizeEntityFact(entry.text);
            return text
              ? scoreHintSnippet({
                text: compactLine(text, 180),
                score: 7,
                kind: "activity" as const,
                origin: entry.origin,
              }, queryTokens)
              : null;
          })
          .filter((snippet): snippet is EntityHintSnippet => snippet !== null)
          .filter((snippet) => !seedExcludedTexts.has(normalizeEntityText(snippet.text))),
      ).slice(0, 2);
      const activityTimelinePool = dedupeHintSnippetsByText(
        snippets
          .filter((snippet) => (
            snippet.kind === "activity" || snippet.kind === "memory"
          ) && !seedExcludedTexts.has(normalizeEntityText(snippet.text))),
      ).slice(0, 2);
      return explicitTimelinePool.length > 0
        ? explicitTimelinePool
        : activityTimelinePool.length > 0
          ? activityTimelinePool
          : dedupeHintSnippetsByText(
            snippets
              .filter((snippet) => (
                snippet.kind === "fact" || snippet.kind === "summary"
              ) && !seedExcludedTexts.has(normalizeEntityText(snippet.text))),
          ).slice(0, 2);
    };
    const baseTopSnippetTexts = new Set(topSnippets.map((snippet) => normalizeEntityText(snippet.text)));
    const timelinePool = mode !== "direct" ? buildTimelineSnippets(baseTopSnippetTexts) : [];
    if (mode !== "direct" && hasSummary && topSnippets.length < 2) {
      if (timelinePool.length > 0) {
        topSnippets = [...topSnippets, timelinePool[0]!].slice(0, 3);
      }
    }
    const topSnippetTexts = new Set(topSnippets.map((snippet) => normalizeEntityText(snippet.text)));
    lines.push(`- target: ${candidate.entry.name} (${candidate.entry.type})`);
    lines.push(`- resolution: ${candidate.source === "recent_turn" ? "carried forward from recent turns via alias" : "matched alias"} "${candidate.alias}"${candidate.source === "recent_turn" ? "" : " in the query"}`);
    if (uncertainty) lines.push(`- uncertainty: ${uncertainty}`);
    if (topSnippets.length > 0) {
      lines.push("- likely answer:");
      for (const snippet of topSnippets) {
        lines.push(`  - ${renderSnippet(snippet)}`);
      }
    }
    if (mode !== "direct") {
      const fallbackTimeline = timelinePool.filter(
        (snippet) => !topSnippetTexts.has(normalizeEntityText(snippet.text)),
      );
      if (fallbackTimeline.length > 0) {
        lines.push("- recent timeline:");
        for (const snippet of fallbackTimeline) {
          lines.push(`  - ${renderSnippet(snippet)}`);
        }
      }
    }
    const related = candidate.entry.relationships.slice(0, maxRelatedEntities).map((relationship) => relationship.target);
    if (related.length > 0) {
      lines.push(`- related entities: ${related.join(", ")}`);
    }
    lines.push(`- support counts: facts=${candidate.entry.factCount}, memories=${candidate.entry.memorySnippets.length}, native=${candidate.entry.nativeChunks.length}`);
    lines.push("");
  }

  let result = lines.join("\n");
  if (result.length > maxChars) {
    result = `${truncateGraphemeSafe(result, Math.max(0, maxChars - 15)).trimEnd()}\n\n...(trimmed)\n`;
  }
  return result.trim().length > 0 ? result.trimEnd() : null;
}

export async function buildEntityRecallSection(options: BuildEntityRecallSectionOptions): Promise<string | null> {
  // Checkpoints sit at the real I/O boundaries below (persisted-index read,
  // native-chunk read, storage resolution, index build).  The per-candidate
  // formatting that follows never awaits real I/O, so a deadline that fires
  // during a scan is observed here (issue #2291).
  checkEntityRecallAbort(options.abortSignal);
  const prefixedMode = detectEntityQueryMode(options.query);
  // #2193: in zero-pronoun scripts a short question with no entity name
  // never trips a pronoun word list, so the structural signal routes it
  // into the same coreference path as an English "what about him?".
  // Latin-script queries stay on the cue tables / English rules so the
  // generic technical-question guard keeps working. Resolution gates.
  const structuralFollowUp = prefixedMode === null
    && isStructuralEntityFollowUpQuery(
      options.query,
      options.recentTurns > 0 && options.transcriptEntries.length > 0,
    );
  const earlyMode = prefixedMode ?? (structuralFollowUp ? "follow_up" : null);
  const namespaceScoped =
    resolveNamespaceCapabilities(options.config).namespaces &&
    options.namespaceStorage !== undefined &&
    (options.recallNamespaces?.length ?? 0) > 0;
  const resolvedStorages = namespaceScoped
    ? await resolveEntityIndexStorages(
      options.storage,
      options.config,
      options.recallNamespaces,
      options.namespaceStorage,
    )
    : undefined;
  const indexStorages = resolvedStorages ?? [options.storage];
  // The scope key embeds the native-chunk revision. Every path that reached
  // the index read the chunks anyway (absence check, scoped read, or the
  // fallback below), so collecting them here adds no work; the read is a
  // no-op when native knowledge is disabled.
  const nativeChunks = await readNativeChunks(options.config, options.recallNamespaces, options.abortSignal);
  checkEntityRecallAbort(options.abortSignal);
  const scopeKey = entityMentionScopeKey(options.recallNamespaces, indexStorages, nativeEntityIndexRevision(nativeChunks));
  // A warm slot for this exact scope already holds an index at least as
  // fresh as the persisted file; run the fast no-candidate absence check on
  // it instead of rereading the index JSON on every recall (issue #3529).
  const warmIndex = earlyMode
    ? undefined
    : peekWarmEntityMentionIndex<EntityMentionIndex>(scopeKey, () => entityMentionIdentity(indexStorages));
  if (warmIndex) {
    noteWarmPersistedMentionIndex(options.storage.dir, () => summarizeEntityIndex(warmIndex), warmIndex);
  }
  const persistedIndex = earlyMode || warmIndex
    ? null
    : await readCurrentPersistedEntityIndex(
      options.storage,
      options.config,
      options.recallNamespaces,
      options.namespaceStorage,
      scopeKey,
      options.abortSignal,
    );
  checkEntityRecallAbort(options.abortSignal);
  const absenceIndex = warmIndex ?? persistedIndex?.index;
  if (
    !earlyMode &&
    absenceIndex &&
    resolveLanguageIndependentExplicitCandidates(absenceIndex, options.query).length === 0
  ) {
    if (!hasFreshNativeExplicitMention(absenceIndex, nativeChunks, options.query)) {
      return entityRecallSectionAbsent(options.abortSignal);
    }
  }
  const index = await resolveEntityMentionIndex({
    scopeKey,
    currentIdentity: () => entityMentionIdentity(indexStorages),
    abortSignal: options.abortSignal,
    // A cold slot (fresh process) may serve the persisted index outright when
    // its recorded identity still matches live — the file was already parsed
    // above for the absence check, so no corpus rescan is needed.
    loadServablePersisted: () =>
      persistedIndex?.mentionIdentity
        ? { index: persistedIndex.index, identity: persistedIndex.mentionIdentity }
        : null,
    buildFull: (signal) => buildEntityMentionIndex(
      options.storage,
      options.config,
      options.recallNamespaces,
      options.namespaceStorage,
      nativeChunks,
      indexStorages,
      signal,
    ),
    rebuildEntities: (previous, signal) => buildEntityMentionIndex(
      options.storage,
      options.config,
      options.recallNamespaces,
      options.namespaceStorage,
      nativeChunks,
      indexStorages,
      signal,
      carriedMemorySnippets(previous),
    ),
  });
  // Candidate resolution is another synchronous pass over every entity and alias,
  // reached even on a cache hit that did no I/O at all — so yield here too, or a
  // cached corpus could still hold the loop past the section budget (issue #2291).
  await yieldEntityRecallScan(options.abortSignal);
  const explicitCandidates = resolveExplicitCandidates(index, options.query);
  await yieldEntityRecallScan(options.abortSignal);
  const queryCandidates = prefixedMode
    ? explicitCandidates
    : resolveLanguageIndependentExplicitCandidates(index, options.query);
  if (
    queryCandidates.length === 0
    && /^what does (?:this|that|it|the|a|an|my|our|your|their)\b/i.test(normalizeEntityText(options.query))
  ) {
    return entityRecallSectionAbsent(options.abortSignal);
  }

  // Explicit mentions keep #2161 behavior (direct mode) even when the
  // structural follow-up signal also fired; only name-less short questions
  // fall through to coreference.
  const mode = prefixedMode
    ?? (queryCandidates.length > 0
      ? "direct"
      : structuralFollowUp
        ? "follow_up"
        : null);
  if (!mode) return entityRecallSectionAbsent(options.abortSignal);

  const candidates = queryCandidates.length > 0
    ? queryCandidates
    : resolveRecentTurnCandidates(index, options.transcriptEntries, options.recentTurns);

  if (candidates.length === 0) return entityRecallSectionAbsent(options.abortSignal);

  const queryTokens = tokenize(options.query);
  const candidateLimit = queryCandidates.length === 0 && mode === "follow_up"
    ? 1
    : options.maxHints;
  const rankedCandidates = candidates.slice(0, candidateLimit);
  const enriched = await Promise.all(
    rankedCandidates.map(async (candidate) => {
      const requestedSectionKeys = new Set(
        resolveRequestedEntitySectionKeys(
          options.query,
          candidate.entry.type,
          candidate.entry.structuredSections,
          options.config.entitySchemas,
        ),
      );
      const snippets = await buildHintSnippets(
        candidate.entry,
        queryTokens,
        mode,
        options.maxSupportingFacts,
        requestedSectionKeys,
      );
      return {
        candidate,
        snippets,
        uncertainty: summarizeUncertainty(snippets),
      };
    }),
  );

  const section = formatEntityHintSection(
    enriched,
    queryTokens,
    mode,
    options.maxRelatedEntities,
    options.maxChars,
    options.originAuthorityEnabled === true,
    options.untrustedOrigins ?? [],
  );
  // `entityRecallSectionAbsent` so a cancelled build is not recorded as a
  // successful section that simply found no entities.
  if (!section) return entityRecallSectionAbsent(options.abortSignal);
  return section;
}

export async function readRecentEntityTranscriptEntries(
  transcriptEntriesPromise: Promise<TranscriptEntry[]>,
  recentTurns: number,
): Promise<TranscriptEntry[]> {
  if (recentTurns <= 0) return [];
  const transcriptEntries = await transcriptEntriesPromise.catch(() => []);
  if (transcriptEntries.length === 0) return [];
  return transcriptEntries.slice(-Math.max(1, recentTurns * 2));
}

export const entityIndexVersion = ENTITY_INDEX_VERSION;
export const entityRecentTranscriptLookbackHours = RECENT_TRANSCRIPT_LOOKBACK_HOURS;
