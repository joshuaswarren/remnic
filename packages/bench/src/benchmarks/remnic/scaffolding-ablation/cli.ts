import { open } from "node:fs/promises";
import { type CliOptions, parseCliArgs, USAGE } from "./args.js";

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
  // Loaded late so a bad flag fails before Remnic core and its native modules start.
  const [{ createProvider }, { buildReport }, { collectScaffolds }, { buildFixture }] = await Promise.all([
    import("../../../providers/factory.js"),
    import("./report.js"),
    import("./scaffold.js"),
    import("./tasks.js"),
  ]);
  const { provider, tasksPerSuite, trials, seed, margin, out } = options;
  // Opened before the run, so an existing or unwritable file fails before any model call is paid for.
  const outFile = out ? await open(out, "wx") : null;
  const fixture = buildFixture(tasksPerSuite, seed);
  const { report, samples } = await buildReport({
    tasks: fixture.tasks,
    scaffolds: await collectScaffolds(fixture),
    provider: provider && createProvider(provider),
    model: provider && `${provider.provider}/${provider.model}`,
    trials,
    seed,
    margin,
  });
  console.log(JSON.stringify(report, null, 2));
  if (outFile) {
    await outFile.writeFile(`${JSON.stringify({ ...report, samples }, null, 2)}\n`);
    await outFile.close();
  }
  if (report.excluded.length > 0) {
    console.error(`${report.excluded.length} task blocks were excluded because an arm failed; see "excluded".`);
    process.exitCode = 1;
  }
}
