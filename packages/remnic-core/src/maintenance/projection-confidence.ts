import type { ConfidenceTier, MemoryFile } from "../types.js";
import { confidenceTier } from "../types.js";

// `confidence` and `confidence_tier` are NOT NULL in the projection schema, and
// node:sqlite binds a non-finite number (NaN) as NULL.  A single hand-edited or
// externally generated file with `confidence: NaN` (or an unparseable value)
// would otherwise abort the whole rebuild with a NOT NULL constraint failure.
// Fall back to the same default the frontmatter parser uses for an absent key.
const PROJECTION_DEFAULT_CONFIDENCE = 0.8;

export interface ProjectedConfidence {
  confidence: number;
  confidenceTier: ConfidenceTier;
}

export function toProjectedConfidence(memory: MemoryFile): ProjectedConfidence {
  const raw = memory.frontmatter.confidence;
  const confidence = Number.isFinite(raw) ? raw : PROJECTION_DEFAULT_CONFIDENCE;
  const explicitTier = Number.isFinite(raw) ? memory.frontmatter.confidenceTier : undefined;
  return {
    confidence,
    confidenceTier: explicitTier || confidenceTier(confidence),
  };
}
