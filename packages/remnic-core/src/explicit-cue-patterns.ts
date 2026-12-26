// Bounded regex caches and hoisted patterns for the explicit-cue recall scan.
// Extracted from explicit-cue-recall.ts to keep that module under the
// structural ratchet ceiling; matching logic is unchanged.

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The pattern depends on the reference number, so it can't be a literal —
// but reference numbers repeat across a scan, so a small bounded cache
// keeps the per-message compile count near zero.
const REFERENCE_LABEL_PATTERN_CACHE = new Map<string, RegExp>();
const REFERENCE_LABEL_PATTERN_CACHE_MAX = 512;

export function referenceLabelPattern(
  label: "Action" | "Observation",
  referenceNumber: number,
): RegExp {
  const key = `${label}:${referenceNumber}`;
  const cached = REFERENCE_LABEL_PATTERN_CACHE.get(key);
  if (cached) return cached;
  const escapedNumber = String(referenceNumber).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^\\s*\\[\\s*${label}\\s+${escapedNumber}\\s*\\]\\s*(?::\\s*)?`,
    "i",
  );
  if (REFERENCE_LABEL_PATTERN_CACHE.size >= REFERENCE_LABEL_PATTERN_CACHE_MAX) {
    REFERENCE_LABEL_PATTERN_CACHE.clear();
  }
  REFERENCE_LABEL_PATTERN_CACHE.set(key, pattern);
  return pattern;
}

// Hoisted out of parseLabeledTrajectory's per-message loop — compiling the
// same two patterns per transcript line was the dominant cost of the scan.
// Header-only match; the caller slices the body off match[0]. Keeping the
// body out of the pattern avoids the unbounded ([\s\S]*)$ tail and the
// whitespace chains that the regex-safety gate rejects (issue #2439).
export const TRAJECTORY_LABEL_PATTERNS = {
  Action: /^\s{0,64}\[\s{0,8}Action\s+(\d+)\s{0,8}\]\s{0,8}(?::\s{0,8})?/i,
  Observation: /^\s{0,64}\[\s{0,8}Observation\s+(\d+)\s{0,8}\]\s{0,8}(?::\s{0,8})?/i,
} as const;

// Same shape as referenceLabelPattern: one pattern per extracted name,
// reused across every result checked on the scan.
const MET_NAME_PATTERN_CACHE = new Map<string, RegExp>();
const MET_NAME_PATTERN_CACHE_MAX = 512;

export function metNamePattern(name: string): RegExp {
  const cached = MET_NAME_PATTERN_CACHE.get(name);
  if (cached) return cached;
  const pattern = new RegExp(`\\b(?:i\\s+)?met\\s+${escapeRegExp(name)}\\b`);
  if (MET_NAME_PATTERN_CACHE.size >= MET_NAME_PATTERN_CACHE_MAX) {
    MET_NAME_PATTERN_CACHE.clear();
  }
  MET_NAME_PATTERN_CACHE.set(name, pattern);
  return pattern;
}
