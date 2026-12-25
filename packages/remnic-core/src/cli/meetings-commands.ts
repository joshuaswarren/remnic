/**
 * Meetings command group (issue #1900) — extracted from cli.ts so the surface
 * file stays under its structural ceiling. Mirrors the
 * registerResearchStatusCommands / registerCreationLedgerCommands seam: a single
 * registrar wires the `meetings` command (list / show / build) on the parent
 * `engram` command.
 *
 * Every subcommand forwards to the shared runner in meetings/cli.ts so this host
 * CLI and the standalone `remnic` CLI never fork behavior or formatting.
 * Behaviour is identical to the inline registration it replaces — the
 * cli-command-surface contract tests guard against silent drift.
 */

import type { Orchestrator } from "../orchestrator.js";
import type { CliCommand } from "../cli.js";
import { runMeetingsCliCommand } from "../meetings/cli.js";

export function registerMeetingsCommands(cmd: CliCommand, orchestrator: Orchestrator): void {
  const meetingsCmd = cmd
    .command("meetings")
    .description(
      "Retrospective meetings: list records, show one, build (detect + fuse + store) a day",
    );
  const forwardMeetings = async (argv: string[]): Promise<void> => {
    const service = await orchestrator.getMeetingsService();
    const code = await runMeetingsCliCommand(
      { store: service.store, builder: service.builder, config: service.config },
      argv,
      { stdout: process.stdout, stderr: process.stderr },
    );
    if (code !== 0) process.exitCode = code;
  };

  // Parse the untyped commander options bag at its boundary once; both
  // actions then branch on the already-narrowed domain values.
  const stringOption = (options: Record<string, unknown>, key: string): string | undefined => {
    // SAFETY: commander delivers option values as strings or undefined; this
    // is the boundary that narrows the untyped bag before anything branches.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion
    return typeof options[key] === "string" ? (options[key] as string) : undefined;
  };

  meetingsCmd
    .command("list")
    .description("List meeting records (all days, or one day)")
    .option("--date <date>", "Day to list (YYYY-MM-DD)")
    .option("--json", "JSON output")
    .action(async (...args: unknown[]) => {
      const options = (args[0] ?? {}) as Record<string, unknown>;
      // Forward --date whenever it was given, including the empty string: an
      // explicit --date "" dropped here silently widened the listing to all
      // days, while `meetings build --date ""` refuses loudly one branch
      // over. The runner's date validator owns the decision for both.
      // SAFETY: commander hands this action an untyped options bag; the
      // typeof check is the boundary test that distinguishes an explicitly
      // passed --date (including "") from an absent one, and the string is
      // forwarded verbatim to the runner whose date validator owns the
      // semantics - nothing downstream trusts it as a parsed date.
      await forwardMeetings([
        "list",
        ...(typeof options.date === "string" ? ["--date", options.date] : []),
        ...(options.json === true ? ["--json"] : []),
      ]);
    });

  meetingsCmd
    .command("show <meeting-id>")
    .description("Print a stored meeting record")
    .action(async (...args: unknown[]) => {
      await forwardMeetings(["show", String(args[0] ?? "")]);
    });

  meetingsCmd
    .command("build")
    .description("Detect + fuse + store the day's meetings")
    .option("--date <date>", "Day to build (YYYY-MM-DD)")
    .option("--json", "JSON output")
    .action(async (...args: unknown[]) => {
      const options = (args[0] ?? {}) as Record<string, unknown>;
      // SAFETY: commander hands this action an untyped options bag; the
      // boundary parse distinguishes an explicitly passed --date (including
      // "") from an absent one, and the string is forwarded verbatim to the
      // runner whose date validator owns the semantics - nothing downstream
      // trusts it as a parsed date.
      const date = stringOption(options, "date");
      await forwardMeetings([
        "build",
        ...(date !== undefined ? ["--date", date] : []),
        ...(options.json === true ? ["--json"] : []),
      ]);
    });
}
