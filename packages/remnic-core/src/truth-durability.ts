import { applyRecencyBoost, type MtimeFallbackContext, type RecencyBoostSubject } from "./memory-age.js";
/**
 * Mutable-vs-Enduring Truth Durability Classification (Breakthrough #2).
 *
 * Distinguishes two fundamentally different kinds of stored knowledge:
 *   - `mutable`: live operational / project / hardware / deployment state
 *     (auto-superseded by newer updates while preserving full `as_of`
 *     history with zero deletion).
 *   - `enduring`: user preferences, behavioral rules, principles, and
 *     standing constraints (never decay out of recall visibility, and never
 *     silently auto-superseded by incidental state mentions — updated only
 *     on explicit contradiction or explicit correction).
 *
 * Pure, deterministic, no IO.
 */

export type TruthDurability = "mutable" | "enduring";

export interface TruthDurabilityInput {
  category?: string;
  tags?: readonly string[];
  content?: string;
  structuredAttributes?: Record<string, string>;
  pinned?: boolean;
  source?: string;
}

export interface SupersessionEligibilityDecision {
  allowed: boolean;
  durability: TruthDurability;
  reason:
    | "mutable_state_update"
    | "explicit_contradiction"
    | "explicit_correction"
    | "enduring_protected";
}

const ENDURING_CATEGORIES = new Set(["preference", "rule", "principle"]);

const ENDURING_TAGS = new Set([
  "standing",
  "enduring",
  "behavioral-rule",
  "instant-rule",
  "semantic-rule",
  "promoted-rule",
  "preference",
  "rule",
  "principle",
  "identity",
  "constraint",
  "policy",
]);

const ENDURING_SOURCES = new Set([
  "instant-correction-rule",
  "semantic-rule-promotion",
]);

const MUTABLE_TAGS = new Set([
  "status",
  "live-state",
  "mutable",
  "project-status",
  "hardware",
  "hardware-setup",
  "deployment",
  "sprint",
  "wip",
]);

const MUTABLE_ATTRIBUTE_KEYS = new Set([
  "status",
  "state",
  "phase",
  "version",
  "branch",
  "ip",
  "host",
  "hostname",
  "port",
  "location",
  "hardware",
  "ram",
  "memory",
  "gpu",
  "model",
  "endpoint",
  "deployment",
  "assignee",
  "owner",
  "eta",
  "deadline",
  "count",
  "config",
  "provider",
  "role",
  "title",
  "city",
  "company",
]);

const MUTABLE_CONTENT_RE =
  /\b(?:currently\s+(?:running|using|on|at|deployed)|status\s+is|deployed\s+(?:on|to|at)|listening\s+on\s+port|hardware\s+(?:setup|config)|upgraded\s+to|switched\s+to|migrated\s+to|active\s+branch|in\s+progress|blocked\s+on)\b/i;

function normalizedSet(tags?: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!tags) return out;
  for (const tag of tags) {
    const clean = tag.trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return out;
}

/**
 * Classify a memory as `enduring` (preferences, rules, principles, standing
 * constraints) or `mutable` (live project status, hardware setup, operational
 * state).
 */
export function classifyTruthDurability(input: TruthDurabilityInput): TruthDurability {
  const category = (input.category ?? "").trim().toLowerCase();
  const tags = normalizedSet(input.tags);
  const source = (input.source ?? "").trim().toLowerCase();

  if (input.pinned === true) return "enduring";
  if (ENDURING_CATEGORIES.has(category)) return "enduring";
  if (ENDURING_SOURCES.has(source)) return "enduring";
  for (const tag of tags) {
    if (ENDURING_TAGS.has(tag)) return "enduring";
  }

  for (const tag of tags) {
    if (MUTABLE_TAGS.has(tag)) return "mutable";
  }
  if (input.structuredAttributes) {
    for (const rawKey of Object.keys(input.structuredAttributes)) {
      const key = rawKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
      if (
        MUTABLE_ATTRIBUTE_KEYS.has(key) ||
        key.startsWith("active_") ||
        key.startsWith("current_")
      ) {
        return "mutable";
      }
    }
  }
  if (input.content && MUTABLE_CONTENT_RE.test(input.content)) {
    return "mutable";
  }

  // Default: factual observations are mutable state so newer updates supersede
  // stale values while preserving full as_of history.
  return "mutable";
}

/**
 * Decide whether an existing memory may be superseded by a newer update.
 *
 * - Mutable live state auto-supersedes cleanly (history preserved via
 *   `invalidAt` / `supersededBy` for `as_of` queries; zero deletion).
 * - Enduring preferences/rules never silently auto-supersede — they only
 *   update on an explicit contradiction or explicit user correction.
 */
export function canAutoSupersedeMemory(
  existing: TruthDurabilityInput,
  incoming: {
    explicitContradiction?: boolean;
    explicitCorrection?: boolean;
  } = {},
): SupersessionEligibilityDecision {
  const durability = classifyTruthDurability(existing);
  if (durability === "mutable") {
    return {
      allowed: true,
      durability,
      reason: "mutable_state_update",
    };
  }
  if (incoming.explicitCorrection === true) {
    return {
      allowed: true,
      durability,
      reason: "explicit_correction",
    };
  }
  if (incoming.explicitContradiction === true) {
    return {
      allowed: true,
      durability,
      reason: "explicit_contradiction",
    };
  }
  return {
    allowed: false,
    durability,
    reason: "enduring_protected",
  };
}

/**
 * Enduring preferences, rules, and principles never decay out of recall
 * visibility due to age alone.
 */
export function shouldProtectFromRecencyDecay(input: TruthDurabilityInput): boolean {
  return classifyTruthDurability(input) === "enduring";
}

export interface DurabilityRecencyMemory extends RecencyBoostSubject {
  content?: string;
  frontmatter: RecencyBoostSubject["frontmatter"] & TruthDurabilityInput;
}

/**
 * Apply recency boosting while guaranteeing enduring preferences, rules, and
 * principles never decay below their pre-recency relevance score.
 */
export function applyDurabilityProtectedRecencyBoost(
  score: number,
  memory: DurabilityRecencyMemory,
  recencyWeight: number,
  nowMs: number,
  fallback?: MtimeFallbackContext | null,
): number {
  const adjusted = applyRecencyBoost(score, memory, recencyWeight, nowMs, fallback);
  return shouldProtectFromRecencyDecay({
    category: memory.frontmatter.category,
    tags: memory.frontmatter.tags,
    content: memory.content,
    structuredAttributes: memory.frontmatter.structuredAttributes,
    source: memory.frontmatter.source,
  })
    ? Math.max(score, adjusted)
    : adjusted;
}
