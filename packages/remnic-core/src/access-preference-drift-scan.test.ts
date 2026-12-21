/**
 * preference_drift_scan input validation at the access boundary (#3880 r2).
 *
 * `apply + as_of_ts` is a request fault (the rewind is read-only), so the
 * boundary must reject it with EngramAccessInputError instead of letting the
 * core guard surface as an MCP "internal error". A malformed as_of_ts
 * (calendar overflow / missing offset) is refused before core runs too.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { getOperation } from "./access-boundary.js";
import { EngramAccessInputError, type EngramAccessService } from "./access-service.js";
import "./access-operations-batch.js";

function makeService(handlers: Partial<EngramAccessService>): EngramAccessService {
  // SAFETY: the boundary rejects before any service call is reached, and the
  // operations under test dispatch only through the handlers supplied here.
  return handlers as EngramAccessService;
}

function driftScanOperation() {
  const op = getOperation("preference_drift_scan");
  assert.ok(op, "preference_drift_scan must be registered");
  return op;
}

test("preference_drift_scan rejects apply + as_of_ts as an input error, not an internal error", async () => {
  const op = driftScanOperation();
  const service = makeService({});
  let caught: EngramAccessInputError | undefined;
  try {
    await op.run({ apply: true, as_of_ts: "2026-07-01T00:00:00Z" }, { service });
  } catch (err) {
    if (err instanceof EngramAccessInputError) caught = err;
  }
  assert.ok(caught, "the boundary must raise EngramAccessInputError, not a plain internal error");
  assert.match(caught.message, /as_of_ts is a read-only temporal rewind/);
});

test("preference_drift_scan refuses an overflowing or offset-free as_of_ts at the boundary", async () => {
  const op = driftScanOperation();
  const service = makeService({});
  for (const bad of ["2026-02-30T00:00:00Z", "2026-07-01T00:00:00"]) {
    await assert.rejects(
      () => op.run({ as_of_ts: bad }, { service }),
      EngramAccessInputError,
      bad,
    );
  }
});
