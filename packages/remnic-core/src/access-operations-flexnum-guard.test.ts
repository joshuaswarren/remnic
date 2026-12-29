/**
 * Wearables/transcript flexible-number arguments refuse malformed input
 * instead of dropping it to the default.
 *
 * The three ops used to evaluate `days`/`limit` as
 * `typeof v === "number" ? v : typeof v === "string" && Number.isFinite(Number(v)) ? Number(v) : undefined`
 * — a malformed string ("abc", "five") silently became `undefined` and the
 * call ran on the default, a numeric NaN bypassed the string-only finite
 * check, and a non-integer or nonpositive number sailed through where every
 * bounded sibling op (`who_knows`, `promotion_candidates`) refuses with a
 * named input error. The ops now share `optPosInt`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { getOperation, type BoundOperation } from "./access-boundary.js";
import { EngramAccessInputError, type EngramAccessService } from "./access-service.js";
import { tokenCapabilityStore } from "./access-token-capabilities.js";
import "./access-operations-batch.js";

function makeService(handlers: Partial<EngramAccessService>): EngramAccessService {
  // SAFETY: the operations under test dispatch only through the handlers supplied here.
  return handlers as EngramAccessService;
}

function mustBeRegistered(name: Parameters<typeof getOperation>[0]): BoundOperation {
  const op = getOperation(name);
  assert.ok(op, `${name} must be registered`);
  return op;
}

const FULL_ACCESS = {
  version: 1 as const,
  namespaces: ["default"],
  ops: ["wearables_sync", "transcript_search", "transcript_memories"],
};

async function runOp(op: BoundOperation, input: Record<string, string | number | boolean | string[] | null | undefined>, service: EngramAccessService) {
  return tokenCapabilityStore.run(FULL_ACCESS, () => op.run(input, { service }));
}

test("transcript_search refuses a malformed limit instead of falling back to the default", async () => {
  let calls = 0;
  const service = makeService({
    wearablesTranscriptSearch: async () => {
      calls += 1;
      return [];
    },
  });
  const op = mustBeRegistered("transcript_search");
  for (const limit of ["abc", "five", NaN, Infinity, 0, -3, 2.5]) {
    await assert.rejects(
      () => runOp(op, { query: "standup", limit }, service),
      EngramAccessInputError,
      `limit=${String(limit)} must refuse`,
    );
  }
  assert.equal(calls, 0, "the service must never see a malformed limit");
});

test("transcript_search accepts integer limits given as string or number", async () => {
  const seen: Array<number | undefined> = [];
  const service = makeService({
    wearablesTranscriptSearch: async (request: { limit?: number }) => {
      seen.push(request.limit);
      return [];
    },
  });
  const op = mustBeRegistered("transcript_search");
  await runOp(op, { query: "standup", limit: "7" }, service);
  await runOp(op, { query: "standup", limit: 3 }, service);
  await runOp(op, { query: "standup" }, service);
  assert.deepEqual(seen, [7, 3, undefined]);
});

test("transcript_memories refuses a malformed limit", async () => {
  let calls = 0;
  const service = makeService({
    wearablesTranscriptMemories: async () => {
      calls += 1;
      return [];
    },
  });
  const op = mustBeRegistered("transcript_memories");
  for (const limit of ["abc", NaN, 0, -1]) {
    await assert.rejects(
      () => runOp(op, { limit }, service),
      EngramAccessInputError,
      `limit=${String(limit)} must refuse`,
    );
  }
  assert.equal(calls, 0);
});

test("wearables_sync refuses a malformed days argument", async () => {
  let calls = 0;
  const service = makeService({
    wearablesSync: async () => {
      calls += 1;
      return [];
    },
  });
  const op = mustBeRegistered("wearables_sync");
  for (const days of ["abc", "many", NaN, 0, -2, 1.5]) {
    await assert.rejects(
      () => runOp(op, { days }, service),
      EngramAccessInputError,
      `days=${String(days)} must refuse`,
    );
  }
  assert.equal(calls, 0, "a malformed days must not silently sync the default window");
});

test("wearables_sync passes a well-formed days through", async () => {
  const seen: Array<number | undefined> = [];
  const service = makeService({
    wearablesSync: async (request: { days?: number }) => {
      seen.push(request.days);
      return [];
    },
  });
  const op = mustBeRegistered("wearables_sync");
  await runOp(op, { days: "5" }, service);
  await runOp(op, { days: 2 }, service);
  await runOp(op, {}, service);
  assert.deepEqual(seen, [5, 2, undefined]);
});
