import assert from "node:assert/strict";
import test from "node:test";

import { HealthSwrCache } from "./health-swr-cache.js";

test("a stale value is served at once while one refresh runs", async () => {
  let now = 0;
  let calls = 0;
  const cache = new HealthSwrCache<number>({ ttlMs: 30_000, clock: () => now });
  assert.equal(await cache.get("k", async () => ++calls), 1);
  assert.equal(await cache.get("k", async () => ++calls), 1);
  assert.equal(calls, 1);

  now = 30_000;
  const slow = Promise.withResolvers<number>();
  const probe = () => {
    calls += 1;
    return slow.promise;
  };
  assert.equal(await cache.get("k", probe), 1);
  assert.equal(await cache.get("k", probe), 1);
  assert.equal(calls, 2);

  slow.resolve(7);
  await slow.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await cache.get("k", probe), 7);
});

test("a failed refresh drops the old value instead of repeating it forever", async () => {
  let now = 0;
  const cache = new HealthSwrCache<string>({ ttlMs: 10, clock: () => now });
  await cache.get("k", async () => "healthy");
  now = 10;
  const down = async (): Promise<string> => {
    throw new Error("backend down");
  };
  assert.equal(await cache.get("k", down), "healthy");
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(cache.get("k", down), /backend down/);
});

test("a probe that throws synchronously is retried on the next call", async () => {
  const cache = new HealthSwrCache<string>();
  const broken = (): Promise<string> => {
    throw new Error("no handle");
  };
  await assert.rejects(cache.get("k", broken), /no handle/);
  assert.equal(await cache.get("k", async () => "back"), "back");
});

test("a hung probe times out and does not block later probes", async () => {
  const cache = new HealthSwrCache<string>({ refreshTimeoutMs: 5 });
  const hold = setTimeout(() => {}, 1_000);
  try {
    await assert.rejects(cache.get("k", () => new Promise<string>(() => {})), /timed out/);
    assert.equal(await cache.get("k", async () => "back"), "back");
  } finally {
    clearTimeout(hold);
  }
});
