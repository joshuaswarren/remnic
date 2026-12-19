import test from "node:test";
import assert from "node:assert/strict";
import {
  respondWatchdogHttp,
  type WatchdogHttpResult,
} from "../packages/remnic-core/src/access-http-watchdog.js";
import type { EngramAccessService } from "../packages/remnic-core/src/access-service.js";
import type {
  WatchdogRuleUpsertResult,
  WatchdogScanResult,
} from "../packages/remnic-core/src/types-watchdog.js";

interface WatchdogServiceStubs {
  watchdogScan?: (request: { namespace?: string; principal?: string }) => Promise<WatchdogScanResult>;
  watchdogRuleAddOrUpdate?: (request: {
    id: string;
    kind: string;
    target: string;
    maxAgeHours: number;
    note?: string;
    status?: string;
    namespace?: string;
    principal?: string;
  }) => Promise<WatchdogRuleUpsertResult>;
}

function asService(impl: WatchdogServiceStubs): EngramAccessService {
  // SAFETY: the watchdog ops only invoke the facade delegates stubbed above; no other member is read.
  return impl as EngramAccessService;
}

function responder() {
  const calls: Array<{ status: number; payload: WatchdogHttpResult }> = [];
  return {
    calls,
    respondJson: (status: number, payload: WatchdogHttpResult) => {
      calls.push({ status, payload });
    },
  };
}

test("watchdog scan route runs the boundary op without write quota", async () => {
  let scans = 0;
  const service = asService({
    watchdogScan: async () => {
      scans += 1;
      return { enabled: true, report: { generatedAt: "", rulesChecked: 2, findings: [] } };
    },
  });
  const res = responder();
  let enforces = 0;
  let hits = 0;

  await respondWatchdogHttp("/engram/v1/watchdog", {
    gatedBody: { namespace: "team" },
    service,
    principal: "p1",
    respondJson: res.respondJson,
    quota: {
      enforce: () => {
        enforces += 1;
      },
      recordHit: () => {
        hits += 1;
      },
    },
  });

  assert.equal(scans, 1);
  assert.equal(enforces, 0);
  assert.equal(hits, 0);
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0].status, 200);
  const body = res.calls[0].payload;
  if (!("report" in body) || !body.report) throw new Error("expected a scan report payload");
  assert.equal(body.report.rulesChecked, 2);
});

test("watchdog rules route enforces quota before dispatch and records the hit", async () => {
  const order: string[] = [];
  const service = asService({
    watchdogRuleAddOrUpdate: async (req) => {
      order.push("op");
      return { enabled: true, saved: true, rule: { id: req.id, kind: "mtime", target: "a.md", maxAgeHours: 24, status: "active" } };
    },
  });
  const res = responder();

  await respondWatchdogHttp("/engram/v1/watchdog/rules", {
    gatedBody: { id: "dossier", kind: "mtime", target: "a.md", maxAgeHours: 24 },
    service,
    principal: undefined,
    respondJson: res.respondJson,
    quota: {
      enforce: () => {
        order.push("enforce");
      },
      recordHit: () => {
        order.push("hit");
      },
    },
  });

  assert.deepEqual(order, ["enforce", "op", "hit"]);
  assert.equal(res.calls[0].status, 200);
  const body = res.calls[0].payload;
  if (!("rule" in body) || !body.rule) throw new Error("expected a saved-rule payload");
  assert.equal(body.saved, true);
  assert.equal(body.rule.id, "dossier");
});

test("a thrown quota reservation skips the op and the hit entirely", async () => {
  let ops = 0;
  const service = asService({
    watchdogRuleAddOrUpdate: async () => {
      ops += 1;
      return { enabled: true, saved: true };
    },
  });

  await assert.rejects(
    respondWatchdogHttp("/engram/v1/watchdog/rules", {
      gatedBody: {},
      service,
      principal: undefined,
      respondJson: responder().respondJson,
      quota: {
        enforce: () => {
          throw new Error("quota exceeded");
        },
        recordHit: () => {},
      },
    }),
    /quota exceeded/,
  );
  assert.equal(ops, 0);
});
