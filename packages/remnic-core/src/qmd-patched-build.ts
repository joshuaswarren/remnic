import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./logger.js";
import { launchProcess } from "./runtime/child-process.js";
import type { QmdVersionTuple } from "./qmd.js";
import {
  QMD_SUPPORTED_VERSION,
  autoUpgradeInstallsStockPackage,
  compareQmdVersions,
  parseQmdVersion,
  parseQmdVersionOutput,
  qmdVersionToString,
} from "./qmd-preflight.js";

/**
 * QMD patched-build autopatcher (Remnic #15514).
 *
 * Stock `npm install -g @tobilu/qmd@>=2.8.3` prints the same version string as
 * the pinned, patched build but lacks the cancel / stdout / VRAM-padding /
 * search-plan / memory-map patches. This module detects the installed build's patch markers and, when
 * they are missing, builds the pinned tag plus `patches/qmd-<version>-*.patch`
 * (shipped inside this package) into a tarball and installs it globally.
 * Idempotent: an install that already carries every marker is a no-op.
 */

export interface QmdPatchRelease {
  /** Upstream commit the patches were generated against (the release tag's commit). */
  commit: string;
  /** Patch file names, applied in order from the repo root of the checkout. */
  patches: string[];
}

/** Patch sets shipped in this package, keyed by the `qmd --version` semver they produce. */
export interface QmdPatchReleaseMap {
  readonly [version: string]: QmdPatchRelease;
}

export const QMD_PATCHED_RELEASES: QmdPatchReleaseMap = {
  "2.9.0": {
    commit: "aa247d0ee2e5dc3b83e1270714c0f06ca94e2514",
    patches: [
      "qmd-2.9.0-stdio-stdout.patch",
      "qmd-2.9.0-vram-padding.patch",
      "qmd-2.9.0-mcp-cancel.patch",
      "qmd-2.9.0-search-plan.patch",
      "qmd-2.9.0-mmap.patch",
    ],
  },
};

/** First QMD release whose stock npm tarball lacks the patches Remnic needs. */
export const QMD_PATCHED_BUILD_FLOOR: QmdVersionTuple = [2, 8, 3];

/** npm package the autopatcher builds from source and the rollback restores. */
export const QMD_NPM_PACKAGE = "@tobilu/qmd";

export interface QmdPatchMarkers {
  /** dist/llm.js wires QMD_VRAM_PADDING_MB into getLlama({ vramPadding }). */
  vramPadding: boolean;
  /** dist/llm.js keeps JSON-RPC chunks on stdout during native init (#971). */
  stdoutJsonRpc: boolean;
  /** dist/llm.js scores rerank documents on an abortable rank() cursor. */
  cancelCursor: boolean;
  /** dist/store.js searches without reading every document or vector row of the collection. */
  searchPlan: boolean;
  /** dist/db.js maps the database file into memory. */
  memoryMap: boolean;
}

export interface QmdInstallProbe {
  /** Invocation path that was probed (`qmd` or an absolute path). */
  qmdPath: string;
  /** Semver string parsed from `qmd --version`, e.g. "2.9.0". */
  version: string | null;
  versionTuple: QmdVersionTuple | null;
  /** Absolute path of the resolved qmd executable, when found. */
  binaryPath: string | null;
  /** Installed package root (contains package.json + dist/), when resolvable. */
  packageDir: string | null;
  markers: QmdPatchMarkers | null;
  /** True only when every marker is present. Null when the package layout is unknown. */
  patched: boolean | null;
}

export type QmdPatchRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const MARKER_STRINGS = {
  vramPadding: { file: "dist/llm.js", needle: "QMD_VRAM_PADDING_MB" },
  stdoutJsonRpc: { file: "dist/llm.js", needle: "isJsonRpcStdoutChunk" },
  cancelCursor: { file: "dist/llm.js", needle: "qmd rerank aborted" },
  searchPlan: { file: "dist/store.js", needle: "WHERE model GLOB 'remote-openai:*' LIMIT 1" },
  memoryMap: { file: "dist/db.js", needle: "PRAGMA mmap_size" },
} satisfies Record<keyof QmdPatchMarkers, { file: string; needle: string }>;
const DOCTOR_MARKER = { file: "dist/cli/qmd.js", needle: "QMD_VRAM_PADDING_MB" };

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(target: string): Promise<boolean> {
  try {
    const info = await stat(target);
    if (!info.isFile()) return false;
    if (process.platform !== "win32" && (info.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

/** Resolve `qmd` (or an absolute/relative path) to an executable file on PATH. */
export async function resolveQmdBinary(
  qmdPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const candidate = qmdPath.trim() || "qmd";
  if (candidate.includes("/") || candidate.includes("\\")) {
    const resolved = path.resolve(candidate);
    return (await isExecutable(resolved)) ? resolved : null;
  }
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, candidate + ext);
      if (await isExecutable(full)) return full;
    }
  }
  return null;
}

/**
 * Find the installed @tobilu/qmd package root for a resolved binary.
 * Handles the three layouts seen in the field: an npm symlink into
 * lib/node_modules, a wrapper script that execs an absolute dist/cli/qmd.js
 * (the managed jarvis-ml launcher), and a direct bin/qmd inside the package.
 */
export async function resolveQmdPackageDir(
  binaryPath: string,
  run: QmdPatchRunner = defaultRunner,
  signal?: AbortSignal,
): Promise<string | null> {
  let real = binaryPath;
  try {
    real = await realpath(binaryPath);
  } catch {
    /* keep the literal path */
  }

  const tryPackageRoot = async (fileInPackage: string): Promise<string | null> => {
    // bin/qmd -> <pkg>/bin/qmd ; dist/cli/qmd.js -> <pkg>/dist/cli/qmd.js
    for (const up of [2, 3, 4]) {
      const root = path.resolve(fileInPackage, ...Array(up).fill(".."));
      if ((await pathExists(path.join(root, "package.json"))) && (await pathExists(path.join(root, "dist")))) {
        return root;
      }
    }
    return null;
  };

  const direct = await tryPackageRoot(real);
  if (direct) return direct;

  // Wrapper script: scan for an absolute .../dist/cli/qmd.js reference.
  try {
    const info = await stat(real);
    if (info.isFile() && info.size < 64 * 1024) {
      const text = await readFile(real, "utf8");
      const match = text.match(/(\/[^\s"']*\/dist\/cli\/qmd\.js)/);
      if (match) {
        const jsPath = match[1];
        const root = path.resolve(jsPath, "..", "..", "..");
        if ((await pathExists(path.join(root, "package.json"))) && (await pathExists(path.join(root, "dist")))) {
          return root;
        }
      }
    }
  } catch {
    /* not a readable script */
  }

  // npm global layout fallback: <prefix>/lib/node_modules/@tobilu/qmd
  try {
    const { stdout } = await run("npm", ["root", "-g"], { timeoutMs: 15_000, signal });
    const root = stdout.trim();
    if (root) {
      const pkg = path.join(root, "@tobilu", "qmd");
      if ((await pathExists(path.join(pkg, "package.json"))) && (await pathExists(path.join(pkg, "dist")))) {
        return pkg;
      }
    }
  } catch {
    /* npm unavailable */
  }
  return null;
}

async function readMarkers(packageDir: string): Promise<QmdPatchMarkers | null> {
  const llmJsPath = path.join(packageDir, MARKER_STRINGS.vramPadding.file);
  const cliJsPath = path.join(packageDir, DOCTOR_MARKER.file);
  let llmJs: string;
  try {
    llmJs = await readFile(llmJsPath, "utf8");
  } catch {
    return null;
  }
  const cliJs = await readFile(cliJsPath, "utf8").catch(() => "");
  const storeJs = await readFile(path.join(packageDir, MARKER_STRINGS.searchPlan.file), "utf8").catch(() => "");
  const dbJs = await readFile(path.join(packageDir, MARKER_STRINGS.memoryMap.file), "utf8").catch(() => "");
  const markers: QmdPatchMarkers = {
    vramPadding: llmJs.includes(MARKER_STRINGS.vramPadding.needle),
    stdoutJsonRpc: llmJs.includes(MARKER_STRINGS.stdoutJsonRpc.needle),
    cancelCursor: llmJs.includes(MARKER_STRINGS.cancelCursor.needle),
    searchPlan: storeJs.includes(MARKER_STRINGS.searchPlan.needle),
    memoryMap: dbJs.includes(MARKER_STRINGS.memoryMap.needle),
  };
  // The doctor env listing is part of the vram-padding patch; require it too
  // when the CLI bundle is present so a half-applied tree never reads as patched.
  if (cliJs && !cliJs.includes(DOCTOR_MARKER.needle)) markers.vramPadding = false;
  return markers;
}

export async function probeQmdInstall(options: {
  qmdPath?: string;
  env?: NodeJS.ProcessEnv;
  run?: QmdPatchRunner;
  signal?: AbortSignal;
} = {}): Promise<QmdInstallProbe> {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRunner;
  const qmdPath = options.qmdPath?.trim() || "qmd";
  const probe: QmdInstallProbe = {
    qmdPath,
    version: null,
    versionTuple: null,
    binaryPath: null,
    packageDir: null,
    markers: null,
    patched: null,
  };

  const binary = await resolveQmdBinary(qmdPath, env);
  if (!binary) return probe;
  probe.binaryPath = binary;

  try {
    const result = await run(binary, ["--version"], { timeoutMs: 20_000, signal: options.signal });
    const combined = `${result.stdout}\n${result.stderr}`;
    probe.version = parseQmdVersionOutput(result.stdout, result.stderr);
    probe.versionTuple = probe.version ? parseQmdVersion(probe.version) : null;
    if (!probe.versionTuple) {
      // Some builds print "qmd 2.9.0 (sha-dirty)" on one line; parseQmdVersion
      // scans lines, so fall back to a direct semver search.
      const m = combined.match(/\d+\.\d+\.\d+/);
      if (m) {
        probe.version = m[0];
        probe.versionTuple = parseQmdVersion(probe.version);
      }
    }
  } catch {
    return probe;
  }

  probe.packageDir = await resolveQmdPackageDir(binary, run, options.signal);
  if (probe.packageDir) {
    probe.markers = await readMarkers(probe.packageDir);
    probe.patched = probe.markers
      ? Object.values(probe.markers).every(Boolean)
      : null;
  }
  return probe;
}

export type QmdPatchPlan =
  | { action: "noop"; reason: string }
  | { action: "needs-manual"; reason: string }
  | { action: "build"; release: QmdPatchRelease; reason: string };

export function planQmdPatch(
  probe: QmdInstallProbe,
  supportedVersion: string = QMD_SUPPORTED_VERSION,
): QmdPatchPlan {
  const supported = parseQmdVersion(supportedVersion);
  if (!supported) {
    return { action: "needs-manual", reason: `unsupported version string ${JSON.stringify(supportedVersion)}` };
  }
  if (!probe.versionTuple) {
    return {
      action: "needs-manual",
      reason: `could not determine installed QMD version for ${probe.qmdPath}`,
    };
  }
  const release = QMD_PATCHED_RELEASES[supportedVersion];
  if (!release) {
    return {
      action: "needs-manual",
      reason: `no patch set ships for QMD ${supportedVersion}; see docs/qmd-2.9.0.md`,
    };
  }
  if (
    probe.patched === true &&
    compareQmdVersions(probe.versionTuple, supported) >= 0
  ) {
    return { action: "noop", reason: `already patched at ${qmdVersionToString(probe.versionTuple)}` };
  }
  if (compareQmdVersions(probe.versionTuple, supported) > 0) {
    return {
      action: "needs-manual",
      reason: `installed QMD ${qmdVersionToString(probe.versionTuple)} is newer than supported ${supportedVersion} and no patch set ships for it`,
    };
  }
  if (probe.patched === null) {
    return {
      action: "needs-manual",
      reason: `cannot verify patch markers for ${probe.binaryPath ?? probe.qmdPath}; the package layout is unresolved — follow docs/qmd-2.9.0.md`,
    };
  }
  return {
    action: "build",
    release,
    reason:
      probe.patched === false
        ? `installed ${qmdVersionToString(probe.versionTuple)} lacks the Remnic patches`
        : `installed ${qmdVersionToString(probe.versionTuple)} is below supported ${supportedVersion}`,
  };
}

export interface EnsureQmdPatchOptions {
  qmdPath?: string;
  supportedVersion?: string;
  /** Directory containing qmd-<version>-*.patch files. Defaults to the shipped patches/. */
  patchDir?: string;
  /** Scratch root for the build. Defaults to ~/.cache/remnic/qmd-patched. */
  cacheDir?: string;
  /** Upstream git URL. */
  upstreamUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  run?: QmdPatchRunner;
  probe?: (options: {
    qmdPath?: string;
    env?: NodeJS.ProcessEnv;
    run?: QmdPatchRunner;
    signal?: AbortSignal;
  }) => Promise<QmdInstallProbe>;
  log?: (message: string) => void;
  /** Probe and plan only: report what `patch`/`upgrade` would do without mutating anything. */
  dryRun?: boolean;
}

/** What the run did to undo its own partial work on failure. */
export interface QmdPatchRollback {
  /** True when the failure path reverted work (an applied patch set or a swapped install). */
  attempted: boolean;
  /** Null when nothing needed reverting. */
  ok: boolean | null;
  detail: string;
}

export interface QmdPatchResult {
  ok: boolean;
  action: "noop" | "needs-manual" | "planned" | "built" | "failed";
  installedVersion: string | null;
  patched: boolean | null;
  message: string;
  rollback?: QmdPatchRollback;
  workDir?: string;
}

const DEFAULT_BUILD_TIMEOUT_MS = 15 * 60 * 1000;
const STEP_TIMEOUT_MS = 5 * 60 * 1000;

/** Patch-stage failure that already reverted the scratch checkout; carries the rollback receipt. */
class QmdPatchApplyError extends Error {
  readonly rollback: QmdPatchRollback;
  constructor(cause: unknown, rollback: QmdPatchRollback) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.rollback = rollback;
  }
}

/**
 * Restore the previous stock install after the patched build verifies badly:
 * `npm install -g @tobilu/qmd@<version>` puts the last known-good release
 * back. Best-effort — the returned receipt records what happened.
 */
async function rollbackQmdInstall(
  before: QmdInstallProbe,
  run: QmdPatchRunner,
  env: NodeJS.ProcessEnv,
  say: (message: string) => void,
  signal?: AbortSignal,
): Promise<QmdPatchRollback> {
  if (!before.versionTuple) {
    return {
      attempted: false,
      ok: null,
      detail: "no previous version recorded; nothing to roll back to",
    };
  }
  const spec = `${QMD_NPM_PACKAGE}@${qmdVersionToString(before.versionTuple)}`;
  say(`qmd-patch: rollback: npm install -g ${spec}`);
  let result: Awaited<ReturnType<QmdPatchRunner>>;
  try {
    result = await run("npm", ["install", "-g", spec], {
      env,
      timeoutMs: STEP_TIMEOUT_MS,
      signal,
    });
  } catch (error) {
    result = { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
  if (result.code !== 0) {
    const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-6).join("\n");
    return { attempted: true, ok: false, detail: `rollback to ${spec} failed:\n${tail}` };
  }
  const note = before.patched === true ? " (stock build — the previous patched markers are gone)" : "";
  return { attempted: true, ok: true, detail: `restored ${spec}${note}` };
}

async function defaultRunner(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (options.signal?.aborted) {
    return Promise.reject(new Error(`${command} aborted`));
  }
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = launchProcess(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish(() =>
        rejectPromise(
          new Error(`${command} ${args[0] ?? ""} timed out after ${options.timeoutMs}ms`),
        ),
      );
    }, options.timeoutMs);
    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish(() => rejectPromise(new Error(`${command} aborted`)));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err: Error) => finish(() => rejectPromise(err)));
    child.on("close", (code: number | null) =>
      finish(() => resolvePromise({ code: code ?? -1, stdout, stderr })),
    );
  });
}

/** Directory holding the patch files shipped inside this package. */
export function defaultQmdPatchDir(): string {
  // dist/qmd-patched-build.js and src/qmd-patched-build.ts both sit one level
  // below the package root, next to patches/.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "patches");
}

async function runStep(
  run: QmdPatchRunner,
  say: (message: string) => void,
  label: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  if (options.signal?.aborted) throw new Error(`qmd patch ${label} aborted`);
  say(`qmd-patch: ${label}: ${command} ${args.join(" ")}`);
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-12).join("\n");
    throw new Error(`${label} failed (exit ${result.code}):\n${tail}`);
  }
}

/**
 * Ensure the installed QMD is the pinned, patched build for
 * `supportedVersion`. Idempotent: returns `noop` when the probe already shows
 * every marker at or above the supported version.
 */
export async function ensureQmdPatchedBuild(
  options: EnsureQmdPatchOptions = {},
): Promise<QmdPatchResult> {
  const env = options.env ?? process.env;
  const run = options.run ?? defaultRunner;
  const probeFn = options.probe ?? ((o) => probeQmdInstall(o));
  const say = options.log ?? ((message: string) => log.info(message));
  const supportedVersion = options.supportedVersion ?? QMD_SUPPORTED_VERSION;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;

  const before = await probeFn({ qmdPath: options.qmdPath, env, run, signal: options.signal });
  const plan = planQmdPatch(before, supportedVersion);
  if (plan.action === "noop") {
    return {
      ok: true,
      action: "noop",
      installedVersion: before.version,
      patched: before.patched,
      message: plan.reason,
    };
  }
  if (plan.action === "needs-manual") {
    return {
      ok: false,
      action: "needs-manual",
      installedVersion: before.version,
      patched: before.patched,
      message: plan.reason,
    };
  }

  const patchDir = options.patchDir ?? defaultQmdPatchDir();
  const patchPaths: string[] = [];
  for (const name of plan.release.patches) {
    const p = path.join(patchDir, name);
    if (!(await pathExists(p))) {
      return {
        ok: false,
        action: "needs-manual",
        installedVersion: before.version,
        patched: before.patched,
        message: `patch file missing: ${p}`,
      };
    }
    patchPaths.push(p);
  }

  if (options.dryRun === true) {
    const names = patchPaths.map((p) => path.basename(p)).join(", ");
    return {
      ok: true,
      action: "planned",
      installedVersion: before.version,
      patched: before.patched,
      message:
        `dry-run: ${plan.reason}; would fetch ${plan.release.commit.slice(0, 8)}, ` +
        `apply ${patchPaths.length} patch(es) (${names}), npm pack, npm install -g, ` +
        `then re-probe the patch markers to verify the install`,
    };
  }

  const cacheDir = options.cacheDir ?? path.join(os.homedir(), ".cache", "remnic", "qmd-patched");
  await mkdir(cacheDir, { recursive: true });
  const workDir = await mkdtemp(path.join(cacheDir, `build-${plan.release.commit.slice(0, 8)}-`));
  const startedAt = Date.now();
  const step = (label: string, command: string, args: string[], stepOptions: { cwd?: string; timeoutMs?: number } = {}) =>
    runStep(run, say, label, command, args, {
      cwd: stepOptions.cwd,
      env,
      timeoutMs: stepOptions.timeoutMs ?? STEP_TIMEOUT_MS,
      signal: options.signal,
    });

  try {
    const srcDir = path.join(workDir, "src");
    const packDir = path.join(workDir, "pack");
    await mkdir(packDir, { recursive: true });

    await step("clone", "git", [
      "init", srcDir,
    ]);
    await step("remote", "git", ["-C", srcDir, "remote", "add", "origin", options.upstreamUrl ?? "https://github.com/tobi/qmd.git"]);
    await step("fetch", "git", ["-C", srcDir, "fetch", "--depth", "1", "origin", plan.release.commit], { timeoutMs: STEP_TIMEOUT_MS });
    await step("checkout", "git", ["-C", srcDir, "checkout", "--detach", "FETCH_HEAD"]);
    // Check each patch against the current tree before applying it, then
    // reverse whatever applied when a later patch mismatches so the scratch
    // checkout is never left half-patched. The installed qmd is untouched
    // until `npm install -g` below, so this is the only rollback a patch
    // mismatch needs.
    const appliedPatches: string[] = [];
    try {
      for (const patchPath of patchPaths) {
        const name = path.basename(patchPath);
        await step(`check ${name}`, "git", ["-C", srcDir, "apply", "--check", patchPath]);
        await step(`apply ${name}`, "git", ["-C", srcDir, "apply", patchPath]);
        appliedPatches.push(patchPath);
      }
    } catch (patchError) {
      const reversalErrors: string[] = [];
      for (const appliedPath of [...appliedPatches].reverse()) {
        const name = path.basename(appliedPath);
        say(`qmd-patch: rollback: git apply -R ${name}`);
        try {
          const reversed = await run("git", ["-C", srcDir, "apply", "-R", appliedPath], {
            env,
            timeoutMs: STEP_TIMEOUT_MS,
            signal: options.signal,
          });
          if (reversed.code !== 0) {
            reversalErrors.push(`${name}: exit ${reversed.code}`);
          }
        } catch (error) {
          reversalErrors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const attempted = appliedPatches.length > 0;
      const ok = attempted ? reversalErrors.length === 0 : null;
      const detail = !attempted
        ? "no patch had applied; the installed qmd was never touched"
        : ok
          ? `reverted ${appliedPatches.length} applied patch(es); the installed qmd was never touched`
          : `patch reversal failed (${reversalErrors.join("; ")}); the installed qmd was never touched`;
      throw new QmdPatchApplyError(patchError, { attempted, ok, detail });
    }
    await step("npm install", "npm", ["install"], { cwd: srcDir, timeoutMs });
    await step("npm build", "npm", ["run", "build"], { cwd: srcDir, timeoutMs: STEP_TIMEOUT_MS });
    await step("npm pack", "npm", ["pack", "--pack-destination", packDir], { cwd: srcDir, timeoutMs: STEP_TIMEOUT_MS });
    const packs = (await readdir(packDir)).filter((f) => f.endsWith(".tgz"));
    if (packs.length !== 1) {
      throw new Error(`expected exactly one tarball in ${packDir}, found ${packs.length}`);
    }
    await step("npm install -g", "npm", ["install", "-g", path.join(packDir, packs[0]!)], { timeoutMs });

    const installOk = (probe: QmdInstallProbe): boolean =>
      probe.patched === true &&
      probe.versionTuple !== null &&
      compareQmdVersions(probe.versionTuple, parseQmdVersion(supportedVersion)!) >= 0;
    let after = await probeFn({ qmdPath: options.qmdPath, env, run, signal: options.signal });
    if (!installOk(after) && options.qmdPath && options.qmdPath !== "qmd") {
      // `npm install -g` may land in a different prefix than the probed
      // path; verify the binary that actually reached PATH before failing.
      const pathProbe = await probeFn({ qmdPath: "qmd", env, run, signal: options.signal });
      if (installOk(pathProbe)) after = pathProbe;
    }
    if (!installOk(after)) {
      const rollback = await rollbackQmdInstall(before, run, env, say, options.signal);
      const observed = await probeFn({ qmdPath: options.qmdPath, env, run, signal: options.signal });
      return {
        ok: false,
        action: "failed",
        installedVersion: observed.version,
        patched: observed.patched,
        message:
          `post-install probe failed: version=${after.version ?? "unknown"} patched=${after.patched}; ${rollback.detail}`,
        rollback,
        workDir,
      };
    }
    say(
      `qmd-patch: installed patched QMD ${after.version} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
    return {
      ok: true,
      action: "built",
      installedVersion: after.version,
      patched: after.patched,
      message: `built and installed patched QMD ${after.version} (${plan.release.commit.slice(0, 8)})`,
      workDir,
    };
  } catch (err) {
    const rollback = err instanceof QmdPatchApplyError ? err.rollback : undefined;
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "failed",
      installedVersion: before.version,
      patched: before.patched,
      message: rollback ? `${message}; ${rollback.detail}` : message,
      rollback,
      workDir,
    };
  }
}

/** Remove a build work dir after a successful install. */
export async function cleanupQmdPatchWorkDir(workDir: string | undefined): Promise<void> {
  if (!workDir) return;
  await rm(workDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Auto-upgrade "already current" verdict for QmdClient.maybeAutoUpgradeQmd.
 * Returns the status string to record when the installed build can be
 * treated as current, or null when an install/rebuild must proceed.
 * Stock npm at the supported version is current by version alone; a
 * patched-build release additionally requires the patch markers.
 */
export async function qmdCurrentInstallStatus(options: {
  installed: QmdVersionTuple;
  supported: QmdVersionTuple;
  supportedVersion: string;
  qmdPath: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  if (compareQmdVersions(options.installed, options.supported) < 0) return null;
  const base = `current: installed=${qmdVersionToString(options.installed)} supported=${qmdVersionToString(options.supported)}`;
  if (autoUpgradeInstallsStockPackage(options.supportedVersion)) return base;
  // Stock npm at the supported version lacks the Remnic patches; the
  // version string alone cannot prove the build is usable.
  const probe = await probeQmdInstall({ qmdPath: options.qmdPath, signal: options.signal });
  if (probe.patched !== false) {
    return probe.patched === true ? `${base} patched` : `${base} (patch markers unverifiable)`;
  }
  // patched === false: same version, stock build — fall through and rebuild.
  return null;
}

export interface QmdStockInstallOutput {
  stdout: string;
  stderr: string;
}

export type QmdStockInstaller = (packageSpec: string) => Promise<QmdStockInstallOutput>;

export type QmdSupportedInstallResult = { ok: true } | { ok: false; status: string };

/**
 * Run the install step of QmdClient.maybeAutoUpgradeQmd: the pinned patched
 * build when the supported release needs one, otherwise the caller's stock
 * npm installer. Failure statuses are already logged; the caller only needs
 * to record `status` and stop.
 */
export async function runQmdSupportedInstall(options: {
  needsPatchedBuild: boolean;
  qmdPath: string;
  supportedVersion: string;
  packageSpec: string;
  installedLabel: string;
  supportedLabel: string;
  installStock: QmdStockInstaller;
  signal?: AbortSignal;
}): Promise<QmdSupportedInstallResult> {
  if (options.needsPatchedBuild) {
    const patched = await ensureQmdPatchedBuild({
      qmdPath: options.qmdPath,
      supportedVersion: options.supportedVersion,
      signal: options.signal,
    });
    await cleanupQmdPatchWorkDir(patched.workDir);
    if (!patched.ok) {
      const status = `failed: ${patched.message}`;
      log.warn(`QMD patched-build autopatch failed: ${status}`);
      return { ok: false, status };
    }
    log.warn(`QMD autopatch: ${patched.message}`);
    return { ok: true };
  }
  log.warn(
    `QMD auto-upgrade: installed=${options.installedLabel} supported=${options.supportedLabel}; running npm install -g ${options.packageSpec}`,
  );
  await options.installStock(options.packageSpec);
  return { ok: true };
}
