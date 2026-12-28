// Linear prefix parsers and bounded regex cache for the explicit-cue recall scan.
// Extracted from explicit-cue-recall.ts to keep that module under the
// structural ratchet ceiling while preserving exact pre-change semantics.

export interface ParsedTrajectoryLabel {
  step: number;
  value: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Matches the ECMAScript RegExp `\s` character class (WhiteSpace + LineTerminator).
function isJsWhitespace(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function skipJsWhitespace(content: string, start: number): number {
  const len = content.length;
  let i = start;
  while (i < len && isJsWhitespace(content.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

// Matches `^\s*\[\s*${label}\s+` case-insensitively (ASCII /i semantics) and
// returns the index of the token following `\s+`, or -1 on mismatch.
function matchLabelPrefixStart(content: string, label: "Action" | "Observation"): number {
  const len = content.length;
  let i = skipJsWhitespace(content, 0);
  if (i >= len || content.charCodeAt(i) !== 0x5b) return -1;
  i = skipJsWhitespace(content, i + 1);
  const lower = label === "Action" ? "action" : "observation";
  const labelLen = lower.length;
  if (i + labelLen >= len) return -1;
  for (let k = 0; k < labelLen; k += 1) {
    if ((content.charCodeAt(i + k) | 0x20) !== lower.charCodeAt(k)) {
      return -1;
    }
  }
  const afterLabel = i + labelLen;
  const tokenStart = skipJsWhitespace(content, afterLabel);
  return tokenStart > afterLabel ? tokenStart : -1;
}

// Linear prefix parser equivalent to:
//   /^\s*\[\s*(Action|Observation)\s+(\d+)\s*\]\s*(?::\s*)?([\s\S]*)$/i
// followed by parseNonNegativeIntegerToken(step) and value.trim().
// Preserves unrestricted whitespace in every slot without polynomial-ReDoS risk.
export function parseTrajectoryLabelPrefix(
  content: string,
  label: "Action" | "Observation"
): ParsedTrajectoryLabel | undefined {
  const numStart = matchLabelPrefixStart(content, label);
  if (numStart < 0) return undefined;
  const len = content.length;
  let i = numStart;
  let step = 0;
  while (i < len) {
    const code = content.charCodeAt(i);
    if (code < 0x30 || code > 0x39) break;
    step = step * 10 + (code - 0x30);
    i += 1;
  }
  if (i === numStart) return undefined;
  i = skipJsWhitespace(content, i);
  if (i >= len || content.charCodeAt(i) !== 0x5d) return undefined;
  let bodyStart = skipJsWhitespace(content, i + 1);
  if (bodyStart < len && content.charCodeAt(bodyStart) === 0x3a) {
    bodyStart += 1;
  }
  const value = content.slice(bodyStart).trim();
  return { step, value };
}

// Linear prefix check equivalent to:
//   new RegExp(`^\\s*\\[\\s*${label}\\s+${escapeRegExp(String(referenceNumber))}\\s*\\]\\s*(?::\\s*)?`, "i").test(content)
export function hasReferenceLabelPrefix(
  content: string,
  label: "Action" | "Observation",
  referenceNumber: number
): boolean {
  const numStart = matchLabelPrefixStart(content, label);
  if (numStart < 0) return false;
  const expected = String(referenceNumber);
  const numEnd = numStart + expected.length;
  const len = content.length;
  if (numEnd >= len) return false;
  for (let k = 0; k < expected.length; k += 1) {
    const actual = content.charCodeAt(numStart + k);
    const want = expected.charCodeAt(k);
    if (actual !== want) {
      const wantLower = want | 0x20;
      if (wantLower < 0x61 || wantLower > 0x7a || (actual | 0x20) !== wantLower) {
        return false;
      }
    }
  }
  const closeBracket = skipJsWhitespace(content, numEnd);
  return closeBracket < len && content.charCodeAt(closeBracket) === 0x5d;
}

// One compiled pattern per extracted name, reused across every result checked
// on the scan.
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

export function matchesAnyMetName(normalizedContent: string, names: readonly string[]): boolean {
  if (!normalizedContent.includes("met")) return false;
  return names.some((name) => metNamePattern(name.toLowerCase()).test(normalizedContent));
}
