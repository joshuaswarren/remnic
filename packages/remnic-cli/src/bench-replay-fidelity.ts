/**
 * `remnic bench replay-fidelity` — G07 base-model swap replay fidelity gate.
 *
 * Thin CLI shell: delegates to `runSwapReplayFidelityCli` from the optional
 * @remnic/bench package, prints its result as JSON (the machine-readable
 * recall fidelity assertion per swap model), and propagates the verdict exit
 * code (0 passed, 1 failed, 2 usage, 3 fixture integrity). Kept out of
 * index.ts by the file-size ratchet (issue #1995).
 */

import type { SwapReplayFidelityCliResult } from "@remnic/bench";
import { loadBenchModule } from "./optional-bench.js";

export async function runBenchReplayFidelityCommand(rest: readonly string[]): Promise<void> {
  const benchModule = await loadBenchModule();
  // Runtime guard for installs whose @remnic/bench build predates the G07
  // export. The surface is typed non-optional against a current dist, but a
  // stale build omits it, so check before calling and fail with an upgrade
  // hint instead of a TypeError.
  const runner: ((argv: readonly string[]) => SwapReplayFidelityCliResult) | undefined =
    benchModule.runSwapReplayFidelityCli;
  if (runner === undefined) {
    console.error(
      "The installed @remnic/bench build does not expose runSwapReplayFidelityCli. Upgrade to a build that includes the G07 swap replay fidelity gate."
    );
    process.exit(1);
  }
  const result = runner(rest);
  console.log(JSON.stringify(result, null, 2));
  if (result.exitCode !== 0) process.exit(result.exitCode);
}
