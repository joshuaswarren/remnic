import { parseArgs } from "node:util";
import type { ProviderFactoryConfig } from "../../../providers/types.js";
import { MAX_TASKS_PER_SUITE } from "./tasks.js";

const PROVIDERS = ["openai", "anthropic", "ollama", "litellm", "local-llm", "codex-cli", "claude-cli"] as const;

const API_KEY_ENV = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  ollama: "OLLAMA_API_KEY",
  litellm: "LITELLM_API_KEY",
  "local-llm": null,
  "codex-cli": null,
  "claude-cli": null,
} satisfies Record<ProviderFactoryConfig["provider"], string | null>;

export const USAGE = `Usage: npm run bench:scaffolding-ablation -- --dry-run [options]
       npm run bench:scaffolding-ablation -- --provider <id> --model <id> [options]

Compares an agent with no scaffolding against Remnic memory and codegraph tools on
paired tasks, then recommends which components to keep, gate or prune.

  --dry-run              Run the real recall and codegraph tools but call no model
  --provider <id>        ${PROVIDERS.join(", ")}
  --model <id>           Model to test
  --base-url <url>       Provider endpoint (required for local-llm)
  --tasks-per-suite <n>  1-${MAX_TASKS_PER_SUITE}, default 8 (there are 4 suites)
  --trials <n>           Repeats of each task in each arm, default 1
  --seed <n>             Fixture and run-order seed, default 1
  --margin <x>           Largest accuracy gain worth giving up when pruning, default 0.1
  --call-timeout-s <n>   Give up on a model call after this long, retries included, default 600
  --auto-prune           Remove one component at a time and check each removal on new model calls,
                         until no more can go. Adds up to 20 calls per task and trial to the usual 9.
                         Changes only the benchmark's own stack, never your Remnic configuration
  --out <file>           Also write the full report, with every sample, to a new file
  --help                 Show this text

API keys are read from ${Object.values(API_KEY_ENV).filter((name) => name !== null).join(", ")}.
`;

export interface CliOptions {
  provider: ProviderFactoryConfig | null;
  tasksPerSuite: number;
  trials: number;
  seed: number;
  margin: number;
  callTimeoutMs: number;
  autoPrune: boolean;
  out?: string;
}

function integer(flag: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`--${flag} must be an integer from ${min} to ${max}; got "${raw}"`);
  }
  return value;
}

/** Throws on anything it does not understand. Returns null for --help. */
export function parseCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv): CliOptions | null {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      "dry-run": { type: "boolean", default: false },
      provider: { type: "string" },
      model: { type: "string" },
      "base-url": { type: "string" },
      "tasks-per-suite": { type: "string", default: "8" },
      trials: { type: "string", default: "1" },
      seed: { type: "string", default: "1" },
      margin: { type: "string", default: "0.1" },
      "call-timeout-s": { type: "string", default: "600" },
      "auto-prune": { type: "boolean", default: false },
      out: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return null;

  const margin = Number(values.margin);
  if (values.margin.trim() === "" || !(margin > 0 && margin < 1)) {
    throw new Error(`--margin must be a number between 0 and 1; got "${values.margin}"`);
  }
  if (values.out?.trim() === "") throw new Error("--out needs a file path");
  const options = {
    tasksPerSuite: integer("tasks-per-suite", values["tasks-per-suite"], 1, MAX_TASKS_PER_SUITE),
    trials: integer("trials", values.trials, 1, 100),
    seed: integer("seed", values.seed, 0, 0xffffffff),
    margin,
    callTimeoutMs: integer("call-timeout-s", values["call-timeout-s"], 1, 86_400) * 1000,
    autoPrune: values["auto-prune"],
    out: values.out,
  };

  const { model, "base-url": baseUrl } = values;
  if (values["dry-run"]) {
    if ([values.provider, model, baseUrl].some((value) => value !== undefined)) {
      throw new Error("--dry-run calls no model, so it cannot be combined with --provider, --model or --base-url");
    }
    if (values["auto-prune"]) throw new Error("--auto-prune judges accuracy, so it needs a model and cannot be combined with --dry-run");
    return { ...options, provider: null };
  }
  const provider = PROVIDERS.find((id) => id === values.provider);
  if (!provider) throw new Error(`--provider must be one of ${PROVIDERS.join(", ")} (or use --dry-run); got "${values.provider ?? ""}"`);
  if (!model?.trim()) throw new Error("--model is required unless --dry-run is set");
  if (provider === "local-llm") {
    if (!baseUrl?.trim()) throw new Error("--base-url is required for local-llm");
    return { ...options, provider: { provider, model, baseUrl } };
  }
  const keyName = API_KEY_ENV[provider];
  return { ...options, provider: { provider, model, baseUrl, apiKey: keyName ? env[keyName] : undefined } };
}
