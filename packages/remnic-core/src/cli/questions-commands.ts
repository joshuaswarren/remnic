/**
 * `questions-sweep` — applies the open-question lifecycle to one store by hand.
 * It never deletes: retired questions move to `questions/archive/`. Run it with
 * `--dry-run` first to see the counts. It works whether or not
 * `questionLifecycle.enabled` is set, so an existing backlog can be moved to
 * cold history before the automatic sweep is turned on.
 */

import { z } from "zod";

import type { Orchestrator } from "../orchestrator.js";
import type { CliCommand } from "../cli.js";
import { sweepQuestions } from "../questions-lifecycle.js";
import { nonNegativeCount } from "../questions-lifecycle-config.js";

const sweepOptionsSchema = z.object({
  namespace: z.string().trim().min(1).optional(),
  maxOpen: nonNegativeCount.optional(),
  maxAgeDays: nonNegativeCount.optional(),
  dryRun: z.boolean().optional(),
});

export function registerQuestionsCommands(cmd: CliCommand, orchestrator: Orchestrator): void {
  cmd
    .command("questions-sweep")
    .description("Move stale, overflow, duplicate and answered open questions to cold history (never deletes)")
    .option("--namespace <ns>", "Namespace to sweep (default namespace when omitted)")
    .option("--max-open <n>", "Most open questions to keep; 0 = no cap")
    .option("--max-age-days <n>", "Retire open questions older than this; 0 = never")
    .option("--dry-run", "Report counts without moving anything")
    .action(async (...args) => {
      const parsed = sweepOptionsSchema.safeParse(args.at(-1) ?? {});
      if (!parsed.success) {
        console.error(`questions-sweep: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
        process.exitCode = 1;
        return;
      }
      const options = parsed.data;
      const lifecycle = orchestrator.config.questionLifecycle;
      if (!lifecycle.enabled && options.maxOpen === undefined && options.maxAgeDays === undefined) {
        console.error(
          "questions-sweep: questionLifecycle is disabled; pass --max-open and/or --max-age-days " +
            "explicitly so the sweep's bounds are a choice, not a silent default",
        );
        process.exitCode = 1;
        return;
      }
      const storage = await orchestrator.getStorageForNamespace(options.namespace ?? undefined);
      const result = await sweepQuestions(
        storage,
        { maxOpen: options.maxOpen ?? lifecycle.maxOpen, maxAgeDays: options.maxAgeDays ?? lifecycle.maxAgeDays },
        { dryRun: options.dryRun },
      );
      const verb = result.dryRun ? "would retire" : "retired";
      console.log(
        `questions: ${verb} ${result.retired} (expired ${result.byReason.expired}, overflow ${result.byReason.overflow}, ` +
          `duplicate ${result.byReason.duplicate}); ${result.open} open remain`,
      );
    });
}
