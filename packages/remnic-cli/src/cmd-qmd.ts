/**
 * `remnic qmd status|patch` — standalone-CLI wiring for the QMD patched-build
 * autopatcher (Remnic #15514). The plugin-runtime path registers the same
 * surface as `openclaw engram qmd`; both call the shared implementation in
 * `@remnic/core/qmd-patched-build`. No orchestrator is booted: probing and
 * building need only the `qmd` binary on PATH.
 */

import {
  cleanupQmdPatchWorkDir,
  ensureQmdPatchedBuild,
  probeQmdInstall,
} from "@remnic/core/qmd-patched-build.js";

function usage(): void {
  console.log(
    "Usage: remnic qmd <status|patch|upgrade> [--json] [--dry-run]\n" +
      "  status   Probe the installed QMD build and report patch markers.\n" +
      "  upgrade  Build and install the pinned patched QMD, verify the markers, and roll back on failure.\n" +
      "  patch    Alias of upgrade.\n" +
      "  --dry-run  Print the plan (commit, patch set, install + verify steps) without changing anything.",
  );
}

export async function cmdQmd(rest: string[]): Promise<void> {
  const action = rest[0] ?? "help";
  const json = rest.includes("--json");
  if (action === "help" || action === "--help" || action === "-h") {
    usage();
    return;
  }
  if (action === "status") {
    const probe = await probeQmdInstall({});
    if (json) {
      console.log(JSON.stringify(probe, null, 2));
    } else {
      console.log(`qmd path:      ${probe.qmdPath}`);
      console.log(`binary:        ${probe.binaryPath ?? "not found"}`);
      console.log(`version:       ${probe.version ?? "unknown"}`);
      console.log(`package dir:   ${probe.packageDir ?? "unresolved"}`);
      if (probe.markers) {
        console.log(
          `markers:       vram-padding=${probe.markers.vramPadding} stdout-jsonrpc=${probe.markers.stdoutJsonRpc} cancel-cursor=${probe.markers.cancelCursor} search-plan=${probe.markers.searchPlan} memory-map=${probe.markers.memoryMap}`,
        );
      } else {
        console.log("markers:       unknown (package layout unresolved)");
      }
      console.log(
        `patched:       ${probe.patched === null ? "unknown" : probe.patched ? "yes" : "NO — run `remnic qmd upgrade`"}`,
      );
    }
    if (probe.patched === false) process.exitCode = 1;
    return;
  }
  if (action === "patch" || action === "upgrade") {
    const dryRun = rest.includes("--dry-run");
    const result = await ensureQmdPatchedBuild({ dryRun });
    await cleanupQmdPatchWorkDir(result.workDir);
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.message);
      if (result.rollback) console.log(`rollback:      ${result.rollback.detail}`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }
  console.error(`Unknown qmd subcommand: ${action}`);
  usage();
  process.exitCode = 1;
}
