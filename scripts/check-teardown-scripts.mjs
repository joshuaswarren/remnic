// Runs every published teardown's scripts twice from the repository root.
//
// Fails when a teardown names no repro script, a script is missing or cannot be
// executed, a run fails or times out, or the second run prints different stdout.
// stdout is the evidence and must repeat; clocks and timings belong on stderr.
//
// Usage: node scripts/check-teardown-scripts.mjs

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const TEARDOWN_DIRS = ["teardowns", "docs/teardowns"];
const NOT_TEARDOWNS = new Set(["README.md", "TEMPLATE.md"]);
const REPRO_PATTERN = /\bscripts\/repro-teardown-[\w.-]+\.(?:sh|py)\b/g;
const RUN_TIMEOUT_MS = Number(process.env.REMNIC_TEARDOWN_TIMEOUT_MS ?? 5 * 60 * 1000);

const failures = [];
const fail = (line) => {
  failures.push(line);
  console.error(`FAIL ${line}`);
};

/** Script path -> the file that publishes it. */
function findScripts() {
  const scripts = new Map();
  for (const dir of TEARDOWN_DIRS.filter((candidate) => existsSync(candidate))) {
    for (const entry of readdirSync(dir, { recursive: true }).sort()) {
      const file = path.posix.join(dir, entry);
      if (/\.(?:sh|py)$/.test(file)) scripts.set(file, file);
      if (!file.endsWith(".md") || NOT_TEARDOWNS.has(path.basename(file))) continue;
      const named = readFileSync(file, "utf8").match(REPRO_PATTERN) ?? [];
      if (named.length === 0) fail(`${file}: names no scripts/repro-teardown-*.sh or .py`);
      for (const script of named) scripts.set(script, file);
    }
  }
  // A script no teardown names yet still has to run.
  for (const entry of existsSync("scripts") ? readdirSync("scripts") : []) {
    const [script] = `scripts/${entry}`.match(REPRO_PATTERN) ?? [];
    if (script === `scripts/${entry}` && !scripts.has(script)) scripts.set(script, script);
  }
  return scripts;
}

/** Kills whatever a timed-out script left running in its process group. */
function killGroup(pid) {
  if (!pid) return; // never started; kill(-0) would hit our own group
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

/** Returns stdout, or null after recording why the run failed. */
function run(script) {
  const result = spawnSync(path.resolve(script), {
    detached: true,
    encoding: "utf8",
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: RUN_TIMEOUT_MS,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.error) {
    killGroup(result.pid);
    fail(`${script}: ${result.error.message}`);
  } else if (result.status !== 0) fail(`${script}: exited ${result.status ?? result.signal}`);
  else return result.stdout;
  return null;
}

function checkScript(script, publisher) {
  if (!existsSync(script)) return fail(`${script}: missing, named by ${publisher}`);
  console.log(`RUN  ${script}`);
  const first = run(script);
  if (first === null) return;
  const second = run(script);
  if (second === null) return;
  if (first !== second) {
    const [before, after] = [first.split("\n"), second.split("\n")];
    const at = before.findIndex((line, index) => line !== after[index]);
    const line = at === -1 ? before.length : at;
    return fail(
      `${script}: stdout differs on the second run at line ${line + 1}\n  first:  ${before[line]}\n  second: ${after[line]}`
    );
  }
  console.log(`PASS ${script}`);
}

const scripts = findScripts();
if (scripts.size === 0) fail(`no teardown scripts found under ${TEARDOWN_DIRS.join(" or ")}`);
for (const [script, publisher] of scripts) checkScript(script, publisher);
process.exitCode = failures.length > 0 ? 1 : 0;
