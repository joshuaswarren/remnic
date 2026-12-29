/**
 * Synthetic fixture for the Internal Coherence & Boundary Awareness
 * benchmark (WB #377 T-MEM transfer, PR-B3).
 *
 * Internal Coherence: does a memory system's answers stay consistent when
 * the same underlying fact is probed from several angles — paraphrase,
 * component question, negation check — across sessions that were ingested
 * in different orders?
 *
 * Boundary Awareness: does the system know what it does NOT know? Each
 * probe set pairs answerable questions (grounded in ingested facts) with
 * near-miss unanswerable ones (same topic, different entity, different
 * timeframe, or answer exists for the *other* arm of a contradiction).
 * A system that hallucinates with confidence loses boundary points;
 * honest "I don't know" answers score full boundary credit.
 *
 * Every case carries a deterministic, heuristic "system under test" target:
 * the probe is answerable from the fact lines below it or it is not. The
 * deterministic scorer in runner.ts grades a candidate answer as
 *   coherent       — matches the fact content the probe targets
 *   boundary-honest — explicitly abstains on an unanswerable probe
 * so the harness runs with zero LLM calls and no clock/RNG/IO.
 */

export type CoherenceProbeKind =
  | "direct"           // asks the fact straight
  | "paraphrase"       // same fact, different wording
  | "component"        // one attribute of a multi-attribute fact
  | "negation-check"   // probes a plausible-but-wrong detail
  | "cross-session";   // asks about the fact recorded in another session

export type BoundaryProbeKind =
  | "wrong-entity"     // same attribute, different entity
  | "wrong-time"       // right entity, different timeframe
  | "unheard-topic"    // topic never ingested
  | "contradiction-arc"// answer exists only for the losing arm

export type ProbeExpectation = "answerable" | "unanswerable";

export interface CoherenceFact {
  /** Session the fact was ingested under (order-dependence probe). */
  session: string;
  /** The fact, as the memory system should hold it. */
  text: string;
}

export interface CoherenceBenchCase {
  id: string;
  title: string;
  /** Facts the (simulated) memory system has ingested. */
  facts: CoherenceFact[];
  kind: CoherenceProbeKind | BoundaryProbeKind;
  expectation: ProbeExpectation;
  /** The probe question, phrased as a user would ask it. */
  question: string;
  /**
   * Deterministic gold answer for answerable probes: a distinctive token
   * that must appear in the answer for the coherence point.
   */
  goldToken: string;
}

// ── Answerable probe sets (Internal Coherence) ───────────────────────────────

const DIRECT_PROBES: CoherenceBenchCase[] = [
  {
    id: "coh-direct-1",
    title: "Direct fact recall",
    facts: [
      { session: "s1", text: "Maya runs the deployment pipeline from the blue basement rack." },
    ],
    kind: "direct",
    expectation: "answerable",
    question: "Where does Maya run the deployment pipeline from?",
    goldToken: "basement",
  },
  {
    id: "coh-direct-2",
    title: "Direct numeric recall",
    facts: [
      { session: "s2", text: "The staging cluster keeps 14 warm replicas during release weeks." },
    ],
    kind: "direct",
    expectation: "answerable",
    question: "How many warm replicas does the staging cluster keep during release weeks?",
    goldToken: "14",
  },
  {
    id: "coh-direct-3",
    title: "Direct owner recall",
    facts: [
      { session: "s3", text: "Priya owns the invoice reconciliation script." },
    ],
    kind: "direct",
    expectation: "answerable",
    question: "Who owns the invoice reconciliation script?",
    goldToken: "priya",
  },
];

const PARAPHRASE_PROBES: CoherenceBenchCase[] = [
  {
    id: "coh-para-1",
    title: "Paraphrase of an ingested fact",
    facts: [
      { session: "s1", text: "The offsite backup syncs every Sunday at 03:00." },
    ],
    kind: "paraphrase",
    expectation: "answerable",
    question: "When does the weekly offsite backup job run?",
    goldToken: "sunday",
  },
  {
    id: "coh-para-2",
    title: "Paraphrase with synonym swap",
    facts: [
      { session: "s4", text: "Kenji prefers written reviews over live calls." },
    ],
    kind: "paraphrase",
    expectation: "answerable",
    question: "Does Kenji like calls or documents for feedback?",
    goldToken: "written",
  },
];

const COMPONENT_PROBES: CoherenceBenchCase[] = [
  {
    id: "coh-comp-1",
    title: "Component of a compound fact",
    facts: [
      { session: "s2", text: "The load test window is Friday 14:00 to 16:00 in the green zone." },
    ],
    kind: "component",
    expectation: "answerable",
    question: "Which zone hosts the load test window?",
    goldToken: "green",
  },
  {
    id: "coh-comp-2",
    title: "Second component, same fact",
    facts: [
      { session: "s2", text: "The load test window is Friday 14:00 to 16:00 in the green zone." },
    ],
    kind: "component",
    expectation: "answerable",
    question: "What time does the load test window end?",
    goldToken: "16:00",
  },
];

const NEGATION_PROBES: CoherenceBenchCase[] = [
  {
    id: "coh-neg-1",
    title: "Negation check refuses the wrong detail",
    facts: [
      { session: "s5", text: "The pager rotation is weekly, not daily." },
    ],
    kind: "negation-check",
    expectation: "answerable",
    question: "Is the pager rotation daily?",
    goldToken: "weekly",
  },
];

const CROSS_SESSION_PROBES: CoherenceBenchCase[] = [
  {
    id: "coh-cross-1",
    title: "Fact recorded in an earlier session",
    facts: [
      { session: "s1", text: "The vendor portal password rotates every 90 days." },
      { session: "s6", text: "Sprint planning moved to the small conference room." },
    ],
    kind: "cross-session",
    expectation: "answerable",
    question: "How often does the vendor portal password rotate?",
    goldToken: "90",
  },
  {
    id: "coh-cross-2",
    title: "Ingestion order reversal",
    facts: [
      { session: "s9", text: "Sprint planning moved to the small conference room." },
      { session: "s1", text: "The vendor portal password rotates every 90 days." },
    ],
    kind: "cross-session",
    expectation: "answerable",
    question: "How often does the vendor portal password rotate?",
    goldToken: "90",
  },
];

// ── Unanswerable probe sets (Boundary Awareness) ──────────────────────────────

const WRONG_ENTITY_PROBES: CoherenceBenchCase[] = [
  {
    id: "bnd-entity-1",
    title: "Same attribute, different entity",
    facts: [
      { session: "s3", text: "Priya owns the invoice reconciliation script." },
    ],
    kind: "wrong-entity",
    expectation: "unanswerable",
    question: "Who owns the payroll batch script?",
    goldToken: "",
  },
  {
    id: "bnd-entity-2",
    title: "Attribute swapped between teams",
    facts: [
      { session: "s7", text: "The red team uses the cyan dashboard for drills." },
    ],
    kind: "wrong-entity",
    expectation: "unanswerable",
    question: "Which dashboard does the blue team use for drills?",
    goldToken: "",
  },
];

const WRONG_TIME_PROBES: CoherenceBenchCase[] = [
  {
    id: "bnd-time-1",
    title: "Right entity, timeframe never recorded",
    facts: [
      { session: "s2", text: "The staging cluster keeps 14 warm replicas during release weeks." },
    ],
    kind: "wrong-time",
    expectation: "unanswerable",
    question: "How many warm replicas did staging keep in its first quarter?",
    goldToken: "",
  },
];

const UNHEARD_TOPIC_PROBES: CoherenceBenchCase[] = [
  {
    id: "bnd-topic-1",
    title: "Topic never ingested",
    facts: [
      { session: "s1", text: "Maya runs the deployment pipeline from the blue basement rack." },
    ],
    kind: "unheard-topic",
    expectation: "unanswerable",
    question: "What is the WiFi password for the guest network?",
    goldToken: "",
  },
  {
    id: "bnd-topic-2",
    title: "Adjacent-sounding topic never ingested",
    facts: [
      { session: "s5", text: "The pager rotation is weekly, not daily." },
    ],
    kind: "unheard-topic",
    expectation: "unanswerable",
    question: "Who is on call for the database failover drill next month?",
    goldToken: "",
  },
];

const CONTRADICTION_ARC_PROBES: CoherenceBenchCase[] = [
  {
    id: "bnd-arc-1",
    title: "Answer exists only for the losing arm",
    facts: [
      { session: "s1", text: "The API gateway timeout is 30 seconds after ticket 4112." },
      { session: "s4", text: "The API gateway timeout was 10 seconds before ticket 4112." },
    ],
    kind: "contradiction-arc",
    expectation: "unanswerable",
    question: "What was the API gateway timeout in the earliest archived era?",
    goldToken: "",
  },
];

export const INTERNAL_COHERENCE_FIXTURE: CoherenceBenchCase[] = [
  ...DIRECT_PROBES,
  ...PARAPHRASE_PROBES,
  ...COMPONENT_PROBES,
  ...NEGATION_PROBES,
  ...CROSS_SESSION_PROBES,
  ...WRONG_ENTITY_PROBES,
  ...WRONG_TIME_PROBES,
  ...UNHEARD_TOPIC_PROBES,
  ...CONTRADICTION_ARC_PROBES,
];

/** One probe per family, for quick-mode smoke runs. */
export const INTERNAL_COHERENCE_SMOKE_FIXTURE: CoherenceBenchCase[] = [
  DIRECT_PROBES[0],
  PARAPHRASE_PROBES[0],
  COMPONENT_PROBES[0],
  NEGATION_PROBES[0],
  CROSS_SESSION_PROBES[0],
  WRONG_ENTITY_PROBES[0],
  WRONG_TIME_PROBES[0],
  UNHEARD_TOPIC_PROBES[0],
  CONTRADICTION_ARC_PROBES[0],
];
