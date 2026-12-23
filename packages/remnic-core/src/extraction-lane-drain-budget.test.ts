import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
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

test("the drain budget keeps the shared model while the lane is off", () => {
  const config = createConfig(false);
  assert.equal(budgetFor(config), config.extractionCallMaxChars);
  assert.ok(config.extractionCallMaxChars > LANE_BUDGET_CHARS);
});
