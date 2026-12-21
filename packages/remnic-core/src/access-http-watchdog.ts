/**
 * HTTP adapter for the standing-obligation watchdog routes, kept in a
 * sibling module like access-http-briefing.ts. The access-http.ts route
 * table is at its line ratchet, so dispatch lives here behind one route
 * line and a dynamic import.
 *
 * `/engram/v1/watchdog`       — pure read through the `watchdog_scan` op.
 * `/engram/v1/watchdog/rules` — writes the identity register, so it takes
 *   the same write-quota precheck + hit accounting as every other state
 *   write (mirrors the meetings_build route's quota facade).
 */

import { getOperation } from "./access-boundary.js";
import { EngramAccessInputError, type EngramAccessService } from "./access-service.js";
import type { WatchdogRuleUpsertResult, WatchdogScanResult } from "./types-watchdog.js";

export type WatchdogHttpResult = WatchdogScanResult | WatchdogRuleUpsertResult;

export interface WatchdogHttpOptions {
  /** Request body already run through the namespace gate (gatedBodyNamespace); the op's strictSchema re-validates it. */
  gatedBody: unknown;
  service: EngramAccessService;
  principal: string | undefined;
  respondJson: (status: number, payload: WatchdogHttpResult) => void;
  /** Write-quota reservation, enforced and recorded on the rules path only. */
  quota: { enforce(): void; recordHit(): void };
  abortSignal?: AbortSignal;
}

const ROUTES = { scan: "/engram/v1/watchdog", rules: "/engram/v1/watchdog/rules" } as const;

export async function respondWatchdogHttp(pathname: string, options: WatchdogHttpOptions): Promise<void> {
  const isRules = pathname === ROUTES.rules;
  if (!isRules && pathname !== ROUTES.scan) {
    throw new EngramAccessInputError(`unknown watchdog route: ${pathname}`);
  }
  if (isRules) options.quota.enforce();
  const op = isRules ? getOperation("watchdog_rule_upsert") : getOperation("watchdog_scan");
  if (!op) throw new EngramAccessInputError(`access-boundary: operation not registered: ${isRules ? "watchdog_rule_upsert" : "watchdog_scan"}`);
  // SAFETY: every boundary op resolves to { result } — the defineOperation wrapper returns spec.handler's payload.
  const output = (await op.run(options.gatedBody, {
    service: options.service,
    authenticatedPrincipal: options.principal,
    abortSignal: options.abortSignal,
  })) as { result: WatchdogHttpResult };
  if (isRules) options.quota.recordHit();
  options.respondJson(200, output.result);
}
