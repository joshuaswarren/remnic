/** A per-fact or per-preference latch. Callers supply independent observations in order. */
export const HYSTERESIS_WINDOW = 5;
export const HYSTERESIS_CRITICAL_CONFIDENCE = 0.50;
const REQUIRED_VOTES = Math.floor(HYSTERESIS_WINDOW / 2) + 1;

export interface HysteresisObservation {
  readonly candidate: string;
  readonly confidence: number;
}

export interface HysteresisState {
  readonly durable: string;
  /** Oldest to newest. null is an observation below the confidence threshold. */
  readonly window: readonly (string | null)[];
}

export interface HysteresisUpdate {
  readonly state: HysteresisState;
  /** Only true when the new durable value may replace the previous one. */
  readonly changed: boolean;
}

function requireCandidate(candidate: string): void {
  if (candidate.trim().length === 0) {
    throw new RangeError("hysteresis needs a non-empty candidate");
  }
}

export function createHysteresisState(durable: string): HysteresisState {
  requireCandidate(durable);
  return { durable, window: [] };
}

/**
 * Commit only a matching 3-of-5 majority at confidence >= 0.50. An absent
 * vote (including a slot not yet filled) is never support, so one or two
 * votes cannot flip an incumbent even at startup. Low confidence occupies
 * a slot so old support ages out. A flip clears the evidence for the next
 * transition: reversing the decision requires at least three fresh votes.
 */
export function observeHysteresis(
  prior: HysteresisState,
  observation: HysteresisObservation,
): HysteresisUpdate {
  requireCandidate(prior.durable);
  if (!Array.isArray(prior.window) || prior.window.length > HYSTERESIS_WINDOW) {
    throw new RangeError("invalid hysteresis window");
  }
  for (const vote of prior.window) {
    if (vote !== null) requireCandidate(vote);
  }
  const { candidate, confidence } = observation;
  requireCandidate(candidate);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new RangeError("hysteresis confidence must be finite and in [0, 1]");
  }

  const vote = confidence >= HYSTERESIS_CRITICAL_CONFIDENCE ? candidate : null;
  const window = [...prior.window.slice(-(HYSTERESIS_WINDOW - 1)), vote];
  // An incoming vote is the only count that can increase in this step.
  if (vote !== null && vote !== prior.durable &&
      window.filter((entry) => entry === vote).length >= REQUIRED_VOTES) {
    return { state: createHysteresisState(vote), changed: true };
  }
  return { state: { durable: prior.durable, window }, changed: false };
}
