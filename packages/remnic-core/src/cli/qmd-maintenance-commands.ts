/**
 * QMD patched-build maintenance commands — extracted from cli.ts so the
 * surface file stays under its structural ceiling. Mirrors the
 * registerMeetingsCommands seam: a single registrar wires the `qmd`
 * command group (status / patch) on the parent `engram` command.
 *
 * Both subcommands are thin wrappers over qmd-patched-build.ts, which is
 * imported lazily so CLI startup does not pay for the patch machinery.
 * Behaviour is identical to the inline registration it replaces.
 */

import type { CliCommand } from "../cli.js";

export function registerQmdMaintenanceCommands(cmd: CliCommand): void {
  const qmdCmd = cmd
    .command("qmd")
    .description("QMD patched-build maintenance (docs/qmd-2.9.0.md)");

  qmdCmd
    .command("status")
    .description("Probe the installed QMD build and report patch markers")
    .option("--json", "Emit machine-readable JSON only")
    .option("--qmd-path <path>", "Probe this QMD binary instead of PATH `qmd` (e.g. a configured qmdPath)")
    .action(async (...args: unknown[]) => {
      // SAFETY: commander passes the parsed options object as the first action argument for commands that declare no positional parameters.
      const options = (args[0] ?? {}) as { json?: boolean; qmdPath?: string };
      const { probeQmdInstall } = await import("../qmd-patched-build.js");
      const probe = await probeQmdInstall({ qmdPath: options.qmdPath });
      if (options.json === true) {
        console.log(JSON.stringify(probe, null, 2));
      } else {
        console.log(`qmd path:      ${probe.qmdPath}`);
        console.log(`binary:        ${probe.binaryPath ?? "not found"}`);
        console.log(`version:       ${probe.version ?? "unknown"}`);
        console.log(`package dir:   ${probe.packageDir ?? "unresolved"}`);
        if (probe.markers) {
          console.log(`markers:       vram-padding=${probe.markers.vramPadding} stdout-jsonrpc=${probe.markers.stdoutJsonRpc} cancel-cursor=${probe.markers.cancelCursor} search-plan=${probe.markers.searchPlan} memory-map=${probe.markers.memoryMap}`);
        } else {
          console.log("markers:       unknown (package layout unresolved)");
        }
        console.log(`patched:       ${probe.patched === null ? "unknown" : probe.patched ? "yes" : "NO — run `openclaw engram qmd upgrade`"}`);
      }
      if (probe.patched === false) process.exitCode = 1;
    });

  const runPatchAction = async (...args: unknown[]) => {
    // SAFETY: commander passes the parsed options object as the first action argument for commands that declare no positional parameters.
    const options = (args[0] ?? {}) as { json?: boolean; qmdPath?: string; dryRun?: boolean };
    const { ensureQmdPatchedBuild, cleanupQmdPatchWorkDir } = await import(
      "../qmd-patched-build.js"
    );
    const result = await ensureQmdPatchedBuild({ qmdPath: options.qmdPath, dryRun: options.dryRun });
    await cleanupQmdPatchWorkDir(result.workDir);
    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.message);
      if (result.rollback) console.log(`rollback:      ${result.rollback.detail}`);
    }
    if (!result.ok) {
      process.exitCode = 1;
      return;
    }
    if (options.json !== true) console.log("OK");
  };

  qmdCmd
    .command("upgrade")
    .description("Build, install and verify the pinned patched QMD build (idempotent; rolls back on failure)")
    .option("--json", "Emit machine-readable JSON only")
    .option("--dry-run", "Print the plan without changing anything")
    .option("--qmd-path <path>", "Upgrade the install behind this QMD binary instead of PATH `qmd`")
    .action(runPatchAction);

  qmdCmd
    .command("patch")
    .description("Alias of `upgrade` — kept for the original verb")
    .option("--json", "Emit machine-readable JSON only")
    .option("--dry-run", "Print the plan without changing anything")
    .option("--qmd-path <path>", "Patch the install behind this QMD binary instead of PATH `qmd`")
    .action(runPatchAction);
}
