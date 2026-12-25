import assert from "node:assert/strict";
import test from "node:test";

import { parseConfig } from "./config.js";
import { DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY, parseExtractionLaneConfig } from "./config-extraction-lane.js";

test("the extraction lane is off by default and its keys are inert", () => {
  assert.deepEqual(parseExtractionLaneConfig({}), {
    localLlmExtractionLaneEnabled: false,
    localLlmExtractionUrl: undefined,
    localLlmExtractionModel: undefined,
    localLlmExtractionMaxConcurrency: DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY,
  });
  const config = parseConfig({ memoryDir: "/tmp/remnic-extraction-lane-config-test" });
  assert.equal(config.localLlmExtractionLaneEnabled, false);
  assert.equal(config.localLlmExtractionUrl, undefined);
  assert.equal(config.localLlmExtractionModel, undefined);
  assert.equal(config.localLlmExtractionMaxConcurrency, 2);
  assert.equal("localLlmLane" in config, false, "the lane marker is never produced by parseConfig");
});

test("parseConfig carries a configured extraction lane", () => {
  const config = parseConfig({
    memoryDir: "/tmp/remnic-extraction-lane-config-test",
    localLlmExtractionLaneEnabled: true,
    localLlmExtractionUrl: " http://127.0.0.1:4010/v1 ",
    localLlmExtractionModel: " extraction-lane-model ",
    localLlmExtractionMaxConcurrency: 3,
  });
  assert.equal(config.localLlmExtractionLaneEnabled, true);
  assert.equal(config.localLlmExtractionUrl, "http://127.0.0.1:4010/v1");
  assert.equal(config.localLlmExtractionModel, "extraction-lane-model");
  assert.equal(config.localLlmExtractionMaxConcurrency, 3);
});

test("only a literal true turns the lane on", () => {
  for (const value of ["true", 1, "yes", null, undefined, false]) {
    assert.equal(parseExtractionLaneConfig({ localLlmExtractionLaneEnabled: value }).localLlmExtractionLaneEnabled, false);
  }
  assert.equal(parseExtractionLaneConfig({ localLlmExtractionLaneEnabled: true }).localLlmExtractionLaneEnabled, true);
});

test("blank lane URL and model fall back to the shared route", () => {
  const parsed = parseExtractionLaneConfig({ localLlmExtractionUrl: "  ", localLlmExtractionModel: "" });
  assert.equal(parsed.localLlmExtractionUrl, undefined);
  assert.equal(parsed.localLlmExtractionModel, undefined);
  const nulls = parseExtractionLaneConfig({ localLlmExtractionUrl: null, localLlmExtractionModel: null });
  assert.equal(nulls.localLlmExtractionUrl, undefined);
  assert.equal(nulls.localLlmExtractionModel, undefined);
});

test("an invalid lane URL is rejected, not silently replaced", () => {
  for (const url of ["127.0.0.1:4010", "ftp://127.0.0.1/v1", "file:///tmp/socket", "not a url"]) {
    assert.throws(
      () => parseExtractionLaneConfig({ localLlmExtractionUrl: url }),
      /localLlmExtractionUrl must be an absolute http:\/\/ or https:\/\/ URL/,
      url,
    );
  }
  assert.throws(() => parseExtractionLaneConfig({ localLlmExtractionUrl: 4010 }), /localLlmExtractionUrl must be a string/);
  assert.throws(() => parseExtractionLaneConfig({ localLlmExtractionModel: ["m"] }), /localLlmExtractionModel must be a string/);
  assert.equal(
    parseExtractionLaneConfig({ localLlmExtractionUrl: "https://llm.example.test/v1" }).localLlmExtractionUrl,
    "https://llm.example.test/v1",
  );
});

test("lane concurrency accepts 0 (unlimited) and rejects everything that is not a whole count", () => {
  assert.equal(parseExtractionLaneConfig({ localLlmExtractionMaxConcurrency: 0 }).localLlmExtractionMaxConcurrency, 0);
  assert.equal(parseExtractionLaneConfig({ localLlmExtractionMaxConcurrency: 8 }).localLlmExtractionMaxConcurrency, 8);
  assert.equal(
    parseExtractionLaneConfig({ localLlmExtractionMaxConcurrency: null }).localLlmExtractionMaxConcurrency,
    DEFAULT_EXTRACTION_LANE_MAX_CONCURRENCY,
  );
  for (const value of [-1, 1.5, "2", Number.NaN, Number.POSITIVE_INFINITY, true]) {
    assert.throws(
      () => parseExtractionLaneConfig({ localLlmExtractionMaxConcurrency: value }),
      /localLlmExtractionMaxConcurrency must be an integer of 0 \(unlimited\) or more/,
      String(value),
    );
  }
});
