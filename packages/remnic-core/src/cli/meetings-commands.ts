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

  // The options bag commander hands the action, decoded at its boundary:
  // --date arrives as a string (or is absent), --json as a boolean.
  interface MeetingsDateOptions {
    date?: string;
    json?: boolean;
  }
  // Forward --date whenever commander recorded one, including the empty
  // string: an explicit --date "" dropped here silently widened the listing
  // to all days. The runner's date validator owns the value contract for
  // both commands, so the forwarder only decides presence.
  // SAFETY: commander constructs this bag from the declared .option() flags,
  // so the members match the interface above; the runner re-validates the
  // date value it receives, which is where the refusal contract lives.
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  const parseDateOptions = (value: unknown): MeetingsDateOptions => {
    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
    const bag = (value ?? {}) as MeetingsDateOptions;
    const out: MeetingsDateOptions = { json: bag.json === true };
    if (bag.date !== undefined) {
      out.date = bag.date;
    }
    return out;
  };

  meetingsCmd
    .command("list")
    .description("List meeting records (all days, or one day)")
    .option("--date <date>", "Day to list (YYYY-MM-DD)")
    .option("--json", "JSON output")
    .action(async (...args: unknown[]) => {
      // Forward --date whenever it was given, including the empty string: an
      // explicit --date "" dropped here silently widened the listing to all
      // days, while `meetings build --date ""` refuses loudly one branch
      // over. The runner's date validator owns the decision for both.
      const { date, json } = parseDateOptions(args[0]);
      await forwardMeetings([
        "list",
        ...(date !== undefined ? ["--date", date] : []),
        ...(json ? ["--json"] : []),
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
      const { date, json } = parseDateOptions(args[0]);
      await forwardMeetings([
        "build",
        ...(date !== undefined ? ["--date", date] : []),
        ...(json ? ["--json"] : []),
      ]);
    });
}
