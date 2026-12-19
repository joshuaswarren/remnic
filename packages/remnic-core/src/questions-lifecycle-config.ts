/**
 * Open-question lifecycle config — the `questionLifecycle` block.
 *
 * Validated with a strict schema: unknown keys are rejected, boolean and
 * integer string forms from `--config key=value` are accepted, and documented
 * zero values are honored rather than clamped. `maxOpen: 0` and
 * `maxAgeDays: 0` each mean "no limit on that axis"; `surfaceLimit: 0`
 * surfaces no question.
 */

import { z } from "zod";

import { coerceBool, coerceNumber } from "./connectors/coerce.js";

export interface QuestionLifecycleConfig {
  /** Master switch for sweeping, answered-detection and capped surfacing. Default false. */
  enabled: boolean;
  /** Most open questions kept in the active set; the rest go to cold history. 0 = no cap. Default 50. */
  maxOpen: number;
  /** Open questions older than this many days go to cold history. 0 = never expire. Default 30. */
  maxAgeDays: number;
  /** Most open questions surfaced in recall and the questions tool. Default 5. */
  surfaceLimit: number;
}

export interface QuestionLifecycleSettings {
  questionLifecycle: QuestionLifecycleConfig;
}

export const QUESTION_LIFECYCLE_DEFAULTS: QuestionLifecycleConfig = {
  enabled: false,
  maxOpen: 50,
  maxAgeDays: 30,
  surfaceLimit: 5,
};

const flag = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
  const coerced = coerceBool(value);
  if (coerced === undefined) {
    ctx.issues.push({
      code: "custom",
      message: `must be a boolean (or "true"/"false"/"1"/"0"); got ${JSON.stringify(value)}`,
      input: value,
    });
    return z.NEVER;
  }
  return coerced;
});

/** A non-negative integer, given as a number or its string form. */
export const nonNegativeCount = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const coerced = coerceNumber(value);
  if (coerced === undefined || !Number.isInteger(coerced) || coerced < 0) {
    ctx.issues.push({
      code: "custom",
      message: `must be a non-negative integer; got ${JSON.stringify(value)}`,
      input: value,
    });
    return z.NEVER;
  }
  return coerced;
});

/**
 * Parses the `questionLifecycle` block. The schema below validates whatever
 * the caller passes; unknown keys and bad values throw.
 */
export function parseQuestionLifecycleConfig<Input>(raw: Input): QuestionLifecycleConfig {
  const schema = z
    .object({
      enabled: flag.nullish().transform((value) => value ?? QUESTION_LIFECYCLE_DEFAULTS.enabled),
      maxOpen: nonNegativeCount.nullish().transform((value) => value ?? QUESTION_LIFECYCLE_DEFAULTS.maxOpen),
      maxAgeDays: nonNegativeCount.nullish().transform((value) => value ?? QUESTION_LIFECYCLE_DEFAULTS.maxAgeDays),
      surfaceLimit: nonNegativeCount.nullish().transform((value) => value ?? QUESTION_LIFECYCLE_DEFAULTS.surfaceLimit),
    })
    .strict();
  return schema.parse(raw ?? {});
}
