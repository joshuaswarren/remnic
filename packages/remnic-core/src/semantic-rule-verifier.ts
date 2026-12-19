import { getCachedRuleMemories, setCachedRuleMemories } from "./memory-cache.js";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { StorageManager } from "./storage.js";
import { getCategoryDir } from "./utils/category-dir.js";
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


const INSTANT_RULES_CACHE_TTL_MS = 60_000;
const MAX_RULE_DIR_FILES = 1000;

interface CachedInstantRules {
  fetchedAtMs: number;
  rules: MemoryFile[];
}

const instantRulesDirCache = new Map<string, CachedInstantRules>();

/**
 * Fast bounded reader for `category: rule` files directly under
 * `<memoryDir>/rules/` via `storage.readMemoryByPath` (preserving secure-store
 * decryption and canonical frontmatter parsing) so instant rule promotion and
 * recall never stall on full-corpus `readAllMemories()` scans of 100k+ stores.
 */
export async function readRuleMemoriesFast(storage: StorageManager): Promise<MemoryFile[]> {
  const version = storage.getMemoryCorpusVersion();
  const cacheEnabled = storage.isHotCacheEnabled();
  const cacheKey = `${storage.dir}::${storage.hotCacheKeyId()}::v${version}`;
  if (cacheEnabled) {
    const cached = instantRulesDirCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAtMs < INSTANT_RULES_CACHE_TTL_MS) {
      return cached.rules;
    }
  }

  const rulesRoot = path.resolve(getCategoryDir(storage.dir, "rule"));
  const rootPrefix = rulesRoot.endsWith(path.sep) ? rulesRoot : `${rulesRoot}${path.sep}`;
  try {
    const st = await stat(rulesRoot);
    if (!st.isDirectory()) return [];
  } catch {
    if (cacheEnabled) instantRulesDirCache.set(cacheKey, { fetchedAtMs: Date.now(), rules: [] });
    return [];
  }

  const entries = await readdir(rulesRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  const topFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));

  const filePaths: string[] = [];
  for (const dirName of dirs) {
    if (filePaths.length >= MAX_RULE_DIR_FILES) break;
    const subDir = path.resolve(rulesRoot, dirName);
    if (!subDir.startsWith(rootPrefix)) continue;
    const subFiles = await readdir(subDir).catch(() => []);
    for (const f of subFiles.filter((name) => name.endsWith(".md")).sort((a, b) => b.localeCompare(a))) {
      const resolved = path.resolve(subDir, f);
      if (resolved.startsWith(rootPrefix)) {
        filePaths.push(resolved);
        if (filePaths.length >= MAX_RULE_DIR_FILES) break;
      }
    }
  }
  for (const f of topFiles) {
    if (filePaths.length >= MAX_RULE_DIR_FILES) break;
    const resolved = path.resolve(rulesRoot, f);
    if (resolved.startsWith(rootPrefix)) filePaths.push(resolved);
  }

  const loaded = await Promise.all(
    filePaths.map((fp) => storage.readMemoryByPath(fp).catch(() => null)),
  );
  const rules = loaded.filter(
    (m): m is MemoryFile =>
      m !== null &&
      m.frontmatter.category === "rule" &&
      m.frontmatter.status !== "archived" &&
      m.frontmatter.status !== "forgotten",
  );

  if (cacheEnabled) {
    instantRulesDirCache.set(cacheKey, { fetchedAtMs: Date.now(), rules });
  }
  return rules;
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
      const allMems = await storage.readAllMemories();
      cachedRules = setCachedRuleMemories(storage.dir, allMems, version, cacheEnabled, keyId);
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
