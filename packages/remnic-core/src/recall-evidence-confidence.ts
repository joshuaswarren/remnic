/**
 * Deterministic advisory evidence-confidence (C_evd) on recall packets.
 *
 * WB #377 / T-MEM transfer (issue #17819 PR-B2): a recall packet answers
 * "how much should the caller trust this packet's evidence" with one
 * deterministic score computed from four signals already on the packet —
 * never from model output or wall-clock noise, so two identical packets
 * always carry the same C_evd.
 *
 *   C_evd = 0.30 * c_gnd + 0.30 * c_cov + 0.25 * c_rank + 0.15 * c_st
 *
 *   c_gnd   groundedness — share of served results whose final score is a
 *           real finite number (a packet of unscored rows is ungrounded).
 *   c_cov   coverage — results served against the applied result limit
 *           (a packet truncated below its limit covers less of the corpus).
 *   c_rank  ranking discrimination — margin between the strongest and the
 *           weakest served score (identical scores carry no ordering
 *           evidence; a single result carries none either).
 *   c_st    stability — share of storage corpus sentinels that report a
 *           real version at recall start (a null version is an unanchored
 *           corpus).
 *
 * Bands: score >= 0.75 -> "high", >= 0.45 -> "guarded", else "low".
 *
 * Fail-closed bounds: any signal outside [0, 1] or non-finite makes the
 * whole block `ok: false` with score 0 and band "low" — advisory metadata
 * must never overstate evidence it cannot verify.
 */

export const EVIDENCE_CONFIDENCE_BANDS = ["high", "guarded", "low"] as const;
export type EvidenceConfidenceBand = (typeof EVIDENCE_CONFIDENCE_BANDS)[number];

/** The four C_evd inputs, each a unit-interval confidence. */
export interface EvidenceConfidenceSignals {
  cGnd: number;
  cCov: number;
  cRank: number;
  cSt: number;
}

export interface EvidenceConfidence {
  schemaVersion: "1";
  /** `0.30*c_gnd + 0.30*c_cov + 0.25*c_rank + 0.15*c_st`, clamped to [0, 1]. */
  score: number;
  band: EvidenceConfidenceBand;
  signals: EvidenceConfidenceSignals;
  /** false on any out-of-bounds signal — the packet then reads as untrusted. */
  ok: boolean;
  reason?: string;
}

export const C_EVD_WEIGHT_GND = 0.3;
export const C_EVD_WEIGHT_COV = 0.3;
export const C_EVD_WEIGHT_RANK = 0.25;
export const C_EVD_WEIGHT_ST = 0.15;
export const C_EVD_BAND_HIGH = 0.75;
export const C_EVD_BAND_GUARDED = 0.45;

const SIGNAL_KEYS = ["cGnd", "cCov", "cRank", "cSt"] as const;

// Number.isFinite coerces nothing (a smuggled "0.5" string fails it), and
// the two comparisons reject NaN, so the three checks together refuse
// every non-real input without a typeof probe.
function isUnitInterval(value: number | undefined): boolean {
  if (value === undefined) return false;
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

// The weights are decimal fractions whose IEEE-754 sum can land one ulp
// under a threshold (0.30 + 0.15 computes 0.44999999999999996, not 0.45),
// so a band compares against the threshold minus a small epsilon — a score
// that is mathematically AT the boundary bands on it, while a genuinely
// smaller score still falls through.
const BAND_EPSILON = 1e-9;

export function evidenceConfidenceBand(score: number): EvidenceConfidenceBand {
  if (score >= C_EVD_BAND_HIGH - BAND_EPSILON) return "high";
  if (score >= C_EVD_BAND_GUARDED - BAND_EPSILON) return "guarded";
  return "low";
}

/**
 * Score a packet's four signals. Any signal outside [0, 1] or non-finite
 * fails closed: `ok: false`, `score: 0`, `band: "low"` — the inputs are
 * echoed for diagnosis but never averaged into a number.
 */
export function computeEvidenceConfidence(signals: EvidenceConfidenceSignals): EvidenceConfidence {
  for (const key of SIGNAL_KEYS) {
    if (!isUnitInterval(signals[key])) {
      return {
        schemaVersion: "1",
        score: 0,
        band: "low",
        signals: { ...signals },
        ok: false,
        reason: `${key} must be a finite number in [0, 1]; got ${JSON.stringify(signals[key])}`,
      };
    }
  }
  const raw =
    C_EVD_WEIGHT_GND * signals.cGnd +
    C_EVD_WEIGHT_COV * signals.cCov +
    C_EVD_WEIGHT_RANK * signals.cRank +
    C_EVD_WEIGHT_ST * signals.cSt;
  const score = Math.min(1, Math.max(0, raw));
  return {
    schemaVersion: "1",
    score,
    band: evidenceConfidenceBand(score),
    signals: { ...signals },
    ok: true,
  };
}

interface EvidenceConfidenceResult {
  scoreDecomposition?: { final?: number; scoreCaptured?: boolean } | null;
  /** Set on exclusion rows (e.g. trust-quarantined): not served evidence. */
  rejectedBy?: string;
}

/** A row counts as grounded when its final score is real evidence: either
 *  it carries the `scoreCaptured` marker (new captures distinguish a real
 *  zero from a defaulted missing score), or it predates the marker and a
 *  finite final is present at all. Rejected rows are never evidence. */
function isGroundedEvidence(r: EvidenceConfidenceResult): boolean {
  if (r.rejectedBy !== undefined) return false;
  const f = r.scoreDecomposition?.final;
  if (f === undefined || !Number.isFinite(f) || f < 0) return false;
  return r.scoreDecomposition?.scoreCaptured !== false;
}

/**
 * Derive the four signals from a recall packet's own evidence:
 * its served results (each carrying `scoreDecomposition.final`), the
 * applied result limit the packet filled against, and the storage corpus
 * version sentinels read at recall start.
 */
export function evidenceConfidenceSignalsFromPacket(input: {
  results: readonly EvidenceConfidenceResult[];
  appliedResultLimit: number;
  storageCorpusVersions: readonly { namespace: string; version: number | null }[];
}): EvidenceConfidenceSignals {
  const { results, appliedResultLimit, storageCorpusVersions } = input;

  const served = results.filter((r) => r.rejectedBy === undefined);
  const grounded = served.filter(isGroundedEvidence).length;
  const cGnd = served.length > 0 ? grounded / served.length : 0;

  const cCov =
    served.length === 0
      ? 0
      : appliedResultLimit > 0
        ? Math.min(1, served.length / appliedResultLimit)
        : 0;

  const finals = served
    .filter(isGroundedEvidence)
    .map((r) => r.scoreDecomposition?.final)
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0);
  const cRank =
    finals.length > 1 && Math.max(...finals) > 0
      ? Math.min(1, Math.max(0, 1 - Math.min(...finals) / Math.max(...finals)))
      : 0;

  const anchored = storageCorpusVersions.filter((v) => v.version !== null).length;
  const cSt = storageCorpusVersions.length > 0 ? anchored / storageCorpusVersions.length : 0;

  return { cGnd, cCov, cRank, cSt };
}

/**
 * The captured rows matching the results the response actually returned:
 * serialization can drop rows (a deleted file resolves to nothing), and a
 * confidence block that scored them anyway would claim evidence the packet
 * no longer holds.
 */
export function matchReturnedEvidence<T extends EvidenceConfidenceResult & { memoryId?: string }>(
  scoredResults: readonly T[],
  returnedIds: ReadonlySet<string>,
): T[] {
  return scoredResults.filter(
    (r) => r.memoryId !== undefined && returnedIds.has(r.memoryId),
  );
}

/** Convenience: derive then score. */
export function evidenceConfidenceFromPacket(input: {
  results: readonly EvidenceConfidenceResult[];
  appliedResultLimit: number;
  storageCorpusVersions: readonly { namespace: string; version: number | null }[];
}): EvidenceConfidence {
  return computeEvidenceConfidence(evidenceConfidenceSignalsFromPacket(input));
}
