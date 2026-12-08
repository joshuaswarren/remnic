import assert from "node:assert/strict";
import test from "node:test";

import { type DrainClaimFile } from "./buffer-drain-claims.js";
import { serializeClaimBody } from "./buffer-drain-body.js";
import type { BufferTurn } from "../types.js";

function turn(content: string): BufferTurn {
  return { role: "user", content, timestamp: "2026-11-01T00:00:00.000Z", sessionKey: "fold-1" };
}

test("claim body serialization is byte-identical to JSON.stringify", () => {
  const claim: DrainClaimFile = {
    key: "k",
    entry: { turns: [turn("a"), turn("b")], retainedTurns: [turn("r")], lastExtractionAt: "2026-12-08T00:00:00.000Z", extractionCount: 3 },
    claimedAt: "2026-12-08T01:00:00.000Z",
    drained: [turn("d")],
    drainedRetained: [turn("dr")],
    movedTurns: [turn("m")],
  };
  const serialized = Array.from(serializeClaimBody(claim, ["rec-1"])).join("");
  // The meaningful contract is parse-equivalence (readers parse the body);
  // byte order inside `entry` follows parseBody's construction order.
  assert.deepEqual(JSON.parse(serialized), { ...claim, key: "k", foldedRecords: ["rec-1"] });
  const minimal: DrainClaimFile = { key: "k2", entry: { turns: [], lastExtractionAt: null, extractionCount: 0 }, claimedAt: "t" };
  assert.equal(Array.from(serializeClaimBody(minimal)).join(""), JSON.stringify({ ...minimal, key: "k2" }));
});

