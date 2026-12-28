import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, chmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  defaultQmdPatchDir,
  ensureQmdPatchedBuild,
  planQmdPatch,
  probeQmdInstall,
  resolveQmdBinary,
  type QmdInstallProbe,
  type QmdPatchRunner,
} from "./qmd-patched-build.js";
import { parseQmdVersion } from "./qmd-preflight.js";

const PATCHED_LLM_JS = [
  "const pad = process.env.QMD_VRAM_PADDING_MB;",
  "function isJsonRpcStdoutChunk(line) { return true; }",
  'log.warn("qmd rerank aborted");',
].join("\n");
const STOCK_LLM_JS = "export async function getLlama() { return null; }\n";
const PATCHED_STORE_JS = "WHERE model GLOB 'remote-openai:*' LIMIT 1\n";
const PATCHED_DB_JS = "db.exec(`PRAGMA mmap_size = ${mmapBytes()}`);\n";
const STOCK_DB_JS = "enableWal(db, busyTimeoutMs);\n";
const STOCK_STORE_JS = "JOIN documents d ON d.id = fm.rowid\n";
const CLI_JS_PATCHED = "// QMD_VRAM_PADDING_MB documented\n";
const CLI_JS_STOCK = "// cli bundle\n";

async function makeQmdPackage(options: {
  versionOutput?: string;
  llmJs?: string;
  cliJs?: string;
  storeJs?: string;
  dbJs?: string;
  includeDist?: boolean;
}): Promise<{ root: string; bin: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "qmd-pkg-"));
  const pkg = path.join(root, "pkg");
  const binDir = path.join(pkg, "bin");
  await mkdir(binDir, { recursive: true });
  const bin = path.join(binDir, "qmd");
  await writeFile(bin, "#!/bin/sh\nexec node \"$(dirname \"$0\")/../dist/cli/qmd.js\" \"$@\"\n");
  await chmod(bin, 0o755);
  await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@tobilu/qmd", version: "2.9.0" }));
  if (options.includeDist !== false) {
    const distDir = path.join(pkg, "dist");
    await mkdir(path.join(distDir, "cli"), { recursive: true });
    await writeFile(path.join(distDir, "llm.js"), options.llmJs ?? PATCHED_LLM_JS);
    await writeFile(path.join(distDir, "cli", "qmd.js"), options.cliJs ?? CLI_JS_PATCHED);
    await writeFile(path.join(distDir, "store.js"), options.storeJs ?? PATCHED_STORE_JS);
    await writeFile(path.join(distDir, "db.js"), options.dbJs ?? PATCHED_DB_JS);
  }
  return { root, bin };
}

function versionRunner(versionOutput: string): QmdPatchRunner {
  return async (command, args) => {
    if (args[0] === "--version") {
      return { code: 0, stdout: versionOutput, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

function probeWith(overrides: Partial<QmdInstallProbe>): QmdInstallProbe {
  return {
    qmdPath: "qmd",
    version: "2.9.0",
    versionTuple: parseQmdVersion("2.9.0"),
    binaryPath: "/usr/local/bin/qmd",
    packageDir: "/usr/local/lib/node_modules/@tobilu/qmd",
    markers: { vramPadding: true, stdoutJsonRpc: true, cancelCursor: true, searchPlan: true, memoryMap: true },
    patched: true,
    ...overrides,
  };
}

test("resolveQmdBinary finds an executable on PATH and rejects missing names", async () => {
  const { bin } = await makeQmdPackage({});
  const env: NodeJS.ProcessEnv = { PATH: path.dirname(bin) };
  assert.equal(await resolveQmdBinary("qmd", env), bin);
  assert.equal(await resolveQmdBinary("qmd-does-not-exist", env), null);
  assert.equal(await resolveQmdBinary(bin, env), bin);
});

test("probeQmdInstall reports patched markers for a patched package", async () => {
  const { bin } = await makeQmdPackage({});
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0 (aa247d0-dirty)\n"),
  });
  assert.equal(probe.versionTuple?.join("."), "2.9.0");
  assert.equal(probe.packageDir !== null, true);
  assert.equal(probe.patched, true);
  assert.deepEqual(probe.markers, {
    vramPadding: true,
    stdoutJsonRpc: true,
    cancelCursor: true,
    searchPlan: true,
    memoryMap: true,
  });
});

test("probeQmdInstall reports patched=false for a stock package", async () => {
  const { bin } = await makeQmdPackage({ storeJs: STOCK_STORE_JS, llmJs: STOCK_LLM_JS, cliJs: CLI_JS_STOCK });
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0\n"),
  });
  assert.equal(probe.patched, false);
  assert.equal(probe.markers?.vramPadding, false);
  assert.equal(probe.markers?.stdoutJsonRpc, false);
  assert.equal(probe.markers?.cancelCursor, false);
  assert.equal(probe.markers?.searchPlan, false);
});

test("probeQmdInstall treats a half-applied tree as unpatched", async () => {
  const { bin } = await makeQmdPackage({
    llmJs: PATCHED_LLM_JS,
    cliJs: CLI_JS_STOCK, // llm.js patched but cli bundle missing the doctor marker
  });
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0\n"),
  });
  assert.equal(probe.markers?.vramPadding, false);
  assert.equal(probe.patched, false);
});

test("a build with only the three older patches is rebuilt to gain the search-plan patch", async () => {
  const { bin } = await makeQmdPackage({ storeJs: STOCK_STORE_JS });
  const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
  assert.equal(probe.markers?.cancelCursor, true);
  assert.equal(probe.markers?.searchPlan, false);
  assert.equal(probe.patched, false);
  assert.equal(planQmdPatch(probe).action, "build");
});

test("a build with only the four older patches is rebuilt to gain the memory map", async () => {
  const { bin } = await makeQmdPackage({ dbJs: STOCK_DB_JS });
  const probe = await probeQmdInstall({ qmdPath: bin, run: versionRunner("qmd 2.9.0") });
  assert.equal(probe.markers?.searchPlan, true);
  assert.equal(probe.markers?.memoryMap, false);
  assert.equal(probe.patched, false);
  assert.equal(planQmdPatch(probe).action, "build");
});

test("probeQmdInstall resolves the package dir through a wrapper script", async () => {
  // jarvis-ml layout: ~/.npm-global/bin/qmd is a shell wrapper that execs an
  // absolute .../dist/cli/qmd.js inside a managed build directory.
  const { root, bin: pkgBin } = await makeQmdPackage({});
  void pkgBin;
  const wrapperDir = await mkdtemp(path.join(os.tmpdir(), "qmd-bin-"));
  const pkgDir = path.join(root, "pkg");
  const jsPath = path.join(pkgDir, "dist", "cli", "qmd.js");
  const wrapper = path.join(wrapperDir, "qmd");
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec /usr/bin/node ${jsPath} "$@"\n`,
  );
  await chmod(wrapper, 0o755);
  const probe = await probeQmdInstall({
    qmdPath: wrapper,
    run: versionRunner("qmd 2.9.0 (aa247d0-dirty)\n"),
  });
  assert.equal(probe.packageDir, pkgDir);
  assert.equal(probe.patched, true);
});

test("probeQmdInstall returns nulls when qmd is absent", async () => {
  const probe = await probeQmdInstall({
    qmdPath: "/nonexistent/qmd",
    run: versionRunner(""),
  });
  assert.equal(probe.binaryPath, null);
  assert.equal(probe.version, null);
  assert.equal(probe.patched, null);
});

test("planQmdPatch noops on a patched build at the supported version", () => {
  const plan = planQmdPatch(probeWith({}), "2.9.0");
  assert.equal(plan.action, "noop");
});

test("planQmdPatch builds for a stock build at the supported version", () => {
  const plan = planQmdPatch(
    probeWith({
      markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
      patched: false,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "build");
  if (plan.action === "build") {
    assert.equal(plan.release.commit, "aa247d0ee2e5dc3b83e1270714c0f06ca94e2514");
    assert.equal(plan.release.patches.length, 5);
  }
});

test("planQmdPatch builds when a patched older build needs the upgrade", () => {
  const plan = planQmdPatch(
    probeWith({
      version: "2.8.3",
      versionTuple: parseQmdVersion("2.8.3"),
      patched: true,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "build");
});

test("planQmdPatch needs-manual when the version cannot be parsed", () => {
  const plan = planQmdPatch(
    probeWith({ version: null, versionTuple: null, patched: null }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual when patch markers cannot be verified", () => {
  const plan = planQmdPatch(
    probeWith({ packageDir: null, markers: null, patched: null }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual for a supported version with no patch set", () => {
  const plan = planQmdPatch(probeWith({ patched: false }), "9.9.9");
  assert.equal(plan.action, "needs-manual");
});

test("planQmdPatch needs-manual for a newer unpatched build instead of downgrading", () => {
  const plan = planQmdPatch(
    probeWith({
      version: "2.9.1",
      versionTuple: parseQmdVersion("2.9.1"),
      markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
      patched: false,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "needs-manual");
});

test("ensureQmdPatchedBuild noops without invoking the build runner", async () => {
  let ran = false;
  const run: QmdPatchRunner = async () => {
    ran = true;
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => probeWith({}),
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, "noop");
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild runs the pinned build sequence and re-probes", async () => {
  const calls: string[] = [];
  const patchedProbe = probeWith({});
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  let probeCalls = 0;
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      // npm pack writes the tarball into --pack-destination; emulate it.
      const destIndex = args.indexOf("--pack-destination");
      const dest = args[destIndex + 1]!;
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(dest, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => {
      probeCalls += 1;
      // First probe: stock. Post-install probe: patched.
      return probeCalls === 1 ? stockProbe : patchedProbe;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, "built");
  assert.equal(result.installedVersion, "2.9.0");
  const joined = calls.join("\n");
  assert.match(joined, /git init/);
  assert.match(joined, /fetch --depth 1 origin aa247d0ee2e5dc3b83e1270714c0f06ca94e2514/);
  assert.equal((joined.match(/ apply \S*qmd-2\.9\.0/g) ?? []).length, 5);
  assert.match(joined, /npm install -g .*qmd-2\.9\.0\.tgz/);
});

test("ensureQmdPatchedBuild fails cleanly when a build step exits nonzero", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("fetch")) {
      return { code: 128, stdout: "", stderr: "fatal: repository not found" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  assert.match(result.message, /fetch failed/);
});

test("ensureQmdPatchedBuild reports needs-manual when the probe has no version", async () => {
  const result = await ensureQmdPatchedBuild({
    probe: async () =>
      probeWith({ version: null, versionTuple: null, binaryPath: null, patched: null }),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "needs-manual");
});

test("ensureQmdPatchedBuild reports needs-manual when a patch file is missing", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), "qmd-patches-"));
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    patchDir: emptyDir,
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "needs-manual");
  assert.match(result.message, /patch file missing/);
  await rm(emptyDir, { recursive: true, force: true });
});

test("ensureQmdPatchedBuild verifies the PATH binary when npm installs to a different prefix", async () => {
  const stockProbe = probeWith({
    qmdPath: "/old/bin/qmd",
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const staleProbe = probeWith({
    qmdPath: "/old/bin/qmd",
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const pathProbe = probeWith({ qmdPath: "qmd" });
  const probedPaths: (string | undefined)[] = [];
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    qmdPath: "/old/bin/qmd",
    probe: async (o) => {
      probedPaths.push(o.qmdPath);
      if (o.qmdPath === "qmd") return pathProbe;
      return probedPaths.length === 1 ? stockProbe : staleProbe;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, "built");
  assert.ok(probedPaths.includes("qmd"), `expected a PATH re-probe, saw ${probedPaths.join(",")}`);
});

test("ensureQmdPatchedBuild refuses to run build steps on an aborted signal", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  let ran = false;
  const controller = new AbortController();
  controller.abort();
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run: async () => {
      ran = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    signal: controller.signal,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild dry-run reports the plan and runs nothing", async () => {
  let ran = false;
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const result = await ensureQmdPatchedBuild({
    dryRun: true,
    probe: async () => stockProbe,
    run: async () => {
      ran = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.action, "planned");
  assert.match(result.message, /dry-run/);
  assert.match(result.message, /5 patch\(es\)/);
  assert.equal(result.workDir, undefined);
  assert.equal(ran, false);
});

test("ensureQmdPatchedBuild dry-run still reports needs-manual and noop", async () => {
  const dry = { dryRun: true, run: async () => ({ code: 0, stdout: "", stderr: "" }) };
  const noop = await ensureQmdPatchedBuild({ ...dry, probe: async () => probeWith({}) });
  assert.equal(noop.action, "noop");
  const manual = await ensureQmdPatchedBuild({
    ...dry,
    probe: async () => probeWith({ version: null, versionTuple: null, patched: null }),
  });
  assert.equal(manual.action, "needs-manual");
});

test("ensureQmdPatchedBuild rolls back applied patches on a patch mismatch", async () => {
  const calls: string[] = [];
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    // The second patch's --check fails: upstream drifted (mismatch).
    if (command === "git" && args.includes("apply") && args.includes("--check")
        && args.some((a) => a.includes("vram-padding"))) {
      return { code: 1, stdout: "", stderr: "error: patch failed: llm.ts:120" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  const joined = calls.join("\n");
  // The first patch applied, so the mismatch rolls it back; nothing installs.
  assert.match(joined, /apply -R \S*qmd-2\.9\.0-stdio-stdout\.patch/);
  assert.doesNotMatch(joined, /npm install -g/);
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.message, /reverted 1 applied patch/);
});

test("ensureQmdPatchedBuild reports a first-patch mismatch with nothing to revert", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("apply") && args.includes("--check")) {
      return { code: 1, stdout: "", stderr: "error: patch failed" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rollback?.attempted, false);
  assert.match(result.message, /installed qmd was never touched/);
});

test("ensureQmdPatchedBuild restores the previous version when the post-install probe fails", async () => {
  const calls: string[] = [];
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe, // probes stay stock — the verify leg fails
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.action, "failed");
  const joined = calls.join("\n");
  assert.match(joined, /npm install -g .*qmd-2\.9\.0\.tgz/); // the attempt
  assert.match(joined, /npm install -g @tobilu\/qmd@2\.9\.0/); // the rollback
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.rollback?.detail ?? "", /restored @tobilu\/qmd@2\.9\.0/);
});

test("ensureQmdPatchedBuild reports a failed rollback honestly", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    if (command === "npm" && args[0] === "install" && args.includes("@tobilu/qmd@2.9.0")) {
      return { code: 1, stdout: "", stderr: "npm ERR! network" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, false);
  assert.match(result.rollback?.detail ?? "", /rollback to @tobilu\/qmd@2\.9\.0 failed/);
});

test("ensureQmdPatchedBuild rolls back from the parsed version, not the version line", async () => {
  const calls: string[] = [];
  const before = probeWith({
    version: "@tobilu/qmd 2.9.0",
    versionTuple: parseQmdVersion("2.9.0"),
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const failed = probeWith({
    version: "2.9.0",
    patched: false,
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
  });
  const restored = probeWith({ version: "2.8.3", versionTuple: parseQmdVersion("2.8.3"), patched: false });
  let probes = 0;
  const run: QmdPatchRunner = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (command === "npm" && args[0] === "pack") {
      const { writeFile: wf } = await import("node:fs/promises");
      await wf(path.join(args[args.indexOf("--pack-destination") + 1]!, "qmd-2.9.0.tgz"), "fake");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => {
      probes += 1;
      if (probes === 1) return before;
      if (probes === 2) return failed;
      return restored;
    },
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  const joined = calls.join("\n");
  assert.match(joined, /npm install -g @tobilu\/qmd@2\.9\.0(?! )/);
  assert.doesNotMatch(joined, /@tobilu\/qmd@@tobilu\/qmd/);
  assert.equal(result.installedVersion, "2.8.3");
  assert.equal(result.patched, false);
  assert.match(result.message, /post-install probe failed: version=2\.9\.0/);
});

test("ensureQmdPatchedBuild records a failed patch reversal", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false, searchPlan: false, memoryMap: false },
    patched: false,
  });
  const run: QmdPatchRunner = async (command, args) => {
    if (command === "git" && args.includes("--check") && args.some((arg) => arg.includes("vram-padding"))) {
      return { code: 1, stdout: "", stderr: "error: patch failed: llm.ts:120" };
    }
    if (command === "git" && args.includes("-R")) {
      return { code: 1, stdout: "", stderr: "error: apply -R rejected" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await ensureQmdPatchedBuild({
    probe: async () => stockProbe,
    run,
    cacheDir: await mkdtemp(path.join(os.tmpdir(), "qmd-cache-")),
    patchDir: defaultQmdPatchDir(),
    log: () => {},
  });
  assert.equal(result.rollback?.attempted, true);
  assert.equal(result.rollback?.ok, false);
  assert.match(result.rollback?.detail ?? "", /patch reversal failed/);
  assert.match(result.message, /patch failed: llm\.ts:120/);
});

test("defaultQmdPatchDir ships the five 2.9.0 patch files", async () => {
  const dir = defaultQmdPatchDir();
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(dir);
  for (const name of [
    "qmd-2.9.0-stdio-stdout.patch",
    "qmd-2.9.0-vram-padding.patch",
    "qmd-2.9.0-mcp-cancel.patch",
    "qmd-2.9.0-search-plan.patch",
    "qmd-2.9.0-mmap.patch",
  ]) {
    assert.ok(files.includes(name), `missing ${name} in ${dir}`);
  }
});
