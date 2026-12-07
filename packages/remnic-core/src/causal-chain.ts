/**
 * causal-chain.ts — Cross-session causal chain persistence for CMC.
 *
 * Stitches causal trajectories across session boundaries by detecting
 * when a trajectory in one session follows up on a trajectory from
 * another session. Persists edges in a graph index for later retrieval.
 */

import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { topicOverlapScore } from "./boxes.js";
import { type CausalTrajectoryRecord, resolveCausalTrajectoryStoreDir } from "./causal-trajectory.js";
import {
  listJsonFiles,
  listJsonFilesStrict,
  readJsonFile,
  withJsonStoreMutationLock,
  writeJsonFileAtomic,
} from "./json-store.js";
import { log } from "./logger.js";
import { normalizeRecallTokens } from "./recall-tokenization.js";
import { assertIsoRecordedAt, assertString, isRecord, recordStoreDay } from "./store-contract.js";
import { isErrnoCode } from "./utils/errno.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CausalEdge {
  schemaVersion: 1;
  edgeId: string;
  fromTrajectoryId: string;
  toTrajectoryId: string;
  edgeType: "follow_up_to_goal" | "retry" | "continuation" | "correction";
  confidence: number;
  stitchMethod: "lexical" | "entity" | "temporal" | "explicit";
  createdAt: string;
  metadata?: Record<string, string>;
}

export interface CausalChainIndex {
  outgoing: Record<string, string[]>;
  incoming: Record<string, string[]>;
  edges: Record<string, CausalEdge>;
  updatedAt: string;
}

export interface StitchConfig {
  lookbackDays: number;
  minScore: number;
  maxEdgesPerTrajectory: number;
}

export interface StitchCandidate {
  trajectory: CausalTrajectoryRecord;
  score: number;
  edgeType: CausalEdge["edgeType"];
  stitchMethod: CausalEdge["stitchMethod"];
}

// ─── Scoring Weights ─────────────────────────────────────────────────────────

const STITCH_WEIGHTS = {
  followUpToGoal: 4.0,
  outcomeToGoal: 2.0,
  entityOverlap: 3.0,
  tagOverlap: 1.5,
  temporalProximity: 1.0,
} as const;

function hasUnsegmentableRecallChar(token: string): boolean {
  if (token.includes("ー") || token.includes("ｰ")) return true;
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token);
}

function extractUnsegmentableStitchPhrases(value: string): string[] {
  const phrases = new Set<string>();
  let segment = "";

  const flushSegment = () => {
    if ([...segment].length >= 4) {
      phrases.add(segment);
    }
    segment = "";
  };

  for (const ch of value.toLowerCase().normalize("NFC")) {
    if (hasUnsegmentableRecallChar(ch)) {
      segment += ch;
      continue;
    }
    if (/\p{M}/u.test(ch) && segment.length > 0) {
      segment += ch;
      continue;
    }
    if (/\s/u.test(ch) && segment.length > 0) {
      continue;
    }
    flushSegment();
  }
  flushSegment();

  return [...phrases];
}

function normalizeStitchLexicalTokens(value: string, extraStopWords: string[] = []): string[] {
  const tokens = new Set(
    normalizeRecallTokens(value, extraStopWords).filter((token) => !hasUnsegmentableRecallChar(token))
  );
  for (const phrase of extractUnsegmentableStitchPhrases(value)) {
    tokens.add(phrase);
  }
  return [...tokens];
}

function countTokenSetOverlap(queryTokens: Set<string>, valueTokens: Set<string>): number {
  let matches = 0;
  for (const token of queryTokens) {
    if (valueTokens.has(token)) matches += 1;
  }
  return matches;
}

// ─── Validation ──────────────────────────────────────────────────────────────

export function validateCausalEdge(raw: unknown): CausalEdge {
  if (!isRecord(raw)) throw new Error("CausalEdge must be an object");
  if (raw.schemaVersion !== 1) throw new Error("CausalEdge.schemaVersion must be 1");

  const edgeType = assertString(raw.edgeType, "edgeType");
  const validEdgeTypes = ["follow_up_to_goal", "retry", "continuation", "correction"];
  if (!validEdgeTypes.includes(edgeType)) {
    throw new Error(`CausalEdge.edgeType must be one of ${validEdgeTypes.join(", ")}`);
  }

  const stitchMethod = assertString(raw.stitchMethod, "stitchMethod");
  const validMethods = ["lexical", "entity", "temporal", "explicit"];
  if (!validMethods.includes(stitchMethod)) {
    throw new Error(`CausalEdge.stitchMethod must be one of ${validMethods.join(", ")}`);
  }

  const confidence = typeof raw.confidence === "number" ? raw.confidence : 0;
  if (confidence < 0 || confidence > 1) throw new Error("CausalEdge.confidence must be in [0, 1]");

  return {
    schemaVersion: 1,
    edgeId: assertString(raw.edgeId, "edgeId"),
    fromTrajectoryId: assertString(raw.fromTrajectoryId, "fromTrajectoryId"),
    toTrajectoryId: assertString(raw.toTrajectoryId, "toTrajectoryId"),
    edgeType: edgeType as CausalEdge["edgeType"],
    confidence: confidence,
    stitchMethod: stitchMethod as CausalEdge["stitchMethod"],
    createdAt: assertIsoRecordedAt(assertString(raw.createdAt, "createdAt")),
    metadata: isRecord(raw.metadata)
      ? Object.fromEntries(
          Object.entries(raw.metadata).filter((entry): entry is [string, string] => typeof entry[1] === "string")
        )
      : undefined,
  };
}

// ─── Stable Edge ID ──────────────────────────────────────────────────────────

export function makeEdgeId(fromId: string, toId: string): string {
  const digest = createHash("sha256").update(`${fromId}\0${toId}`).digest("hex").slice(0, 12);
  return `edge-${digest}`;
}

// ─── Storage Paths ───────────────────────────────────────────────────────────

export function resolveChainsDir(memoryDir: string, causalTrajectoryStoreDir?: string): string {
  const root = resolveCausalTrajectoryStoreDir(memoryDir, causalTrajectoryStoreDir);
  return path.join(root, "chains");
}

function chainIndexPath(chainsDir: string): string {
  return path.join(chainsDir, "chain-index.json");
}

function edgeFilePath(chainsDir: string, edge: CausalEdge): string {
  const day = recordStoreDay(edge.createdAt);
  return path.join(chainsDir, "edges", day, `${edge.edgeId}.json`);
}

// ─── Chain Index CRUD ────────────────────────────────────────────────────────

export async function readChainIndex(chainsDir: string): Promise<CausalChainIndex> {
  try {
    const raw = JSON.parse(await readFile(chainIndexPath(chainsDir), "utf8"));
    return {
      outgoing: isRecord(raw.outgoing) ? (raw.outgoing as Record<string, string[]>) : {},
      incoming: isRecord(raw.incoming) ? (raw.incoming as Record<string, string[]>) : {},
      edges: isRecord(raw.edges) ? (raw.edges as Record<string, CausalEdge>) : {},
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    // Missing or torn index: edge files are written before the index, so they hold every edge.
    return rebuildChainIndexFromEdges(chainsDir);
  }
}

export async function writeChainIndex(chainsDir: string, index: CausalChainIndex): Promise<void> {
  index.updatedAt = new Date().toISOString();
  await writeJsonFileAtomic(chainIndexPath(chainsDir), index);
}

async function rebuildChainIndexFromEdges(chainsDir: string): Promise<CausalChainIndex> {
  const index: CausalChainIndex = { outgoing: {}, incoming: {}, edges: {}, updatedAt: new Date().toISOString() };
  const edgesDir = path.join(chainsDir, "edges");
  let edgesStat: Stats;
  try {
    edgesStat = await lstat(edgesDir);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return index;
    throw error;
  }
  // Rebuild only from this store's own edge files: a symlinked root could import another store's.
  if (edgesStat.isSymbolicLink()) {
    throw new Error("refusing to rebuild the causal chain index from a symlinked edges directory");
  }
  // Strict: an unlistable edge directory must fail, not read as "no edges" and get overwritten.
  const files = await listJsonFilesStrict(edgesDir);
  const edges: CausalEdge[] = [];
  for (const file of files) {
    try {
      edges.push(validateCausalEdge(await readJsonFile(file)));
    } catch {
      // A torn edge file from an interrupted write is the one edge that is lost.
    }
  }
  edges.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.edgeId.localeCompare(b.edgeId));
  for (const edge of edges) addEdgeToIndex(index, edge);
  if (files.length > 0) {
    log.warn(`[cmc] chain index unreadable; rebuilt ${edges.length} of ${files.length} edge file(s)`);
  }
  return index;
}

async function persistEdge(chainsDir: string, edge: CausalEdge): Promise<string> {
  const filePath = edgeFilePath(chainsDir, edge);
  await writeJsonFileAtomic(filePath, edge);
  return filePath;
}

function addEdgeToIndex(index: CausalChainIndex, edge: CausalEdge): void {
  if (!index.outgoing[edge.fromTrajectoryId]) {
    index.outgoing[edge.fromTrajectoryId] = [];
  }
  if (!index.outgoing[edge.fromTrajectoryId].includes(edge.edgeId)) {
    index.outgoing[edge.fromTrajectoryId].push(edge.edgeId);
  }

  if (!index.incoming[edge.toTrajectoryId]) {
    index.incoming[edge.toTrajectoryId] = [];
  }
  if (!index.incoming[edge.toTrajectoryId].includes(edge.edgeId)) {
    index.incoming[edge.toTrajectoryId].push(edge.edgeId);
  }

  index.edges[edge.edgeId] = edge;
}

// ─── Stitching Algorithm ─────────────────────────────────────────────────────

/**
 * Score how strongly a candidate trajectory from another session
 * relates to the new trajectory being recorded.
 */
export function scoreStitchCandidate(
  newTrajectory: CausalTrajectoryRecord,
  candidate: CausalTrajectoryRecord
): StitchCandidate {
  let score = 0;
  let dominantMethod: CausalEdge["stitchMethod"] = "lexical";
  let maxComponent = 0;

  // 1. Follow-up → Goal match (token overlap)
  const newFollowUpTokens = new Set(normalizeStitchLexicalTokens(newTrajectory.followUpSummary ?? "", []));
  const candidateGoalTokens = normalizeStitchLexicalTokens(candidate.goal, []);
  const candidateGoalTokenSet = new Set(candidateGoalTokens);
  if (newFollowUpTokens.size > 0 && candidateGoalTokens.length > 0) {
    const overlap = countTokenSetOverlap(newFollowUpTokens, candidateGoalTokenSet);
    const normalized = overlap / Math.max(newFollowUpTokens.size, candidateGoalTokens.length);
    const component = normalized * STITCH_WEIGHTS.followUpToGoal;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "lexical";
    }
  }

  // 1b. Candidate follow-up → New goal match (reverse direction)
  const candidateFollowUpTokens = new Set(normalizeStitchLexicalTokens(candidate.followUpSummary ?? "", []));
  const newGoalTokens = normalizeStitchLexicalTokens(newTrajectory.goal, []);
  const newGoalTokenSet = new Set(newGoalTokens);
  if (candidateFollowUpTokens.size > 0 && newGoalTokens.length > 0) {
    const overlap = countTokenSetOverlap(candidateFollowUpTokens, newGoalTokenSet);
    const normalized = overlap / Math.max(candidateFollowUpTokens.size, newGoalTokens.length);
    const component = normalized * 3.0;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "lexical";
    }
  }

  // 2. Outcome → Goal match
  const newOutcomeTokens = new Set(normalizeStitchLexicalTokens(newTrajectory.outcomeSummary, []));
  if (newOutcomeTokens.size > 0) {
    const overlap = countTokenSetOverlap(newOutcomeTokens, candidateGoalTokenSet);
    const normalized = overlap / Math.max(newOutcomeTokens.size, candidateGoalTokens.length || 1);
    const component = normalized * STITCH_WEIGHTS.outcomeToGoal;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "lexical";
    }
  }

  // 3. Entity overlap (Jaccard)
  const newEntities = newTrajectory.entityRefs ?? [];
  const candidateEntities = candidate.entityRefs ?? [];
  if (newEntities.length > 0 && candidateEntities.length > 0) {
    const entityJaccard = topicOverlapScore(newEntities, candidateEntities);
    const component = entityJaccard * STITCH_WEIGHTS.entityOverlap;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "entity";
    }
  }

  // 4. Tag overlap (Jaccard)
  const newTags = newTrajectory.tags ?? [];
  const candidateTags = candidate.tags ?? [];
  if (newTags.length > 0 && candidateTags.length > 0) {
    const tagJaccard = topicOverlapScore(newTags, candidateTags);
    const component = tagJaccard * STITCH_WEIGHTS.tagOverlap;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "lexical";
    }
  }

  // 5. Temporal proximity: 1/(1 + gapHours/24)
  const newMs = Date.parse(newTrajectory.recordedAt);
  const candidateMs = Date.parse(candidate.recordedAt);
  if (Number.isFinite(newMs) && Number.isFinite(candidateMs)) {
    const gapHours = Math.abs(newMs - candidateMs) / 3_600_000;
    const proximity = 1 / (1 + gapHours / 24);
    const component = proximity * STITCH_WEIGHTS.temporalProximity;
    score += component;
    if (component > maxComponent) {
      maxComponent = component;
      dominantMethod = "temporal";
    }
  }

  // Determine edge type by heuristic
  let edgeType: CausalEdge["edgeType"] = "continuation";
  const goalTokens = new Set(newGoalTokens);
  const goalOverlap = countTokenSetOverlap(goalTokens, candidateGoalTokenSet);
  const goalSimilarity = goalTokens.size > 0 ? goalOverlap / goalTokens.size : 0;

  if (goalSimilarity > 0.7 && candidate.outcomeKind === "failure") {
    edgeType = "retry";
  } else if (goalSimilarity > 0.7 && newTrajectory.outcomeKind !== candidate.outcomeKind) {
    edgeType = "correction";
  } else if (newFollowUpTokens.size > 0 && candidateGoalTokens.length > 0) {
    const followUpGoalOverlap = countTokenSetOverlap(newFollowUpTokens, candidateGoalTokenSet);
    if (followUpGoalOverlap > 0) {
      edgeType = "follow_up_to_goal";
    }
  }

  return { trajectory: candidate, score, edgeType, stitchMethod: dominantMethod };
}

/**
 * Read trajectory records from the causal-trajectories store within
 * the lookback window, excluding the current session.
 */
async function readRecentTrajectories(
  memoryDir: string,
  causalTrajectoryStoreDir: string | undefined,
  currentSessionKey: string,
  lookbackDays: number
): Promise<CausalTrajectoryRecord[]> {
  const root = resolveCausalTrajectoryStoreDir(memoryDir, causalTrajectoryStoreDir);
  const trajectoriesDir = path.join(root, "trajectories");

  const files = await listJsonFiles(trajectoriesDir).catch(() => [] as string[]);
  if (files.length === 0) return [];

  const cutoff = Date.now() - lookbackDays * 86_400_000;
  const results: CausalTrajectoryRecord[] = [];

  for (const filePath of files) {
    try {
      const raw = await readJsonFile(filePath);
      if (!isRecord(raw)) continue;
      const sessionKey = typeof raw.sessionKey === "string" ? raw.sessionKey : "";
      if (sessionKey === currentSessionKey) continue;
      const recordedAt = typeof raw.recordedAt === "string" ? raw.recordedAt : "";
      const ms = Date.parse(recordedAt);
      if (!Number.isFinite(ms) || ms < cutoff) continue;
      results.push(raw as unknown as CausalTrajectoryRecord);
    } catch {
      // skip invalid files
    }
  }

  return results;
}

/**
 * After a new trajectory is recorded, attempt to stitch it to
 * existing trajectories from other sessions.
 */
export async function stitchCausalChain(options: {
  memoryDir: string;
  causalTrajectoryStoreDir?: string;
  newTrajectory: CausalTrajectoryRecord;
  config: StitchConfig;
}): Promise<CausalEdge[]> {
  const { memoryDir, causalTrajectoryStoreDir, newTrajectory, config: stitchConfig } = options;
  const chainsDir = resolveChainsDir(memoryDir, causalTrajectoryStoreDir);

  const candidates = await readRecentTrajectories(
    memoryDir,
    causalTrajectoryStoreDir,
    newTrajectory.sessionKey,
    stitchConfig.lookbackDays
  );

  if (candidates.length === 0) return [];

  const scored = candidates
    .map((c) => scoreStitchCandidate(newTrajectory, c))
    .filter((s) => s.score >= stitchConfig.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, stitchConfig.maxEdgesPerTrajectory);

  if (scored.length === 0) return [];

  return withJsonStoreMutationLock(chainIndexPath(chainsDir), async () => {
    const index = await readChainIndex(chainsDir);
    const newEdges: CausalEdge[] = [];

    for (const candidate of scored) {
      const edgeId = makeEdgeId(candidate.trajectory.trajectoryId, newTrajectory.trajectoryId);

      // Skip if edge already exists
      if (index.edges[edgeId]) continue;

      const edge: CausalEdge = {
        schemaVersion: 1,
        edgeId,
        fromTrajectoryId: candidate.trajectory.trajectoryId,
        toTrajectoryId: newTrajectory.trajectoryId,
        edgeType: candidate.edgeType,
        confidence: Math.min(1, candidate.score / 10),
        stitchMethod: candidate.stitchMethod,
        createdAt: new Date().toISOString(),
      };

      addEdgeToIndex(index, edge);
      await persistEdge(chainsDir, edge);
      newEdges.push(edge);
    }

    if (newEdges.length > 0) {
      await writeChainIndex(chainsDir, index);
      log.debug(`[cmc] stitched ${newEdges.length} causal edge(s) for trajectory ${newTrajectory.trajectoryId}`);
    }

    return newEdges;
  });
}
