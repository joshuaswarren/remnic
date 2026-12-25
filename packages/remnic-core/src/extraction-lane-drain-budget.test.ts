import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { ExtractionEngine } from "./extraction.js";
import { Orchestrator } from "./orchestrator.js";
import type { PluginConfig } from "./types.js";

/**
 * The trigger drain chunks a buffered window to the budget the extractor
 * will apply. Both must be sized for the model extraction is actually sent
 * to: with a dedicated extraction lane on a smaller-window model, a drain
 * budget taken from the shared model leaves a window unchunked and the
 * extractor then truncates it.
 */

const SHARED_MODEL = "shared-large-window";
const LANE_MODEL = "lane-small-window";
const LANE_BUDGET_CHARS = 3_000;
const LONG_TURN = "The backups live on the NAS in the garage. ".repeat(400);

/** The private budget seam, read through the shape the drain calls it by. */
interface BudgetSeam {
  extractionWindowBudgetChars(): number;
}

function budgetFor(config: PluginConfig): number {
  // The house test-double pattern: the prototype without the constructor,
  // given only the two fields the seam reads.
  const seam: BudgetSeam = Object.create(Orchestrator.prototype);
  Object.assign(seam, {
    config,
    modelRegistry: {
      calculateContextSizes: (modelId: string) => ({
        maxInputChars: modelId === LANE_MODEL ? LANE_BUDGET_CHARS : 500_000,
      }),
    },
  });
  return seam.extractionWindowBudgetChars();
}

/** Runs one extraction against a stub model: how long its prompt was, and which models it was sized for. */
async function extractOnce(config: PluginConfig): Promise<{ promptChars: number; sizedFor: string[] }> {
  const sizedFor = new Set<string>();
  let promptChars = 0;
  const engine = new ExtractionEngine(config);
  const modelRegistry = {
    calculateContextSizes: (modelId: string) => {
      sizedFor.add(modelId);
      const maxInputChars = modelId === LANE_MODEL ? LANE_BUDGET_CHARS : 500_000;
      return { maxInputChars, maxOutputTokens: 1_000, description: "fixture" };
    },
  };
  const localLlm = {
    chatCompletion: async (messages: Array<{ content: string }>) => {
      promptChars = messages.reduce((sum, message) => sum + message.content.length, 0);
      return { content: JSON.stringify({ facts: [], entities: [], profileUpdates: [], questions: [] }) };
    },
  };
  assert.equal(Reflect.set(engine, "modelRegistry", modelRegistry), true);
  assert.equal(Reflect.set(engine, "localLlm", localLlm), true);
  await engine.extract([{ role: "user", content: LONG_TURN, timestamp: "2026-10-30T01:00:00.000Z" }]);
  return { promptChars, sizedFor: [...sizedFor] };
}

function createConfig(laneEnabled: boolean): PluginConfig {
  return parseConfig({
    memoryDir: "/tmp/remnic-extraction-lane-drain-budget-test",
    localLlmEnabled: true,
    localLlmModel: SHARED_MODEL,
    localLlmExtractionLaneEnabled: laneEnabled,
    localLlmExtractionModel: LANE_MODEL,
  });
}

test("the drain budget is sized for the extraction lane's model when the lane is on", () => {
  assert.equal(budgetFor(createConfig(true)), LANE_BUDGET_CHARS);
});

test("the extractor sizes its own prompt for the model the request is sent to", async () => {
  const lane = await extractOnce(createConfig(true));
  const shared = await extractOnce(createConfig(false));
  assert.deepEqual(lane.sizedFor, [LANE_MODEL]);
  assert.deepEqual(shared.sizedFor, [SHARED_MODEL]);
  assert.ok(shared.promptChars >= LONG_TURN.length, `the shared model gets the whole turn: ${shared.promptChars}`);
  assert.ok(lane.promptChars < LONG_TURN.length, `the lane prompt is cut to its own window: ${lane.promptChars}`);
});

test("the drain budget keeps the shared model while the lane is off", () => {
  const config = createConfig(false);
  assert.equal(budgetFor(config), config.extractionCallMaxChars);
  assert.ok(config.extractionCallMaxChars > LANE_BUDGET_CHARS);
});
