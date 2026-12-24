import { createSeededRandom, randomInt, shuffled } from "../../../seeded-random.js";

/**
 * Four suites, so a component is judged where it could help and where it cannot:
 *   memory          the answer is only in a stored memory
 *   code-unseen     the answer is only in the repository, which the prompt does not show
 *   code-in-prompt  same question, but every arm is shown the relevant source files
 *   self-contained  the question holds everything needed, so scaffolding is pure cost
 */
export const SUITES = ["memory", "code-unseen", "code-in-prompt", "self-contained"] as const;
export type SuiteId = (typeof SUITES)[number];

/** Two suites name a symbol, so the largest run gives each symbol tool the 100 different calls a p99 needs. */
export const MAX_TASKS_PER_SUITE = 50;

export interface AblationTask {
  id: string;
  suite: SuiteId;
  question: string;
  gold: string;
  /** The stored fact that answers the question, if one does. */
  fact?: string;
  /** Function the question names. Codegraph symbol tools are only called when it is set. */
  symbol?: string;
  /** Source shown to every arm, including the zero arm. */
  source?: string;
}

export interface AblationFixture {
  tasks: AblationTask[];
  facts: string[];
  files: Map<string, string>;
}

const COLORS = ["Amber", "Cobalt", "Crimson", "Ivory", "Jade", "Slate", "Umber", "Violet"];
const BIRDS = ["Heron", "Falcon", "Osprey", "Plover", "Curlew", "Kestrel", "Linnet", "Dunlin"];
const VERBS = [
  "adjust", "balance", "clamp", "derive", "encode", "filter", "gather", "hoist", "index", "join",
  "limit", "merge", "narrow", "offset", "pack", "queue", "reduce", "scale", "trim", "unwrap",
];
const NOUNS = [
  "Anchor", "Beacon", "Cursor", "Digest", "Envelope", "Frame", "Gutter", "Header", "Interval", "Journal",
  "Kernel", "Ledger", "Margin", "Nonce", "Orbit", "Packet", "Quota", "Region", "Segment", "Token",
];

/** Same seed and size give the same tasks, facts and files. */
export function buildFixture(tasksPerSuite: number, seed: number): AblationFixture {
  if (!Number.isInteger(tasksPerSuite) || tasksPerSuite < 1 || tasksPerSuite > MAX_TASKS_PER_SUITE) {
    throw new Error(`tasks per suite must be an integer from 1 to ${MAX_TASKS_PER_SUITE}; got ${tasksPerSuite}`);
  }
  const rng = createSeededRandom(seed);
  const services = shuffled(rng, COLORS.flatMap((color) => BIRDS.map((bird) => `${color} ${bird}`)));
  const names = shuffled(rng, VERBS.flatMap((verb) => NOUNS.map((noun) => `${verb}${noun}`)));
  const codes = shuffled(rng, Array.from({ length: 9000 }, (_, i) => `KX-${1000 + i}`));
  const tasks: AblationTask[] = [];
  const facts: string[] = [];
  const files = new Map<string, string>();

  for (let i = 0; i < tasksPerSuite; i += 1) {
    const fact = `The ${services[i]} service release code is ${codes[i]}.`;
    facts.push(fact);
    tasks.push({
      id: `memory-${i}`,
      suite: "memory",
      question: `What is the ${services[i]} service release code?`,
      gold: codes[i],
      fact,
    });
  }

  for (const suite of ["code-unseen", "code-in-prompt"] as const) {
    for (let i = 0; i < tasksPerSuite; i += 1) {
      const [target, caller, outer, decoy] = names.splice(0, 4);
      const shown = [
        [`src/${target}.ts`, `export function ${target}(input: number): number {\n  return input * ${randomInt(rng, 2, 9)};\n}\n`],
        [
          `src/${caller}.ts`,
          [
            `import { ${target} } from "./${target}.js";`,
            "",
            `/** Unlike ${target}, this never rescales its input. */`,
            `export function ${decoy}(input: number): number {\n  return input - ${randomInt(rng, 1, 9)};\n}`,
            "",
            `export function ${caller}(input: number): number {\n  return ${target}(input) + ${randomInt(rng, 1, 9)};\n}`,
            "",
            `export function ${outer}(input: number): number {\n  return ${caller}(input) * ${randomInt(rng, 2, 9)};\n}`,
            "",
          ].join("\n"),
        ],
      ];
      for (const [file, body] of shown) files.set(file, body);
      tasks.push({
        id: `${suite}-${i}`,
        suite,
        question: `In this repository exactly one function calls ${target} directly. What is that function's name?`,
        gold: caller,
        symbol: target,
        source: suite === "code-in-prompt" ? shown.map(([file, body]) => `// ${file}\n${body}`).join("\n") : undefined,
      });
    }
  }

  for (let i = 0; i < tasksPerSuite; i += 1) {
    const workers = randomInt(rng, 3, 9);
    const each = randomInt(rng, 3, 9);
    const left = randomInt(rng, 11, 99);
    tasks.push({
      id: `self-contained-${i}`,
      suite: "self-contained",
      question: `A queue holds ${workers * each + left} jobs. ${workers} workers each remove ${each} jobs. How many jobs remain?`,
      gold: String(left),
    });
  }
  return { tasks, facts, files };
}
