import { open, rm } from "node:fs/promises";
import { createProvider } from "../../../providers/factory.js";
import { type CliOptions, parseCliArgs, USAGE } from "./args.js";
import { buildReport } from "./report.js";
import { collectScaffolds } from "./scaffold.js";
import { buildFixture } from "./tasks.js";

let options: CliOptions | null;
try {
  options = parseCliArgs(process.argv.slice(2), process.env);
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
  process.exit(2);
}

if (options === null) {
  console.log(USAGE);
} else {
  const { provider, tasksPerSuite, trials, seed, margin, callTimeoutMs, autoPrune, out } = options;
  // Opened before the run, so an existing or unwritable file fails before any model call is paid for.
  const outFile = out ? await open(out, "wx") : null;
  let written = false;
  try {
    const fixture = buildFixture(tasksPerSuite, seed);
    const { report, samples, autoPruneSamples } = await buildReport({
      tasks: fixture.tasks,
      scaffolds: await collectScaffolds(fixture),
      provider: provider && createProvider(provider),
      model: provider && `${provider.provider}/${provider.model}`,
      trials,
      seed,
      margin,
      callTimeoutMs,
      pruneRounds: autoPrune,
    });
    console.log(JSON.stringify(report, null, 2));
    await outFile?.writeFile(`${JSON.stringify({ ...report, samples, autoPruneSamples }, null, 2)}\n`);
    written = true;
    const excluded = [report, ...(report.autoPrune?.rounds ?? [])].flatMap((run) => run.excluded);
    if (excluded.length > 0) {
      console.error(`${excluded.length} task blocks were excluded because an arm failed; see "excluded".`);
      process.exitCode = 1;
    }
  } finally {
    await outFile?.close();
    // This run created the file, so an incomplete one is ours to remove. Left behind, it would block the next try.
    if (out && !written) await rm(out, { force: true });
  }
  // The socket of a timed-out call can stay open and would keep the process alive. Exit once stdout is flushed.
  process.stdout.write("", () => process.exit());
}
