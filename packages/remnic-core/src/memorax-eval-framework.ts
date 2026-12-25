import {
  groundedWriteToMemoryWriteInput,
  neutralizeFences,
  parseGroundedWriteResponse,
} from "./grounded-write-contract.js";

export const MEMORAX_EVAL_SCHEMA = "memorax-eval/1";
export const MEMORAX_WAVES = ["W1", "W2", "W3"] as const;
export type MemoraXWave = (typeof MEMORAX_WAVES)[number];
export type MemoraXDomain = "preferences" | "technical" | "temporal" | "multi-hop";
export type MemoraXMode = "Compact" | "Quality";

export function routeMemoraXDomain(domain: MemoraXDomain): MemoraXMode {
  switch (domain) {
    case "preferences": return "Compact";
    case "technical":
    case "temporal":
    case "multi-hop": return "Quality";
    default: throw new RangeError(`Unknown MemoraX domain: ${domain}`);
  }
}

/** Turns are fence-neutralized just as they are in the production writer prompt. */
export interface MemoraXWriterInput {
  readonly currentTurn: string;
  readonly priorTurns: readonly string[];
}

interface CaseBase {
  readonly id: string;
  readonly wave: MemoraXWave;
  readonly domain: MemoraXDomain;
  readonly question: string;
  readonly currentTurn: string;
  readonly priorTurns?: readonly string[];
}

/** Wave labels come from the fixture. All waves use the same answerer and evaluator. */
export type MemoraXCase = CaseBase & (
  | { readonly expected: "answer"; readonly reference: string }
  | { readonly expected: "abstain"; readonly reference?: never }
);

export interface MemoraXParticipant {
  readonly name: string;
  /** Canonical model lineage, not a provider or deployment alias. */
  readonly family: string;
}

export interface MemoraXWriter extends MemoraXParticipant {
  readonly write: (request: MemoraXWriterInput) => string | Promise<string>;
}

export interface MemoraXAnswerer extends MemoraXParticipant {
  /** Input is deliberately limited to the question and serialized memories. */
  readonly answer: (request: {
    readonly question: string;
    readonly serializedMemory: string;
  }) => string | Promise<string>;
}

export interface MemoraXJudge extends MemoraXParticipant {
  /** Assess answer correctness only. The judge does not see the arm, memory, or control flag. */
  readonly score: (request: {
    readonly question: string;
    readonly reference: string;
    readonly answer: string;
  }) => number | Promise<number>;
}

export interface MemoraXEvalOptions {
  readonly cases: readonly MemoraXCase[];
  readonly writers: readonly MemoraXWriter[];
  readonly answerer: MemoraXAnswerer;
  readonly judges: readonly MemoraXJudge[];
  /** The one token counter used for the exact memory string delivered to the answerer. */
  readonly countSerializedTokens: (serializedMemory: string) => number;
  /** Scores at or above this threshold on the [] control indicate leakage. Defaults to 1. */
  readonly leakThreshold?: number;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function nonblank(value: string, label: string): void {
  if (!value.trim()) throw new TypeError(`${label} must be nonblank`);
}

function familyKey(value: string): string {
  nonblank(value, "Model family");
  return value.trim().toLowerCase();
}

function uniqueNames(participants: readonly MemoraXParticipant[], role: string): void {
  const names = new Set<string>();
  for (const { name, family } of participants) {
    nonblank(name, `${role} name`);
    familyKey(family);
    if (names.has(name)) throw new Error(`Duplicate ${role} name: ${name}`);
    names.add(name);
  }
}

/** Round-robin by eligible family, then by model within that family. */
export function selectMemoraXJudges<T extends MemoraXParticipant>(
  pool: readonly T[],
  excludedFamilies: readonly string[],
  count: number,
): T[] {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid judge selection count");
  uniqueNames(pool, "judge");
  const excluded = new Set(excludedFamilies.map(familyKey));
  if (count === 0) return [];
  const byFamily = new Map<string, T[]>();
  for (const judge of [...pool].sort((a, b) => compareText(a.name, b.name))) {
    const family = familyKey(judge.family);
    if (excluded.has(family)) continue;
    const models = byFamily.get(family) ?? [];
    models.push(judge);
    byFamily.set(family, models);
  }
  const families = [...byFamily.keys()].sort(compareText);
  if (!families.length) throw new Error("No independent cross-family judge is available");
  return Array.from({ length: count }, (_, index) => {
    const family = families[index % families.length];
    const models = byFamily.get(family)!;
    return models[Math.floor(index / families.length) % models.length];
  });
}

export interface MemoraXParetoPoint {
  readonly name: string;
  readonly serializedTokens: number;
  readonly qaScore: number;
}

function scoreInRange(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Returns all nondominated points, with stable ordering and ties retained. */
export function memoraxParetoFrontier<T extends MemoraXParetoPoint>(points: readonly T[]): T[] {
  const names = new Set<string>();
  for (const point of points) {
    nonblank(point.name, "Pareto point name");
    if (names.has(point.name)) throw new Error(`Duplicate Pareto point: ${point.name}`);
    if (!Number.isFinite(point.serializedTokens) || point.serializedTokens < 0 || !scoreInRange(point.qaScore)) {
      throw new RangeError(`Invalid token/QA measurement for ${point.name}`);
    }
    names.add(point.name);
  }
  return points.filter(a => !points.some(b =>
    b.serializedTokens <= a.serializedTokens && b.qaScore >= a.qaScore &&
    (b.serializedTokens < a.serializedTokens || b.qaScore > a.qaScore)
  )).sort((a, b) => a.serializedTokens - b.serializedTokens || b.qaScore - a.qaScore || compareText(a.name, b.name));
}

const EMPTY_MEMORY = "[]";
const EXPLICIT_ABSTENTION = /^[ \t\r\n]*\[[ \t\r\n]*\][ \t\r\n]*$/;
type Outcome = { kind: "abstain" } | { kind: "answer"; answer: string };
type Serialized = { kind: "abstain" | "writes"; text: string } | { kind: "invalid" };

function serializeWrite(raw: string, currentTurn: string): Serialized {
  // Bare [] is a supported abstention; an empty string or an array of unvalidated writes isn't.
  if (EXPLICIT_ABSTENTION.test(raw)) return { kind: "abstain", text: EMPTY_MEMORY };
  const parsed = parseGroundedWriteResponse(raw, currentTurn);
  if (parsed.kind === "abstain") return { kind: "abstain", text: EMPTY_MEMORY };
  if (parsed.kind === "invalid" || parsed.rejections.length > 0) return { kind: "invalid" };
  return { kind: "writes", text: JSON.stringify(parsed.writes.map(groundedWriteToMemoryWriteInput)) };
}

async function answer(answerer: MemoraXAnswerer, question: string, serializedMemory: string): Promise<Outcome> {
  const raw = await answerer.answer({ question, serializedMemory });
  nonblank(raw, "Downstream answer");
  return EXPLICIT_ABSTENTION.test(raw) ? { kind: "abstain" } : { kind: "answer", answer: raw.trim() };
}

async function judgeAnswer(
  judge: MemoraXJudge,
  task: Extract<MemoraXCase, { expected: "answer" }>,
  outcome: Outcome,
): Promise<number> {
  if (outcome.kind === "abstain") return 0;
  const score = await judge.score({ question: task.question, reference: task.reference, answer: outcome.answer });
  if (!scoreInRange(score)) throw new RangeError(`Invalid QA score for ${task.id} from ${judge.name}`);
  return score;
}

export interface MemoraXControl {
  readonly caseId: string;
  readonly wave: MemoraXWave;
  readonly domain: MemoraXDomain;
  readonly judge: MemoraXParticipant;
  readonly emptyQaScore: number;
  readonly independentOfMemory: boolean;
}

async function checkEmptyMemory(
  task: Extract<MemoraXCase, { expected: "answer" }>,
  answerer: MemoraXAnswerer,
  judge: MemoraXJudge,
  threshold: number,
): Promise<MemoraXControl> {
  const emptyQaScore = await judgeAnswer(judge, task, await answer(answerer, task.question, EMPTY_MEMORY));
  return {
    caseId: task.id, wave: task.wave, domain: task.domain,
    judge: { name: judge.name, family: judge.family }, emptyQaScore,
    independentOfMemory: emptyQaScore >= threshold,
  };
}

export interface MemoraXCaseResult {
  readonly caseId: string;
  readonly wave: MemoraXWave;
  readonly domain: MemoraXDomain;
  readonly expected: MemoraXCase["expected"];
  readonly write: Serialized["kind"];
  readonly serializedTokens: number | null;
  readonly qaScore: number | null;
  readonly downstreamAbstained: boolean | null;
}

export interface MemoraXEvalSlice {
  readonly qaCases: number;
  readonly leakedCases: number;
  readonly omissionCases: number;
  readonly invalidWrites: number;
  readonly qaScore: number | null;
  readonly meanQaSerializedTokens: number | null;
  readonly writerOmissionRate: number | null;
  readonly downstreamOmissionRate: number | null;
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function summarize(results: readonly MemoraXCaseResult[], leakedCases: number): MemoraXEvalSlice {
  const qa = results.filter(r => r.expected === "answer");
  const omission = results.filter(r => r.expected === "abstain");
  return {
    qaCases: qa.length, leakedCases, omissionCases: omission.length,
    invalidWrites: results.filter(r => r.write === "invalid").length,
    qaScore: mean(qa.map(r => r.qaScore ?? 0)),
    meanQaSerializedTokens: qa.some(r => r.serializedTokens === null)
      ? null : mean(qa.map(r => r.serializedTokens!)),
    writerOmissionRate: mean(omission.map(r => Number(r.write === "abstain"))),
    downstreamOmissionRate: mean(omission.map(r => Number(r.downstreamAbstained === true))),
  };
}

async function evaluateWrite(
  task: MemoraXCase,
  writer: MemoraXWriter,
  answerer: MemoraXAnswerer,
  countTokens: MemoraXEvalOptions["countSerializedTokens"],
  judge: MemoraXJudge | undefined,
): Promise<MemoraXCaseResult> {
  const common = { caseId: task.id, wave: task.wave, domain: task.domain, expected: task.expected };
  const currentTurn = neutralizeFences(task.currentTurn);
  const priorTurns = (task.priorTurns ?? []).map(neutralizeFences);
  const raw = await writer.write({ currentTurn, priorTurns });
  const memory = serializeWrite(raw, currentTurn);
  if (memory.kind === "invalid") {
    return { ...common, write: "invalid", serializedTokens: null, qaScore: null, downstreamAbstained: null };
  }
  const serializedTokens = countTokens(memory.text);
  if (!Number.isSafeInteger(serializedTokens) || serializedTokens < 0) {
    throw new RangeError(`Invalid serialized token count for ${task.id}`);
  }
  if (task.expected === "answer" && memory.kind === "abstain") {
    // Do not give an empty writer another stochastic chance to answer from priors.
    return { ...common, write: "abstain", serializedTokens, qaScore: 0, downstreamAbstained: null };
  }
  const outcome = await answer(answerer, task.question, memory.text);
  const qaScore = task.expected === "answer" ? await judgeAnswer(judge!, task, outcome) : null;
  return {
    ...common, write: memory.kind, serializedTokens, qaScore,
    downstreamAbstained: outcome.kind === "abstain",
  };
}

export interface MemoraXEvalReport {
  readonly schema: typeof MEMORAX_EVAL_SCHEMA;
  readonly answerer: MemoraXParticipant;
  readonly leakThreshold: number;
  readonly controls: readonly MemoraXControl[];
  readonly writers: readonly (MemoraXParticipant & {
    readonly overall: MemoraXEvalSlice;
    readonly byWave: Readonly<Record<MemoraXWave, MemoraXEvalSlice>>;
    readonly cases: readonly MemoraXCaseResult[];
  })[];
  readonly frontier: readonly MemoraXParetoPoint[];
}

/** Run all arms with one frozen downstream. Adapter failures abort rather than change denominators. */
export async function runMemoraXEval(options: MemoraXEvalOptions): Promise<MemoraXEvalReport> {
  const { answerer, writers, cases, judges, countSerializedTokens } = options;
  const leakThreshold = options.leakThreshold ?? 1;
  if (!scoreInRange(leakThreshold) || leakThreshold <= 0) throw new RangeError("leakThreshold must be in (0, 1]");
  if (!cases.length || !writers.length) throw new Error("MemoraX evaluation requires cases and writers");
  uniqueNames(writers, "writer");
  uniqueNames([answerer], "answerer");
  const ids = new Set<string>();
  for (const task of cases) {
    nonblank(task.id, "Case ID");
    nonblank(task.question, "Question");
    nonblank(task.currentTurn, "Current turn");
    if (ids.has(task.id)) throw new Error(`Duplicate MemoraX case: ${task.id}`);
    if (!MEMORAX_WAVES.includes(task.wave)) throw new RangeError(`Unknown MemoraX wave: ${task.wave}`);
    routeMemoraXDomain(task.domain);
    if (task.expected === "answer") nonblank(task.reference, "Reference answer");
    else if (task.expected !== "abstain") throw new Error(`Invalid expected outcome for a MemoraX case (want "answer" or "abstain")`);
    ids.add(task.id);
  }
  const qa = cases.filter((task): task is Extract<MemoraXCase, { expected: "answer" }> => task.expected === "answer");
  const judgeByCase = new Map<string, MemoraXJudge>();
  if (qa.length) {
    const sorted = [...qa].sort((a, b) => compareText(a.id, b.id));
    const rotation = selectMemoraXJudges(judges, [answerer.family, ...writers.map(w => w.family)], sorted.length);
    sorted.forEach((task, i) => judgeByCase.set(task.id, rotation[i]));
  }
  const controls = new Map<string, MemoraXControl>();
  for (const task of qa) {
    controls.set(task.id, await checkEmptyMemory(task, answerer, judgeByCase.get(task.id)!, leakThreshold));
  }
  const leaked = [...controls.values()].filter(c => c.independentOfMemory);
  const results: MemoraXEvalReport["writers"][number][] = [];
  const points: MemoraXParetoPoint[] = [];
  for (const writer of writers) {
    const outcomes: MemoraXCaseResult[] = [];
    for (const task of cases) {
      if (controls.get(task.id)?.independentOfMemory) continue;
      outcomes.push(await evaluateWrite(task, writer, answerer, countSerializedTokens, judgeByCase.get(task.id)));
    }
    const overall = summarize(outcomes, leaked.length);
    // SAFETY: the keys come from MEMORAX_WAVES, whose union is exactly MemoraXWave.
    const byWave = Object.fromEntries(MEMORAX_WAVES.map(wave => [wave,
      summarize(outcomes.filter(r => r.wave === wave), leaked.filter(c => c.wave === wave).length),
    ])) as Record<MemoraXWave, MemoraXEvalSlice>;
    results.push({ name: writer.name, family: writer.family, overall, byWave, cases: outcomes });
    if (overall.qaScore !== null && overall.meanQaSerializedTokens !== null) {
      points.push({ name: writer.name, qaScore: overall.qaScore, serializedTokens: overall.meanQaSerializedTokens });
    }
  }
  return {
    schema: MEMORAX_EVAL_SCHEMA, answerer: { name: answerer.name, family: answerer.family },
    leakThreshold, controls: [...controls.values()], writers: results, frontier: memoraxParetoFrontier(points),
  };
}
