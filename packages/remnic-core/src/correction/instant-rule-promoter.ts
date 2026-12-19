/**
 * Instant Correction-to-Rule Learning (Breakthrough #1).
 *
 * Promotes explicit user corrections, failure task outcomes, and negative
 * feedback notes into active, high-priority behavioral rules immediately —
 * without waiting on a weekly cron or an extra LLM round-trip.
 *
 * Design invariants:
 *   - Pure deterministic extraction with morphology-aware patterns and
 *     anti-fixture guards (hypotheticals, quoted speech, third-party
 *     corrections, self-resolving retractions).
 *   - Dedup-and-reinforce: repeated corrections on the same canonical rule
 *     boost the existing rule confidence and refresh `updated` instead of
 *     creating duplicate rule files.
 *   - Immediate recall visibility: writes sealed `category: "rule"` memory
 *     with `source: "instant-correction-rule"`, `pinned: true`,
 *     `lifecycleState: "active"`, and invalidates the memory/rule cache.
 *   - Zero history deletion: superseded or corrected memories stay intact.
 */
import { getCachedRuleMemories, setCachedRuleMemories } from "../memory-cache.js";
import { composeMemoryEnvelope } from "../write-envelope.js";
import { log } from "../logger.js";
import { countRecallTokenOverlap, normalizeRecallTokens } from "../recall-tokenization.js";
import type { StorageManager } from "../storage.js";
import type { MemoryFile } from "../types.js";
import {
  detectPassiveCorrections,
  type DetectorTurn,
  type PassiveCorrectionPolarity,
} from "./passive-correction-detector.js";

export const INSTANT_RULE_SOURCE = "instant-correction-rule";
export const INSTANT_RULE_TAGS = ["behavioral-rule", "instant-rule", "standing"] as const;

export type InstantRuleOriginKind = "correction" | "outcome" | "feedback";

export interface BehavioralRuleCandidate {
  ruleContent: string;
  canonicalKey: string;
  confidence: number;
  originKind: InstantRuleOriginKind;
  tags: string[];
  sourceExcerpt: string;
}

export interface ExtractBehavioralRuleInput {
  text: string;
  kind?: InstantRuleOriginKind;
  polarity?: PassiveCorrectionPolarity;
  confidence?: number;
  tags?: readonly string[];
}

export interface PromoteInstantRuleInput {
  candidate: BehavioralRuleCandidate;
  sourceMemoryId?: string;
  sessionKey?: string;
  origin?: string;
  onPromoted?: (memoryId: string) => Promise<void> | void;
}

interface InstantRuleEnvelopeDraft {
  content: string;
  category: "rule";
  confidence: number;
  tags: string[];
  origin?: string;
}

interface InstantRuleWriteExtras {
  memoryKind: "note";
  sourceMemoryId?: string;
  lineage?: string[];
}

export interface PromoteInstantRuleResult {
  action: "promoted" | "reinforced" | "skipped";
  memoryId?: string;
  ruleContent: string;
  canonicalKey: string;
  confidence: number;
  reason?: string;
}

const MIN_RULE_CHARS = 12;
const MAX_RULE_CHARS = 480;
const DUPLICATE_TOKEN_JACCARD_FLOOR = 0.85;

// Anti-fixture guards mirroring passive-correction-detector.ts.
const HYPOTHETICAL_RE =
  /\b(?:if\s+(?:we|you|i|they)\s+(?:ever|were|could|might|should|decide)|what\s+if|suppose|hypothetically|in\s+(?:theory|principle)|let'?s\s+say|imagine\s+if)\b/i;
const THIRD_PARTY_RE =
  /\b(?:tell\s+\w+\s+(?:he|she|they|you)'?re?\s+wrong|he'?s\s+wrong\s+about|she'?s\s+wrong\s+about|they'?re\s+wrong\s+about)\b/i;
const SELF_RESOLVE_RE =
  /(?:actually|wait|no)[,\s]+(?:never\s*mind|forget\s*(?:that|it)|the\s+(?:original|first)\s+(?:was|is)\s+(?:right|correct)|scratch\s+that|disregard)/i;

interface DirectivePattern {
  regex: RegExp;
  confidence: number;
  tag: string;
}

const BEHAVIORAL_DIRECTIVE_PATTERNS: readonly DirectivePattern[] = [
  {
    regex: /\b(?:from\s+now\s+on|going\s+forward)\b[,:\s]+(.{8,})/i,
    confidence: 0.94,
    tag: "directive",
  },
  {
    regex: /\b(?:always|never)\s+(?!mind\b)(?!heard\b)(?!seen\b)([a-z0-9][^\n]{7,})/i,
    confidence: 0.93,
    tag: "directive",
  },
  {
    regex: /\b(?:don'?t|do\s+not|stop)\s+(?:ever\s+)?(?:use|using|run|running|push|pushing|commit|committing|suggest|suggesting|call|calling|mention|mentioning|store|storing|send|sending|merge|merging|delete|deleting|deploy|deploying|ask|asking|skip|skipping|edit|editing|write|writing)\b[^\n]{3,}/i,
    confidence: 0.92,
    tag: "prohibition",
  },
  {
    regex: /\b(?:remember\s+to|make\s+sure\s+(?:to|you)|be\s+sure\s+to)\s+([a-z0-9][^\n]{7,})/i,
    confidence: 0.9,
    tag: "directive",
  },
  {
    regex: /\b(?:prefer|use)\s+[^\n]{2,60}\s+(?:over|instead\s+of)\s+[^\n]{2,60}/i,
    confidence: 0.92,
    tag: "preference-rule",
  },
  {
    regex: /\binstead\s+of\s+[^\n]{2,60}[,\s]+(?:use|run|call|prefer|always)\s+[^\n]{2,80}/i,
    confidence: 0.92,
    tag: "preference-rule",
  },
];

function isInsideQuotes(text: string, matchIndex: number): boolean {
  let inQuote = false;
  for (let i = 0; i < matchIndex && i < text.length; i++) {
    const c = text[i];
    if (c === "\"" || c === "\u201c" || c === "\u201d") {
      inQuote = !inQuote;
    }
  }
  return inQuote;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripLeadingFiller(value: string): string {
  return value
    .replace(/^(?:hey|ok|okay|wait|nope|no|actually|fyi|note|please)[,:\s]+/i, "")
    .replace(/^(?:from\s+now\s+on|going\s+forward)[,:\s]+/i, "")
    .trim();
}

function formatRuleSentence(raw: string): string {
  const cleaned = normalizeWhitespace(raw)
    .replace(/^[-*•]\s*/, "")
    .replace(/ ([.,!?;:])/g, "$1")
    .trim();
  const bounded =
    cleaned.length > MAX_RULE_CHARS
      ? `${cleaned.slice(0, MAX_RULE_CHARS - 1).trimEnd()}…`
      : cleaned;
  if (!bounded) return "";
  const capitalized = bounded.charAt(0).toUpperCase() + bounded.slice(1);
  return /[.!?…]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

export function canonicalizeBehavioralRuleKey(ruleText: string): string {
  const stripped = stripLeadingFiller(normalizeWhitespace(ruleText))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.slice(0, 180);
}

function hasAntiFixtureGuard(text: string): boolean {
  if (HYPOTHETICAL_RE.test(text)) return true;
  if (THIRD_PARTY_RE.test(text)) return true;
  if (SELF_RESOLVE_RE.test(text)) return true;
  return false;
}

function computeTokenJaccard(a: string, b: string): number {
  const tokensA = new Set(normalizeRecallTokens(a));
  const tokensB = new Set(normalizeRecallTokens(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  const overlap = countRecallTokenOverlap(tokensA, b);
  const union = tokensA.size + tokensB.size - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * Extract a normalized behavioral rule candidate from an explicit correction,
 * failure outcome lesson, or negative feedback note.
 */
export function extractBehavioralRuleCandidate(
  input: ExtractBehavioralRuleInput,
): BehavioralRuleCandidate | null {
  const raw = normalizeWhitespace(input.text ?? "");
  if (raw.length < MIN_RULE_CHARS) return null;
  if (hasAntiFixtureGuard(raw)) return null;

  const kind: InstantRuleOriginKind = input.kind ?? "correction";
  const extraTags = new Set<string>(input.tags ?? []);

  // 1. Check explicit behavioral directive patterns first (highest precision).
  for (const pattern of BEHAVIORAL_DIRECTIVE_PATTERNS) {
    const match = raw.match(pattern.regex);
    if (!match || match.index === undefined) continue;
    if (isInsideQuotes(raw, match.index)) continue;
    const ruleText = formatRuleSentence(stripLeadingFiller(raw));
    if (ruleText.length < MIN_RULE_CHARS) continue;
    const canonicalKey = canonicalizeBehavioralRuleKey(ruleText);
    if (canonicalKey.length < 8) continue;
    extraTags.add(pattern.tag);
    extraTags.add(`origin:${kind}`);
    return {
      ruleContent: ruleText,
      canonicalKey,
      confidence: Math.max(0.85, Math.min(0.98, input.confidence ?? pattern.confidence)),
      originKind: kind,
      tags: [...INSTANT_RULE_TAGS, ...extraTags],
      sourceExcerpt: raw.slice(0, MAX_RULE_CHARS),
    };
  }

  // 2. For explicit failure outcomes, negative feedback notes, or already-detected
  //    corrections with actionable polarity, promote directly as a behavioral rule.
  const ACTIONABLE_RULE_CUE_RE =
    /\b(?:always|never|use|avoid|check|run|verify|keep|ensure|prefer|stop|don'?t|do\s+not|must|should|instead\s+of|before|after|remember|make\s+sure|require|skip|route|pin)\b/i;
  if (
    kind === "outcome" ||
    kind === "feedback" ||
    input.polarity === "stop_storing" ||
    input.polarity === "update"
  ) {
    const body = stripLeadingFiller(raw);
    if (body.length < MIN_RULE_CHARS) return null;
    if (/^\s*(?:what|why|how|when|where|who|is|are|can|could|should|do|does|did)\b/i.test(body) && body.endsWith("?")) {
      return null;
    }
    if ((kind === "outcome" || kind === "feedback") && !ACTIONABLE_RULE_CUE_RE.test(body)) {
      return null;
    }
    const ruleText = formatRuleSentence(body);
    const canonicalKey = canonicalizeBehavioralRuleKey(ruleText);
    if (canonicalKey.length < 8) return null;
    extraTags.add(`origin:${kind}`);
    const defaultConfidence = kind === "outcome" ? 0.91 : kind === "feedback" ? 0.9 : 0.88;
    return {
      ruleContent: ruleText,
      canonicalKey,
      confidence: Math.max(0.8, Math.min(0.98, input.confidence ?? defaultConfidence)),
      originKind: kind,
      tags: [...INSTANT_RULE_TAGS, ...extraTags],
      sourceExcerpt: raw.slice(0, MAX_RULE_CHARS),
    };
  }

  return null;
}

/**
 * Scan conversation turns (user turns only) for explicit corrections and
 * standing behavioral directives eligible for immediate rule promotion.
 */
export function detectInstantCorrectionRules(
  turns: readonly DetectorTurn[],
): BehavioralRuleCandidate[] {
  const results: BehavioralRuleCandidate[] = [];
  const seenKeys = new Set<string>();

  const passiveCorrections = detectPassiveCorrections(turns);
  for (const correction of passiveCorrections) {
    const text = correction.correctedAssertion || correction.sourceExcerpt;
    const candidate = extractBehavioralRuleCandidate({
      text,
      kind: "correction",
      polarity: correction.polarity,
      confidence: Math.max(0.88, correction.confidence),
      tags: [correction.polarity],
    });
    if (!candidate || seenKeys.has(candidate.canonicalKey)) continue;
    seenKeys.add(candidate.canonicalKey);
    results.push(candidate);
  }

  for (const turn of turns) {
    if (turn.role !== "user") continue;
    const content = normalizeWhitespace(turn.content ?? "");
    if (content.length < MIN_RULE_CHARS) continue;
    if (hasAntiFixtureGuard(content)) continue;

    const sentences = content.split(/(?<=[.!?\n])\s+/);
    for (const sentence of sentences) {
      for (const pattern of BEHAVIORAL_DIRECTIVE_PATTERNS) {
        const match = sentence.match(pattern.regex);
        if (!match || match.index === undefined) continue;
        if (isInsideQuotes(sentence, match.index)) continue;
        const candidate = extractBehavioralRuleCandidate({
          text: sentence,
          kind: "correction",
          confidence: pattern.confidence,
          tags: [pattern.tag],
        });
        if (!candidate || seenKeys.has(candidate.canonicalKey)) break;
        seenKeys.add(candidate.canonicalKey);
        results.push(candidate);
        break;
      }
    }
  }

  return results;
}

function findMatchingActiveRule(
  memories: readonly MemoryFile[],
  candidate: BehavioralRuleCandidate,
): MemoryFile | undefined {
  for (const memory of memories) {
    if (memory.frontmatter.category !== "rule") continue;
    if (memory.frontmatter.status && memory.frontmatter.status !== "active") continue;
    const existingKey = canonicalizeBehavioralRuleKey(memory.content);
    if (existingKey === candidate.canonicalKey) return memory;
    if (computeTokenJaccard(memory.content, candidate.ruleContent) >= DUPLICATE_TOKEN_JACCARD_FLOOR) {
      return memory;
    }
  }
  return undefined;
}

/**
 * Promote a behavioral rule candidate immediately into active storage,
 * deduplicating and reinforcing any existing equivalent active rule.
 */
export async function promoteInstantBehavioralRule(
  storage: StorageManager,
  input: PromoteInstantRuleInput,
): Promise<PromoteInstantRuleResult> {
  const { candidate } = input;
  if (!candidate.ruleContent || !candidate.canonicalKey) {
    return {
      action: "skipped",
      ruleContent: candidate.ruleContent,
      canonicalKey: candidate.canonicalKey,
      confidence: candidate.confidence,
      reason: "empty-candidate",
    };
  }

  const version = storage.getMemoryCorpusVersion();
  const cacheEnabled = storage.isHotCacheEnabled();
  const keyId = storage.hotCacheKeyId();
  let cachedRules = cacheEnabled
    ? getCachedRuleMemories(storage.dir, version, keyId, storage.hotCacheTtlMs())
    : null;
  if (!cachedRules) {
    const allMems = await storage.readAllMemories();
    cachedRules = setCachedRuleMemories(storage.dir, allMems, version, cacheEnabled, keyId);
  }
  const existing = findMatchingActiveRule(cachedRules.all, candidate);
  const nowIso = new Date().toISOString();

  if (existing) {
    const prevConfidence = Number.isFinite(existing.frontmatter.confidence)
      ? existing.frontmatter.confidence
      : 0.85;
    const reinforcedConfidence = Math.min(0.99, Math.max(prevConfidence, candidate.confidence) + 0.02);
    const mergedTags = Array.from(new Set([...(existing.frontmatter.tags ?? []), ...candidate.tags]));
    await storage.updateMemoryFrontmatter(existing.frontmatter.id, {
      confidence: Number(reinforcedConfidence.toFixed(3)),
      tags: mergedTags,
      lifecycleState: "active",
      updated: nowIso,
    });
    storage.invalidateAllMemoriesCacheForDir({ indexedText: true });
    if (input.onPromoted) {
      await input.onPromoted(existing.frontmatter.id);
    }
    return {
      action: "reinforced",
      memoryId: existing.frontmatter.id,
      ruleContent: existing.content.trim(),
      canonicalKey: candidate.canonicalKey,
      confidence: Number(reinforcedConfidence.toFixed(3)),
    };
  }

  const envelopeInput: InstantRuleEnvelopeDraft = {
    content: candidate.ruleContent,
    category: "rule",
    confidence: candidate.confidence,
    tags: candidate.tags,
  };
  if (input.origin) {
    envelopeInput.origin = input.origin;
  }
  const envelope = composeMemoryEnvelope(
    envelopeInput,
    { source: INSTANT_RULE_SOURCE },
    { salvage: true },
  );
  if (envelope.salvageNotes.length > 0) {
    log.warn(`instant-rule-promoter salvaged invalid fields: ${envelope.salvageNotes.join("; ")}`);
  }

  const extras: InstantRuleWriteExtras = {
    memoryKind: "note",
  };
  if (input.sourceMemoryId) {
    extras.sourceMemoryId = input.sourceMemoryId;
    extras.lineage = [input.sourceMemoryId];
  }
  const writeResult = await storage.writeSealedMemory(envelope, extras);

  const memoryId = writeResult.id;
  await storage.updateMemoryFrontmatter(memoryId, {
    lifecycleState: "active",
    updated: nowIso,
  });
  storage.invalidateAllMemoriesCacheForDir({ indexedText: true });

  if (input.onPromoted) {
    await input.onPromoted(memoryId);
  }

  return {
    action: "promoted",
    memoryId,
    ruleContent: candidate.ruleContent,
    canonicalKey: candidate.canonicalKey,
    confidence: candidate.confidence,
  };
}
