import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import { compileGlobs, globToRegExp, matchesCompiledGlobs } from "../src/native-knowledge-globs.js";

const exclude = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/archive/**", "**/draft*/**"];
const orderedIncludes = [
  ["handoffs/*.md", "**/handoff-*.md"],
  ["daily/*.md", "journal/**/*.md"],
  ["automation/*.md", "bots/**/*.md"],
  ["docs/**/*.md", "notes/**/*.md", "public/**/*.md", "team/**/*.md"],
];
const sharedSafe = ["shared/*.md", "**/shared-*.md", "team/**/*.md", "public/*.md", "**/public-*.md"];
const directories = ["handoffs", "daily", "automation", "docs/team", "public", "team", "notes", "archive"];
const paths = Array.from({ length: 400 }, (_, i) => `${directories[i % directories.length]}/note-${i}.md`);

function measure(compile: typeof compileGlobs) {
  const start = performance.now();
  // Like the workspace walk: compile each selection family once, then look up
  // the shared-safe list per selected file when deriving its metadata.
  const excludes = compile(exclude);
  const includes = orderedIncludes.map(compile);
  const classifications = paths.map((filePath) => {
    if (matchesCompiledGlobs(filePath, excludes)) return "excluded";
    const family = includes.findIndex((include) => matchesCompiledGlobs(filePath, include));
    if (family === -1) return "unselected";
    return `${family}:${matchesCompiledGlobs(filePath, compile(sharedSafe))}`;
  });
  return { classifications, ms: performance.now() - start };
}

const baseline: typeof compileGlobs = (patterns) => patterns.map(globToRegExp);
const reference = measure(baseline).classifications;
assert.deepEqual(measure(compileGlobs).classifications, reference);
const freshTimes: number[] = [];
const cachedTimes: number[] = [];
for (let round = 0; round < 12; round += 1) {
  for (const compile of [baseline, compileGlobs, compileGlobs, baseline]) {
    const { classifications, ms } = measure(compile);
    assert.deepEqual(classifications, reference);
    (compile === baseline ? freshTimes : cachedTimes).push(ms);
  }
}
const median = (values: number[]): number => values.sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
const fresh = median(freshTimes);
const cached = median(cachedTimes);
console.log(`glob layer (${paths.length} paths; per-file classification parity verified)`);
console.log(`compile each time: ${fresh.toFixed(3)} ms median`);
console.log(`content cache:     ${cached.toFixed(3)} ms median (${(fresh / cached).toFixed(2)}x)`);
