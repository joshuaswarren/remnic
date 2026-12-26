// ABBA timing for the native-knowledge glob layer (issue: recompile-per-call).
//   A: baseline — compileGlobs fresh on every resolve/metadata/vault pass
//   B: memoized — one WeakMap entry per pattern array
// Same process, same pattern/file sets, A then B then A then B (ABBA) to
// cancel warmup drift; median of per-iteration hrtime deltas reported.
import { performance } from "node:perf_hooks";

function globToRegExp(glob: string): RegExp {
  let regex = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    const next = glob[index + 1];
    if (char === "*") {
      if (next === "*") {
        if (glob[index + 2] === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      regex += ".";
      continue;
    }
    if (char === "/") {
      regex += "/";
      continue;
    }
    regex += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex);
}

function compileA(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => globToRegExp(pattern));
}

const memo = new WeakMap<string[], RegExp[]>();
function compileB(patterns: string[]): RegExp[] {
  const hit = memo.get(patterns);
  if (hit) return hit;
  const compiled = patterns.map((pattern) => globToRegExp(pattern));
  memo.set(patterns, compiled);
  return compiled;
}

// Shape mirrors real config: five glob families sized like a workspace
// (exclude ~12, handoff ~4, daily ~3, automation ~3, docs ~6; shared-safe 5
// recompiled once per file inside the sync loop, so we emulate per-file calls).
const excludeGlobs = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/coverage/**", "**/*.log", "**/tmp/**", "**/archive/**", "**/draft*/**", "**/.obsidian/**", "**/private/**", "**/*.bak"];
const handoffGlobs = ["handoff/*.md", "**/handoff-*.md", "sessions/handoff/**", "**/handoff/**/*.md"];
const dailyGlobs = ["daily/*.md", "**/daily-*.md", "journal/**/*.md"];
const autoGlobs = ["automation/*.md", "**/automation-*.md", "bots/**/*.md"];
const docGlobs = ["docs/*.md", "**/doc-*.md", "notes/*.md", "specs/*.md", "**/readme.md", "guides/**/*.md"];
const sharedSafe = ["shared/*.md", "**/shared-*.md", "team/**/*.md", "public/*.md", "**/public-*.md"];
const files: string[] = [];
for (let i = 0; i < 400; i += 1) files.push(`notes/note-${i}.md`);

const paths = files.map((f) => ({ excludeGlobs, handoffGlobs, dailySummaryGlobs: dailyGlobs, automationNoteGlobs: autoGlobs, workspaceDocGlobs: docGlobs, sourcePath: f, sharedSafeGlobs: sharedSafe }));

function runOnce(compile: (patterns: string[]) => RegExp[]): number {
  let matches = 0;
  for (const p of paths) {
    // emulate resolveFileCandidates: five family compiles per call
    const excludes = compile(p.excludeGlobs);
    const handoff = compile(p.handoffGlobs);
    const daily = compile(p.dailySummaryGlobs);
    const automation = compile(p.automationNoteGlobs);
    const docs = compile(p.workspaceDocGlobs);
    const test = (rx: RegExp[]): boolean => rx.some((r) => r.test(p.sourcePath));
    if (test(excludes)) continue;
    if (test(handoff)) {
      matches += 1;
      continue;
    }
    if (test(daily)) {
      matches += 1;
      continue;
    }
    if (test(automation)) {
      matches += 1;
      continue;
    }
    if (test(docs)) {
      matches += 1;
      continue;
    }
    // emulate deriveOpenClawArtifactMetadata: shared-safe compile per file
    const shared = compile(p.sharedSafeGlobs);
    if (test(shared)) matches += 1;
  }
  return matches;
}

// sanity: both variants classify identically
const a = runOnce(compileA);
const b = runOnce(compileB);
if (a !== b) throw new Error(`parity broken: ${a} vs ${b}`);

const iterations = 12;
const samples: Array<{ a: number; b: number }> = [];
for (let i = 0; i < iterations; i += 1) {
  const t1 = performance.now();
  runOnce(compileA);
  const t2 = performance.now();
  runOnce(compileB);
  const t3 = performance.now();
  samples.push({ a: t2 - t1, b: t3 - t2 });
}

const med = (xs: number[]): number => [...xs].sort((l, r) => l - r)[Math.floor(xs.length / 2)]!;
const medA = med(samples.map((s) => s.a));
const medB = med(samples.map((s) => s.b));
console.log(`matches=${a} iterations=${iterations}`);
console.log(`baseline_compile_each_call_ms=${medA.toFixed(3)}`);
console.log(`memoized_weakmap_ms=${medB.toFixed(3)}`);
console.log(`speedup=${(medA / medB).toFixed(2)}x`);
