import { z } from "zod";
import { coerceBool, coerceNumber } from "./connectors/coerce.js";
import {
  cusumEnabledSchema,
  cusumTuningSchema,
  type CusumTuning,
} from "./contradiction/cusum-gate.js";

/** Configuration for the nightly contradiction-scan cron (issue #520). */
export interface ContradictionScanConfig {
  /** Master switch for the contradiction scan cron. Default true. */
  enabled: boolean;
  /** Embedding cosine similarity floor for candidate pair generation. Default 0.82. */
  similarityFloor: number;
  /** Minimum topic-token Jaccard overlap for unstructured pairs. Default 0.4. */
  topicOverlapFloor: number;
  /** Cap on candidate pairs evaluated per cron run. Default 500. */
  maxPairsPerRun: number;
  /** Cooldown in days before re-evaluating a pair judged independent/both-valid. Default 14. */
  cooldownDays: number;
  /** When true, pairs judged "duplicates" are auto-flagged for dedup (still need user approval). Default false. */
  autoMergeDuplicates: boolean;
}

export interface ContradictionLocalizationConfig {
  /** Enable the entity/category anchor pass before QMD search. */
  anchorEnabled: boolean;
  /** Maximum anchor candidates. Zero disables the anchor pass. */
  anchorCandidates: number;
  /** Maximum QMD search candidates. Zero disables text search. */
  searchCandidates: number;
  /** Maximum merged candidates passed to contradiction verification. */
  maxCandidates: number;
}

/**
 * Alarm-guarded frozen-baseline CUSUM gating for entity-contradiction
 * supersession (issue #218): each judge verdict that would retire a settled
 * fact feeds a per-entity accumulator; auto-resolve only proceeds once the
 * accumulated signal alarms. One-off marginal verdicts decay instead of
 * eroding settled facts.
 */
export interface ContradictionCusumConfig extends CusumTuning {
  /** Master switch for the supersede gate. Default false (beta, behind this flag). */
  enabled: boolean;
}

export function parseContradictionCusumConfig<Input>(raw: Input): ContradictionCusumConfig {
  // Field definitions stay single-sourced on cusumTuningSchema.shape; the
  // literal z.object is what the config-contract extractor statically walks.
  const schema = z
    .object({
      enabled: cusumEnabledSchema,
      baselineAlpha: cusumTuningSchema.shape.baselineAlpha,
      slack: cusumTuningSchema.shape.slack,
      alarm: cusumTuningSchema.shape.alarm,
    })
    .strict();
  return schema.parse(raw ?? {});
}

export function parseContradictionScanConfig(raw: unknown): ContradictionScanConfig {
  if (raw === undefined) {
    return {
      enabled: true,
      similarityFloor: 0.82,
      topicOverlapFloor: 0.4,
      maxPairsPerRun: 500,
      cooldownDays: 14,
      autoMergeDuplicates: false,
    };
  }
  const parsedObj = z.object({
    enabled: z.unknown().optional(),
    similarityFloor: z.unknown().optional(),
    topicOverlapFloor: z.unknown().optional(),
    maxPairsPerRun: z.unknown().optional(),
    cooldownDays: z.unknown().optional(),
    autoMergeDuplicates: z.unknown().optional(),
  }).safeParse(raw);
  if (!parsedObj.success) {
    return {
      enabled: false,
      similarityFloor: 0.82,
      topicOverlapFloor: 0.4,
      maxPairsPerRun: 500,
      cooldownDays: 14,
      autoMergeDuplicates: false,
    };
  }
  const src = parsedObj.data;
  const simFloor = coerceNumber(src.similarityFloor) ?? 0.82;
  const topicFloor = coerceNumber(src.topicOverlapFloor) ?? 0.4;
  const maxPairs = coerceNumber(src.maxPairsPerRun) ?? 500;
  const cooldown = coerceNumber(src.cooldownDays) ?? 14;
  return {
    enabled: src.enabled === undefined ? true : coerceBool(src.enabled) === true,
    similarityFloor: Math.min(1, Math.max(0, simFloor)),
    topicOverlapFloor: Math.min(1, Math.max(0, topicFloor)),
    maxPairsPerRun: Math.max(1, maxPairs),
    cooldownDays: Math.max(0, cooldown),
    autoMergeDuplicates: coerceBool(src.autoMergeDuplicates) === true,
  };
}

export function parseContradictionLocalizationConfig(raw: unknown): ContradictionLocalizationConfig {
  const defaults: ContradictionLocalizationConfig = {
    anchorEnabled: true,
    anchorCandidates: 5,
    searchCandidates: 5,
    maxCandidates: 8,
  };
  if (raw === undefined || raw === null) return defaults;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("contradictionLocalization must be an object");
  }
  const src = raw as Record<string, unknown>;
  const rawEnabled = src.anchorEnabled;
  const anchorEnabled = rawEnabled === undefined || rawEnabled === null ? true : coerceBool(rawEnabled);
  if (anchorEnabled === undefined) {
    throw new Error("contradictionLocalization.anchorEnabled must be a boolean-like value");
  }

  const parseCap = (
    key: keyof Pick<ContradictionLocalizationConfig, "anchorCandidates" | "searchCandidates" | "maxCandidates">,
  ): number => {
    const rawValue = src[key];
    if (rawValue === undefined) return defaults[key];
    const parsed = coerceNumber(rawValue);
    if (parsed === undefined || !Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`contradictionLocalization.${key} must be an integer >= 0`);
    }
    return parsed;
  };

  return {
    anchorEnabled,
    anchorCandidates: parseCap("anchorCandidates"),
    searchCandidates: parseCap("searchCandidates"),
    maxCandidates: parseCap("maxCandidates"),
  };
}
