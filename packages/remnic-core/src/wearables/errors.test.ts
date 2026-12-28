import assert from "node:assert/strict";
import { test } from "node:test";

import { ConnectorApiError } from "../http-retry.js";
import { describeErrorForOperator, WearablesInputError } from "./errors.js";

test("foreign errors expose only the error class and errno code", () => {
  const pathy = new Error(
    "ENOENT: no such file or directory, open '/home/someone/.openclaw/workspace/memory/local/state/wearables/sync.json'",
  );
  (pathy as NodeJS.ErrnoException).code = "ENOENT";
  assert.equal(describeErrorForOperator(pathy), "Error (ENOENT)");

  class ProviderError extends Error {
    constructor() {
      super("secret-bearing message with /paths/and/such");
      this.name = "ProviderError";
    }
  }
  assert.equal(describeErrorForOperator(new ProviderError()), "ProviderError");
});

test("non-Error throws yield a generic marker", () => {
  assert.equal(describeErrorForOperator("boom"), "unexpected non-Error failure");
  assert.equal(describeErrorForOperator(undefined), "unexpected non-Error failure");
});

test("wearables' own input errors pass through verbatim", () => {
  assert.equal(
    describeErrorForOperator(new WearablesInputError("invalid days '0'")),
    "invalid days '0'",
  );
});

test("connector API errors keep their authored message for operators", () => {
  const err = new ConnectorApiError("Dead API responded 503 for /v1/lifelogs", 503);
  err.name = "DeadApiError";
  assert.equal(
    describeErrorForOperator(err),
    "DeadApiError: Dead API responded 503 for /v1/lifelogs",
  );
});

test("plain foreign errors still expose only the class name", () => {
  assert.equal(describeErrorForOperator(new Error("raw vendor body")), "Error");
});
