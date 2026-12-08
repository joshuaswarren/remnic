// COS-825: extraction-demand config parsing — oversize skip flags and hourly
// summary cadence. Defaults must preserve pre-COS-825 behavior exactly.
import assert from "node:assert/strict";
import test from "node:test";

import { summariesRecallLookbackHours } from "./config-extraction-demand.js";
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
  assert.throws(() => parseConfig({ ...BASE, extractionOversizeSampleRate: 1.5 }), /extractionOversizeSampleRate/);
  assert.throws(() => parseConfig({ ...BASE, extractionOversizeSampleRate: -0.1 }), /extractionOversizeSampleRate/);
  assert.throws(() => parseConfig({ ...BASE, extractionOversizeSampleRate: "half" }), /extractionOversizeSampleRate/);
});

test("extraction demand config: interval hours must divide the day for a uniform cron step", () => {
  for (const allowed of [1, 2, 3, 4, 6, 8, 12, 24]) {
    assert.equal(parseConfig({ ...BASE, hourlySummaryIntervalHours: allowed }).hourlySummaryIntervalHours, allowed);
  }
  for (const rejected of [0, 5, 1.5, 48, 168]) {
    assert.throws(
      () => parseConfig({ ...BASE, hourlySummaryIntervalHours: rejected }),
      /hourlySummaryIntervalHours/,
      `interval ${String(rejected)} must be rejected`
    );
  }
});

test("extraction demand config: oversize max chars must be a positive integer", () => {
  assert.throws(() => parseConfig({ ...BASE, extractionOversizeMaxChars: 0 }), /extractionOversizeMaxChars/);
  assert.throws(() => parseConfig({ ...BASE, extractionOversizeMaxChars: "big" }), /extractionOversizeMaxChars/);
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

test("summaries recall lookback extends by the cadence skew", () => {
  // Default cadence 1: exactly the resolved lookback.
  assert.equal(summariesRecallLookbackHours(24, 1), 24);
  assert.equal(summariesRecallLookbackHours(24, undefined), 24);
  // Cadence N stamps summaries with their window START (up to N-1h before
  // the run), so the lookback must extend by that skew.
  assert.equal(summariesRecallLookbackHours(24, 4), 28);
  assert.equal(summariesRecallLookbackHours(24, 24), 48);
  assert.equal(summariesRecallLookbackHours(6, 2), 8);
  // Zero stays disabled at any cadence (review P1).
  assert.equal(summariesRecallLookbackHours(0, 4), 0);
  assert.equal(summariesRecallLookbackHours(0, 24), 0);
  assert.equal(summariesRecallLookbackHours(0, undefined), 0);
});
