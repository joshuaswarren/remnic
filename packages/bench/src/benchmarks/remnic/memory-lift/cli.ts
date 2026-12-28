import { runMemoryLift } from "./runner.js";

const outcome = await runMemoryLift(process.argv.includes("--negative-control"));
console.log(JSON.stringify(outcome, null, 2));
if (!outcome.pass) process.exitCode = 1;
