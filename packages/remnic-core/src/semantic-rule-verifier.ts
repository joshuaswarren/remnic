import { getCachedRuleMemories, setCachedRuleMemories, setCachedRuleMemoriesView } from "./memory-cache.js";
import { readProjectedMemoryIdsByCategoryStatus } from "./memory-projection-category-status.js";
import { readProjectedMemoryStates } from "./memory-projection-batch.js";
import { readRuleMemoriesFast } from "./rule-memories-fast.js";
import { StorageManager } from "./storage.js";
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
 * - Rule rows come from the projection's (category, status) index, unioned with
 *   the rules-directory scan (the projection can lag a rule written since its
 *   last rebuild; the scan reads only `<memoryDir>/rules/`).
 * - Only the source memories those rules reference are read, located through
 *   the projection's id index, with a path-only walk for ids the projection
 *   does not know yet.
 *
 * Returns null when the projection cannot be read, so the caller keeps the
 * full-scan fallback.
 */
async function buildRuleViewFromIndex(
  storage: StorageManager,
): Promise<{ all: MemoryFile[]; byId: Map<string, MemoryFile> } | null> {
  const projected = readProjectedMemoryIdsByCategoryStatus(storage.dir, "rule", RULE_VIEW_STATUSES);
  if (projected === null) return null;

  const rules = new Map<string, MemoryFile>();
  for (const row of projected) {
    const memory = await storage.readMemoryByPath(row.path);
    if (memory && isRuleViewMemory(memory)) rules.set(memory.frontmatter.id, memory);
  }
  for (const memory of await readRuleMemoriesFast(storage)) {
    if (isRuleViewMemory(memory)) rules.set(memory.frontmatter.id, memory);
  }

  const byId = new Map<string, MemoryFile>();
  for (const memory of rules.values()) byId.set(memory.frontmatter.id, memory);

  const sourceIds = [
    ...new Set(
      [...rules.values()]
        .map((memory) => memory.frontmatter.sourceMemoryId)
        .filter((id): id is string => id !== undefined && id.length > 0 && !byId.has(id)),
    ),
  ];
  if (sourceIds.length > 0) {
    const batch = readProjectedMemoryStates(storage.dir, sourceIds);
    const unresolved: string[] = [];
    for (const id of sourceIds) {
      const state = batch?.states.get(id);
      if (!state) {
        unresolved.push(id);
        continue;
      }
      const memory = await storage.readMemoryByPath(state.path);
      if (memory?.frontmatter.id === id) byId.set(id, memory);
      else unresolved.push(id);
    }
    if (unresolved.length > 0) {
      // Path-only walk (no file parse) for ids the projection does not know yet.
      const pathsById = await storage.findExistingMemoryPaths(unresolved);
      for (const [id, candidates] of pathsById) {
        for (const candidate of candidates) {
          const memory = await storage.readMemoryByPath(candidate);
          if (memory?.frontmatter.id === id) {
            byId.set(id, memory);
            break;
          }
        }
      }
    }
  }
  return { all: [...rules.values()], byId };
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
  // Key the derived rule cache on the CORPUS version, not memory-status (Codex
  // P1, #1902): rule memories are derived from the full corpus, and plain
  // creates/writeChunk bump only the corpus sentinel. Keying on memory-status
  // would let a peer process serve a stale rule set that omits newly created
  // rule memories.
  const instantOnly = options.instantOnly === true;
  let ruleMemories: readonly MemoryFile[];
  let memoryById: ReadonlyMap<string, MemoryFile>;
  if (instantOnly) {
    ruleMemories = await readRuleMemoriesFast(storage);
    memoryById = new Map();
  } else {
    const version = storage.getMemoryCorpusVersion();
    const cacheEnabled = storage.isHotCacheEnabled();
    const keyId = storage.hotCacheKeyId();
    let cachedRules = cacheEnabled ? getCachedRuleMemories(storage.dir, version, keyId, storage.hotCacheTtlMs()) : null;
    if (!cachedRules) {
      const indexed = await buildRuleViewFromIndex(storage);
      cachedRules = indexed
        ? setCachedRuleMemoriesView(storage.dir, indexed, version, cacheEnabled, keyId)
        : setCachedRuleMemories(storage.dir, await storage.readAllMemories(), version, cacheEnabled, keyId);
    }
    ruleMemories = cachedRules.all;
    memoryById = cachedRules.byId;
  }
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
