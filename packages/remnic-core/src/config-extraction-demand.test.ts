// COS-825: extraction-demand config parsing — oversize skip flags and hourly
// summary cadence. Defaults must preserve pre-COS-825 behavior exactly.
import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";

const BASE = { memoryDir: "/tmp/remnic-extraction-demand-test" };

test("extraction demand config: defaults preserve pre-COS-825 behavior", () => {
  const config = parseConfig(BASE);
  assert.equal(config.extractionOversizeSkipEnabled, false);
  assert.equal(config.extractionOversizeMaxChars, 6000);
  assert.equal(config.extractionOversizeSampleRate, 0);
  assert.equal(config.hourlySummaryIntervalHours, 1);
});

test("extraction demand config: explicit values parse", () => {
  const config = parseConfig({
    ...BASE,
    extractionOversizeSkipEnabled: true,
    extractionOversizeMaxChars: 8000,
    extractionOversizeSampleRate: 0.25,
    hourlySummaryIntervalHours: 4,
  });
  assert.equal(config.extractionOversizeSkipEnabled, true);
  assert.equal(config.extractionOversizeMaxChars, 8000);
  assert.equal(config.extractionOversizeSampleRate, 0.25);
  assert.equal(config.hourlySummaryIntervalHours, 4);
});

test("extraction demand config: sample rate must be a number in [0, 1]", () => {
  assert.throws(
    () => parseConfig({ ...BASE, extractionOversizeSampleRate: 1.5 }),
    /extractionOversizeSampleRate/,
  );
  assert.throws(
    () => parseConfig({ ...BASE, extractionOversizeSampleRate: -0.1 }),
    /extractionOversizeSampleRate/,
  );
  assert.throws(
    () => parseConfig({ ...BASE, extractionOversizeSampleRate: "half" }),
    /extractionOversizeSampleRate/,
  );
});

test("extraction demand config: interval hours must be an integer in [1, 168]", () => {
  assert.throws(
    () => parseConfig({ ...BASE, hourlySummaryIntervalHours: 0 }),
    /hourlySummaryIntervalHours/,
  );
  assert.throws(
    () => parseConfig({ ...BASE, hourlySummaryIntervalHours: 1.5 }),
    /hourlySummaryIntervalHours/,
  );
  assert.throws(
    () => parseConfig({ ...BASE, hourlySummaryIntervalHours: 169 }),
    /hourlySummaryIntervalHours/,
  );
  assert.equal(parseConfig({ ...BASE, hourlySummaryIntervalHours: 168 }).hourlySummaryIntervalHours, 168);
});

test("extraction demand config: oversize max chars must be a positive integer", () => {
  assert.throws(
    () => parseConfig({ ...BASE, extractionOversizeMaxChars: 0 }),
    /extractionOversizeMaxChars/,
  );
  assert.throws(
    () => parseConfig({ ...BASE, extractionOversizeMaxChars: "big" }),
    /extractionOversizeMaxChars/,
  );
});

test("extraction demand config: relocated hourly summary keys still parse", () => {
  const config = parseConfig({
    ...BASE,
    hourlySummariesExtendedEnabled: true,
    hourlySummariesIncludeToolStats: true,
    hourlySummariesIncludeSystemMessages: true,
    hourlySummariesMaxTurnsPerRun: 50,
  });
  assert.equal(config.hourlySummariesExtendedEnabled, true);
  assert.equal(config.hourlySummariesIncludeToolStats, true);
  assert.equal(config.hourlySummariesIncludeSystemMessages, true);
  assert.equal(config.hourlySummariesMaxTurnsPerRun, 50);
});
