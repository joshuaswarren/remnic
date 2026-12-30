/**
 * Runs whole recall on a store that holds both versions of each fact in pairs.json,
 * and counts which versions reach the answer. run.sh runs it. stdout repeats exactly.
 *
 * The first version is 60 days old and the changed one is a day old. Search is the
 * built-in Orama keyword index, so this needs no network, model or key.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseConfig } from "../../../packages/remnic-core/src/config.js";
import { Orchestrator } from "../../../packages/remnic-core/src/orchestrator.js";
import type { PluginConfig } from "../../../packages/remnic-core/src/types.js";

interface Versions {
  id: string;
  older: string;
  newer: string;
}

type MmrSettings = Partial<Pick<PluginConfig, "recallMmrEnabled" | "recallMmrLambda">>;

const DAY_MS = 86_400_000;

/**
 * Dedup has no switch of its own; `recallMmrEnabled` turns off both it and MMR. At
 * lambda 1, MMR only sorts by relevance, so that arm still runs dedup without the
 * diversity penalty.
 */
const ARMS = [
  { arm: "default", settings: {} },
  { arm: "mmr-lambda-1", settings: { recallMmrLambda: 1 } },
  { arm: "mmr-and-dedup-off", settings: { recallMmrEnabled: false } },
] satisfies { arm: string; settings: MmrSettings }[];

const facts: Versions[] = JSON.parse(
  readFileSync(new URL("./pairs.json", import.meta.url), "utf8"),
).map(({ id, claim, changed }: { id: string; claim: string; changed: string }) => ({
  id,
  older: claim,
  newer: changed,
}));

/** Opposing rules, which recall is meant to report under "Contradiction Alerts". */
const rules: Versions = {
  id: "rules",
  older: "Always run the nightly import job with retries enabled",
  newer: "Never run the nightly import job with retries enabled",
};

/** How recall's separate "User Preferences" section words the `editor` pair. */
const editorPreference: Versions = {
  id: "editor",
  older: "The user prefers dark mode for the code editor",
  newer: "The user prefers light mode for the code editor",
};

function open(memoryDir: string, settings: MmrSettings = {}): Orchestrator {
  return new Orchestrator(
    parseConfig({
      memoryDir,
      workspaceDir: memoryDir,
      searchBackend: "orama",
      // Keyword search only, even when the host has an embedding key set.
      embeddingFallbackEnabled: false,
      // The store is never initialized, so each recall waits this long (the minimum) first.
      initGateTimeoutMs: 1_000,
      ...settings,
    }),
  );
}

/** Writes a memory and backdates it, before anything has read or indexed it. */
async function write(orchestrator: Orchestrator, text: string, ageDays: number): Promise<void> {
  const storage = await orchestrator.getStorage("default");
  const { memory } = await storage.writeMemory("fact", text, { source: "teardown" });
  const date = new Date(Date.now() - ageDays * DAY_MS).toISOString();
  const original = await readFile(memory.path, "utf8");
  const backdated = original.replace(/^(created|updated): .*$/gm, `$1: ${date}`);
  if (backdated === original) throw new Error(`could not backdate ${memory.path}`);
  await writeFile(memory.path, backdated);
}

/** Builds a store holding both versions of each entry, then calls `use` once per arm. */
async function withStore(
  entries: readonly Versions[],
  use: (arm: string, orchestrator: Orchestrator) => Promise<void>,
): Promise<void> {
  const memoryDir = await mkdtemp(path.join(os.tmpdir(), "teardown-claim-dedup-"));
  try {
    const writer = open(memoryDir);
    for (const { older, newer } of entries) {
      await write(writer, older, 60);
      await write(writer, newer, 1);
    }
    await writer.destroy();
    for (const { arm, settings } of ARMS) {
      const orchestrator = open(memoryDir, settings);
      if (!(await orchestrator.qmd.probe())) throw new Error("the Orama index is not available");
      await orchestrator.qmd.update();
      await use(arm, orchestrator);
      await orchestrator.destroy();
    }
  } finally {
    await rm(memoryDir, { recursive: true, force: true });
  }
}

function shown(answer: string, { older, newer }: Versions): string {
  const [hasOlder, hasNewer] = [answer.includes(older), answer.includes(newer)];
  if (hasOlder && hasNewer) return "both";
  if (hasOlder) return "older-only";
  return hasNewer ? "newer-only" : "neither";
}

await withStore(facts, async (arm, orchestrator) => {
  for (const asks of ["older", "newer"] as const) {
    const outcomes = await Promise.all(
      facts.map(async (fact) => {
        const question = `Is this still true? ${fact[asks]}`;
        const answer = await orchestrator.recall(question, `${asks}-${fact.id}`);
        return { id: fact.id, answer, outcome: shown(answer, fact) };
      }),
    );
    const kinds = ["older-only", "newer-only", "both", "neither"].map(
      (kind) => `${kind}=${outcomes.filter(({ outcome }) => outcome === kind).length}`,
    );
    console.log(`recall ${arm} question-quotes=${asks} ${kinds.join(" ")}`);
    for (const { id, answer, outcome } of outcomes) {
      if (outcome !== "both" && outcome !== `${asks}-only`) {
        console.log(`recall ${arm} question-quotes=${asks} exception ${id}=${outcome}`);
      }
      if (id === editorPreference.id) {
        const preferences = shown(answer, editorPreference);
        console.log(`recall ${arm} question-quotes=${asks} preferences-section ${id}=${preferences}`);
      }
    }
  }
});

await withStore([rules], async (arm, orchestrator) => {
  const answer = await orchestrator.recall("Should I run the nightly import job with retries?", "rules");
  const alert = answer.includes("## Contradiction Alerts") ? "yes" : "no";
  console.log(`alert ${arm} rules-shown=${shown(answer, rules)} contradiction-alert=${alert}`);
});
