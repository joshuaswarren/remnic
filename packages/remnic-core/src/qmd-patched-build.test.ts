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
const CLI_JS_PATCHED = "// QMD_VRAM_PADDING_MB documented\n";
const CLI_JS_STOCK = "// cli bundle\n";

async function makeQmdPackage(options: {
  versionOutput?: string;
  llmJs?: string;
  cliJs?: string;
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
    markers: { vramPadding: true, stdoutJsonRpc: true, cancelCursor: true },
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
  });
});

test("probeQmdInstall reports patched=false for a stock package", async () => {
  const { bin } = await makeQmdPackage({ llmJs: STOCK_LLM_JS, cliJs: CLI_JS_STOCK });
  const probe = await probeQmdInstall({
    qmdPath: bin,
    run: versionRunner("qmd 2.9.0\n"),
  });
  assert.equal(probe.patched, false);
  assert.equal(probe.markers?.vramPadding, false);
  assert.equal(probe.markers?.stdoutJsonRpc, false);
  assert.equal(probe.markers?.cancelCursor, false);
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
      markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
      patched: false,
    }),
    "2.9.0",
  );
  assert.equal(plan.action, "build");
  if (plan.action === "build") {
    assert.equal(plan.release.commit, "aa247d0ee2e5dc3b83e1270714c0f06ca94e2514");
    assert.equal(plan.release.patches.length, 3);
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
      markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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
  assert.equal((joined.match(/ apply \S*qmd-2\.9\.0/g) ?? []).length, 3);
  assert.match(joined, /npm install -g .*qmd-2\.9\.0\.tgz/);
});

test("ensureQmdPatchedBuild fails cleanly when a build step exits nonzero", async () => {
  const stockProbe = probeWith({
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
    patched: false,
  });
  const staleProbe = probeWith({
    qmdPath: "/old/bin/qmd",
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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
    markers: { vramPadding: false, stdoutJsonRpc: false, cancelCursor: false },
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

test("defaultQmdPatchDir ships the three 2.9.0 patch files", async () => {
  const dir = defaultQmdPatchDir();
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(dir);
  for (const name of [
    "qmd-2.9.0-stdio-stdout.patch",
    "qmd-2.9.0-vram-padding.patch",
    "qmd-2.9.0-mcp-cancel.patch",
  ]) {
    assert.ok(files.includes(name), `missing ${name} in ${dir}`);
  }
});
