import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { formatProjectionAge, readProjectionRebuiltAt } from "./maintenance/projection-support.js";
import { parseTimelineRows } from "./memory-projection-store.js";

type TimelineRowFields = {
  event_id: string;
  memory_id: string;
  event_type: string;
  timestamp: string;
  actor: string;
  reason_code: string;
  rule_version: string;
  related_memory_ids_json: string;
  before_json: string;
  after_json: string;
  correlation_id: string;
};

function row(over: Partial<TimelineRowFields> = {}): TimelineRowFields {
  return {
    event_id: "evt-1",
    memory_id: "m-1",
    event_type: "created",
    timestamp: "2026-12-24T00:00:00Z",
    actor: "ingest",
    reason_code: "ingested",
    rule_version: "1",
    related_memory_ids_json: '["m-2","m-3"]',
    before_json: '{"status":"active"}',
    after_json: '{"status":"archived"}',
    correlation_id: "corr-9",
    ...over,
  };
}

test("a timeline row parses into an event with its json columns decoded", () => {
  const [event] = parseTimelineRows([row()]);
  assert.equal(event.eventId, "evt-1");
  assert.equal(event.memoryId, "m-1");
  assert.equal(event.eventType, "created");
  assert.deepEqual(event.relatedMemoryIds, ["m-2", "m-3"]);
  assert.deepEqual(event.before, { status: "active" });
  assert.deepEqual(event.after, { status: "archived" });
  assert.equal(event.reasonCode, "ingested");
  assert.equal(event.correlationId, "corr-9");
});

test("a row without a required string is left out, the rest still parse", () => {
  const events = parseTimelineRows([
    { ...row(), timestamp: 12345 }, // a number is not a timestamp
    { ...row(), event_id: undefined },
    { ...row(), actor: null },
    row({ rule_version: "" }), // required, and the empty string still counts as a string, so this row stays
    row({ event_id: "evt-2" }),
  ]);
  assert.deepEqual(
    events.map((event) => event.eventId),
    ["evt-1", "evt-2"] // the three malformed rows are gone; the kept ones keep their own ids
  );
});

test("malformed and empty json columns fall back to nothing", () => {
  const [event] = parseTimelineRows([
    { ...row({ related_memory_ids_json: "not json", before_json: "", after_json: '{"deep":true}' }), correlation_id: 7 },
  ]);
  assert.deepEqual(event.relatedMemoryIds, []);
  assert.equal(event.before, undefined);
  assert.deepEqual(event.after, { deep: true });
  assert.equal(event.correlationId, undefined); // a number is not a correlation id

  const [nonArray] = parseTimelineRows([row({ related_memory_ids_json: '{"not":"an array"}' })]);
  assert.deepEqual(nonArray.relatedMemoryIds, []);
  const [mixed] = parseTimelineRows([row({ related_memory_ids_json: '["m-2",7,"m-3"]' })]);
  assert.deepEqual(mixed.relatedMemoryIds, ["m-2", "m-3"]); // non-string entries drop, strings stay
});

test("the parser keeps the order the query gave and adds none of its own", () => {
  const events = parseTimelineRows([row({ event_id: "newest" }), row({ event_id: "oldest" })]);
  assert.deepEqual(
    events.map((event) => event.eventId),
    ["newest", "oldest"]
  );
});

test("a projection that was never built reads as never rebuilt", () => {
  const dir = mkdtempSync(join(tmpdir(), "projection-absent-"));
  assert.equal(readProjectionRebuiltAt(dir), null);
  assert.match(formatProjectionAge(readProjectionRebuiltAt(dir)), /never rebuilt/);
});

test("the age line names the minutes, the hours, or the raw value it could not parse", () => {
  assert.equal(formatProjectionAge(null), "projection never rebuilt");
  assert.match(formatProjectionAge(new Date(Date.now() - 5 * 60_000).toISOString()), /projection 5m stale/);
  assert.match(formatProjectionAge(new Date(Date.now() - 90 * 60_000).toISOString()), /projection 90m stale/);
  assert.match(formatProjectionAge(new Date(Date.now() - 3 * 3600_000).toISOString()), /projection 3h stale/);
  assert.equal(formatProjectionAge("not a date"), "projection rebuiltAt=not a date");
});
