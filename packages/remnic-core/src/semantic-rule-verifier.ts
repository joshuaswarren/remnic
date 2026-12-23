import { beginScanSnapshot, isScanForgotten } from "./hot-cache-retention.js";
import { log } from "./logger.js";
import { currentRuleView, publishRuleView, setCachedRuleMemories } from "./memory-cache.js";
import { readCategoryMemories, readMemoriesByPath } from "./category-memory-view.js";
import { readProjectedMemoryStates } from "./memory-projection-batch.js";
import { readRuleMemoriesFast } from "./rule-memories-fast.js";
import { readUnprojectedRuleSources } from "./rule-source-lookup.js";
import { StorageManager } from "./storage.js";
import { duringRuleViewBuild } from "./storage/rule-view-changes.js";
import { humanAuthoredText } from "./source-tier.js";
import type { MemoryFile } from "./types.js";
import { countRecallTokenOverlap, normalizeRecallTokens } from "./recall-tokenization.js";
import { INSTANT_RULE_SOURCE } from "./correction/instant-rule-promoter.js";

export type SemanticRuleVerificationStatus =
  | "verified"
  | "source-memory-missing"
  | "source-memory-archived"
  | "source-memory-forgotten"
  | "source-memory-not-episode";

export interface VerifiedSemanticRuleResult {
  rule: MemoryFile;
  score: number;
  sourceMemoryId: string;
  verificationStatus: SemanticRuleVerificationStatus;
  effectiveConfidence: number;
  matchedFields: string[];
}

type RuleView = { all: MemoryFile[]; byId: Map<string, MemoryFile> };

const DEFAULT_MIN_EFFECTIVE_CONFIDENCE = 0.45;

/**
 * Statuses a rule view keeps (the rule view excludes archived + forgotten, and
 * the scoring loop skips `superseded`). Used as the projection index filter.
 */
const RULE_VIEW_STATUSES = ["active", "pending_review", "rejected", "quarantined", "superseded"] as const;

function isRuleViewMemory(memory: MemoryFile): boolean {
  return (
    memory.frontmatter.category === "rule" &&
    memory.frontmatter.status !== "archived" &&
    memory.frontmatter.status !== "forgotten"
  );
}

/**
 * Build the derived rule view for a cold cache WITHOUT `readAllMemories()`
 * (issue #15477). On a busy store the corpus is 140k+ files and every corpus
 * bump dropped the rule cache, so the next recall scanned the whole corpus to
 * rebuild a view of a few hundred rule memories.
 *
 * - Rules come from the rules directory plus the projection's (category, status)
 *   index (see {@link readCategoryMemories}).
 * - Only the source memories those rules reference are read, located through
 *   the projection's id index. {@link readUnprojectedRuleSources} finds the
 *   ones the projection does not list.
 *
 * Returns null when the projection cannot be read, so the caller keeps the
 * full-scan fallback.
 */
async function buildRuleViewFromIndex(storage: StorageManager): Promise<RuleView | null> {
  const candidates = await readCategoryMemories(storage, "rule", RULE_VIEW_STATUSES);
  if (candidates === null) return null;

  const rules = [...candidates.values()].filter(isRuleViewMemory);
  const byId = new Map(rules.map((memory) => [memory.frontmatter.id, memory]));

  const sourceIds = [
    ...new Set(
      rules
        .map((memory) => memory.frontmatter.sourceMemoryId)
        .filter((id): id is string => id !== undefined && id.length > 0 && !byId.has(id)),
    ),
  ];
  if (sourceIds.length > 0) {
    const states = readProjectedMemoryStates(storage.dir, sourceIds)?.states;
    const located = sourceIds.flatMap((id) => {
      const state = states?.get(id);
      return state ? [{ id, path: state.path }] : [];
    });
    const sources = await readMemoriesByPath(storage, located.map((source) => source.path));
    for (const [index, { id }] of located.entries()) {
      const memory = sources[index];
      if (memory?.frontmatter.id === id) byId.set(id, memory);
    }
    const unresolved = sourceIds.filter((id) => !byId.has(id));
    for (const [id, memory] of await readUnprojectedRuleSources(storage, unresolved)) byId.set(id, memory);
  }
  return { all: rules, byId };
}

/** How long past its time limit a view is still served while it is refreshed in the background. */
const RULE_VIEW_GRACE_MS = 10 * 60_000;

/** Rule views being built, by store and secure-store key, with the corpus version each build started at. */
const ruleViewBuilds = new Map<string, { version: number; view: Promise<RuleView> }>();

async function readRuleView(storage: StorageManager): Promise<RuleView> {
  return (
    (await buildRuleViewFromIndex(storage)) ??
    setCachedRuleMemories(storage.dir, await storage.readAllMemories(), 0, false)
  );
}

function startRuleViewBuild(storage: StorageManager, keyId: string): Promise<RuleView> {
  const key = JSON.stringify([storage.dir, keyId]);
  const builtAt = { version: storage.getMemoryCorpusVersion(), loadedAt: Date.now(), keyId };
  const start = beginScanSnapshot(storage.dir);
  const view = duringRuleViewBuild(storage.dir, async () => {
    const data = await readRuleView(storage);
    // After a purge or a key change meanwhile, what was read before it must not be cached.
    if (storage.hotCacheKeyId() === keyId && !isScanForgotten(storage.dir, start)) {
      publishRuleView(storage.dir, data, builtAt, storage.getMemoryCorpusVersion());
    }
    return data;
  }).finally(() => ruleViewBuilds.delete(key));
  ruleViewBuilds.set(key, { version: builtAt.version, view });
  return view;
}

/**
 * The rule view for a recall. Recalls that need a rebuild share one build. A recall never uses a build
 * that started before the version it saw, unless the writes made since then were applied to the result.
 */
async function loadRuleView(storage: StorageManager): Promise<RuleView> {
  if (!storage.isHotCacheEnabled()) return readRuleView(storage);
  const keyId = storage.hotCacheKeyId();
  const key = JSON.stringify([storage.dir, keyId]);
  const seenVersion = storage.getMemoryCorpusVersion();
  while (true) {
    const cached = await currentRuleView(storage.dir, () => storage.getMemoryCorpusVersion(), keyId);
    const now = Date.now();
    const ttlMs = storage.hotCacheTtlMs();
    const running = ruleViewBuilds.get(key);
    if (cached && (ttlMs <= 0 || now - cached.loadedAt <= ttlMs + RULE_VIEW_GRACE_MS)) {
      // Counted from the end of the build, so that a slow one does not start the next at once.
      if (ttlMs > 0 && now - (cached.finishedAt ?? cached.loadedAt) > ttlMs && !running) {
        startRuleViewBuild(storage, keyId).catch((error) => log.debug(`rule view refresh failed: ${error}`));
      }
      return cached.data;
    }
    if (!running) return startRuleViewBuild(storage, keyId);
    try {
      const view = await running.view;
      if (running.version >= seenVersion) return view;
    } catch (error) {
      // An older build may have failed on something that is repaired by now: try again.
      if (running.version >= seenVersion) throw error;
    }
  }
}

function verificationConfidenceMultiplier(status: SemanticRuleVerificationStatus): number {
  switch (status) {
    case "verified":
      return 1;
    case "source-memory-not-episode":
      return 0.45;
    case "source-memory-archived":
      return 0.4;
    case "source-memory-forgotten":
      return 0.3;
    case "source-memory-missing":
      return 0.35;
    default:
      return 0.35;
  }
}

function resolveVerificationStatus(sourceMemory: MemoryFile | undefined): SemanticRuleVerificationStatus {
  if (!sourceMemory) return "source-memory-missing";
  if (sourceMemory.frontmatter.status === "archived") {
    return "source-memory-archived";
  }
  if (sourceMemory.frontmatter.status === "forgotten") return "source-memory-forgotten";
  if (sourceMemory.frontmatter.memoryKind !== "episode") return "source-memory-not-episode";
  return "verified";
}

function resolveEffectiveConfidence(rule: MemoryFile, sourceMemory: MemoryFile | undefined): {
  status: SemanticRuleVerificationStatus;
  effectiveConfidence: number;
} {
  const status = resolveVerificationStatus(sourceMemory);
  const ruleConfidence = Number.isFinite(rule.frontmatter.confidence) ? rule.frontmatter.confidence : 0.8;
  const sourceConfidence = Number.isFinite(sourceMemory?.frontmatter.confidence)
    ? sourceMemory!.frontmatter.confidence
    : ruleConfidence;
  const anchoredConfidence = Math.min(ruleConfidence, sourceConfidence);
  const effectiveConfidence = Math.max(
    0,
    Math.min(1, anchoredConfidence * verificationConfidenceMultiplier(status)),
  );
  return { status, effectiveConfidence };
}

function scoreVerifiedSemanticRuleCandidate(
  rule: MemoryFile,
  sourceMemory: MemoryFile | undefined,
  queryTokens: Set<string>,
  effectiveConfidence: number,
): { score: number; matchedFields: Set<string> } {
  const matchedFields = new Set<string>();
  let score = 0;

  const ruleContentMatches = countRecallTokenOverlap(queryTokens, rule.content);
  if (ruleContentMatches > 0) {
    score += ruleContentMatches * 5;
    matchedFields.add("ruleContent");
  }

  const tagMatches = countRecallTokenOverlap(queryTokens, rule.frontmatter.tags?.join(" "));
  if (tagMatches > 0) {
    score += tagMatches * 2;
    matchedFields.add("tags");
  }

  const sourceContentMatches = countRecallTokenOverlap(queryTokens, sourceMemory?.content);
  if (sourceContentMatches > 0) {
    score += sourceContentMatches * 2;
    matchedFields.add("sourceContent");
  }

  if (score > 0) {
    score += effectiveConfidence;
  }

  return { score, matchedFields };
}

export function compareVerifiedSemanticRuleResults(
  left: VerifiedSemanticRuleResult,
  right: VerifiedSemanticRuleResult,
): number {
  return (
    right.score - left.score ||
    right.effectiveConfidence - left.effectiveConfidence ||
    right.rule.frontmatter.updated.localeCompare(left.rule.frontmatter.updated) ||
    left.rule.frontmatter.id.localeCompare(right.rule.frontmatter.id)
  );
}


/**
 * The rules one recall scores, from cache when it is current. `instantOnly`
 * reads just the rules directory and resolves no source memories.
 *
 * Key the derived rule cache on the CORPUS version, not memory-status (Codex
 * P1, #1902): rule memories are derived from the full corpus, and plain
 * creates/writeChunk bump only the corpus sentinel. Keying on memory-status
 * would let a peer process serve a stale rule set that omits newly created
 * rule memories.
 */
export async function readRecallRules(storage: StorageManager, instantOnly: boolean): Promise<RuleView> {
  if (instantOnly) return { all: await readRuleMemoriesFast(storage), byId: new Map() };
  return loadRuleView(storage);
}

export async function searchVerifiedSemanticRules(options: {
  memoryDir: string;
  query: string;
  maxResults: number;
  minEffectiveConfidence?: number;
  /** Hot-memories cache gate (issue #1902, Codex P2). Threaded from the caller
   *  so a named-namespace root (never registered in the per-dir default map)
   *  honors the owning daemon's config instead of the process-wide default. */
  hotMemoriesCacheEnabled?: boolean;
  /** When true, return only instant behavioral rules promoted from live corrections/outcomes. */
  instantOnly?: boolean;
  includeInstantRules?: boolean;
}): Promise<VerifiedSemanticRuleResult[]> {
  const queryTokens = new Set(normalizeRecallTokens(options.query, ["what", "which"]));
  if (queryTokens.size === 0 || options.maxResults <= 0) return [];

  const storage = new StorageManager(options.memoryDir, undefined, options.hotMemoriesCacheEnabled);
  const instantOnly = options.instantOnly === true;
  const { all: ruleMemories, byId: memoryById } = await readRecallRules(storage, instantOnly);
  const minEffectiveConfidence = options.minEffectiveConfidence ?? DEFAULT_MIN_EFFECTIVE_CONFIDENCE;

  const candidates: VerifiedSemanticRuleResult[] = [];
  const includeInstantRules = options.includeInstantRules !== false;
  for (const memory of ruleMemories) {
    if (memory.frontmatter.status === "superseded") continue;
    const isInstantRule = memory.frontmatter.source === INSTANT_RULE_SOURCE;
    if (isInstantRule && !includeInstantRules) continue;
    if (instantOnly && !isInstantRule) continue;
    if (!isInstantRule && memory.frontmatter.source !== "semantic-rule-promotion") continue;

    if (isInstantRule) {
      // Older builds stored relayed agent messages as rules. The file stays; recall skips it.
      if (!humanAuthoredText(memory.content).trim()) continue;
      const effectiveConfidence = Number.isFinite(memory.frontmatter.confidence)
        ? Math.max(0, Math.min(1, memory.frontmatter.confidence))
        : 0.9;
      if (effectiveConfidence < minEffectiveConfidence) continue;
      const { score: rawScore, matchedFields } = scoreVerifiedSemanticRuleCandidate(
        memory,
        undefined,
        queryTokens,
        effectiveConfidence,
      );
      const isStandingPinned = (memory.frontmatter.tags ?? []).includes("standing");
      const score = rawScore > 0 ? rawScore + 2 : isStandingPinned ? effectiveConfidence : 0;
      if (score <= 0) continue;
      if (rawScore === 0 && isStandingPinned) matchedFields.add("standing");
      candidates.push({
        rule: memory,
        score,
        sourceMemoryId: memory.frontmatter.sourceMemoryId ?? memory.frontmatter.id,
        verificationStatus: "verified",
        effectiveConfidence,
        matchedFields: [...matchedFields].sort(),
      });
      continue;
    }

    const sourceMemoryId = memory.frontmatter.sourceMemoryId;
    if (!sourceMemoryId) continue;

    const sourceMemory = memoryById.get(sourceMemoryId);
    const { status, effectiveConfidence } = resolveEffectiveConfidence(memory, sourceMemory);
    if (effectiveConfidence < minEffectiveConfidence) continue;

    const { score, matchedFields } = scoreVerifiedSemanticRuleCandidate(
      memory,
      sourceMemory,
      queryTokens,
      effectiveConfidence,
    );
    if (score <= 0) continue;

    candidates.push({
      rule: memory,
      score,
      sourceMemoryId,
      verificationStatus: status,
      effectiveConfidence,
      matchedFields: [...matchedFields].sort(),
    });
  }

  return candidates
    .sort(compareVerifiedSemanticRuleResults)
    .slice(0, options.maxResults);
}
