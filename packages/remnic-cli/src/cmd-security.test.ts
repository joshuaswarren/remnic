/**
 * Standalone-CLI wiring for `remnic security quarantine-untrusted` and
 * `remnic security heal-untrusted-quarantine` (#1955, review follow-up).
 *
 * Drives the real `remnic` dispatcher through `runCli` against a temp memory
 * store and config, proving both subcommands resolve (instead of falling into
 * the unknown-subcommand error) and honour their flags end to end.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "./run-cli.js";

function configRecord(memoryDir: string) {
  return {
    openaiApiKey: "sk-test",
    memoryDir,
    workspaceDir: path.join(memoryDir, "workspace"),
    qmdEnabled: false,
    embeddingFallbackEnabled: false,
    chunkingEnabled: false,
    namespacesEnabled: false,
  };
}

function memoryMarkdown(id: string, origin: string, tags: string[] = []): string {
  const timestamp = "2026-12-20T12:00:00.000Z";
  return [
    "---",
    `id: ${id}`,
    "category: fact",
    `created: ${timestamp}`,
    `updated: ${timestamp}`,
    "source: test",
    "confidence: 0.8",
    "confidenceTier: explicit",
    `tags: [${tags.map((tag) => `"${tag}"`).join(", ")}]`,
    `origin: ${origin}`,
    "---",
    `content for ${id}`,
    "",
  ].join("\n");
}

async function writeMemoryFile(
  memoryDir: string,
  id: string,
  origin: string,
  tags: string[] = [],
): Promise<void> {
  const filePath = path.join(memoryDir, "facts", "2026-12-20", `${id}.md`);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, memoryMarkdown(id, origin, tags), "utf8");
}

interface CliEnv {
  configPath: string;
  memoryDir: string;
  home: string;
}

async function makeCliEnv(): Promise<CliEnv> {
  const root = await mkdtemp(path.join(tmpdir(), "remnic-cli-security-"));
  const memoryDir = path.join(root, "memories");
  await mkdir(memoryDir, { recursive: true });
  const configPath = path.join(root, "remnic.config.json");
  await writeFile(configPath, JSON.stringify(configRecord(memoryDir)), "utf8");
  return { configPath, memoryDir, home: root };
}

function cliEnv(env: CliEnv) {
  return {
    REMNIC_CONFIG_PATH: env.configPath,
    REMNIC_MEMORY_DIR: env.memoryDir,
    HOME: env.home,
    USERPROFILE: env.home,
  };
}

test("security heal-untrusted-quarantine rejects an option token as the --ids operand", async () => {
  const env = await makeCliEnv();
  try {
    for (const rest of [
      ["--ids", "--write"],
      ["--ids", "--json"],
    ]) {
      const result = await runCli(["security", "heal-untrusted-quarantine", ...rest], {
        env: cliEnv(env),
      });
      assert.equal(result.exitCode, 1, `${rest.join(" ")} must fail fast`);
      assert.match(result.stderr, /--ids requires a comma-separated value/);
    }
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security heal-untrusted-quarantine rejects repeated --ids flags", async () => {
  const env = await makeCliEnv();
  try {
    const result = await runCli(
      ["security", "heal-untrusted-quarantine", "--ids", "a", "--ids", "b", "--write", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(result.exitCode, 1, "repeated --ids must fail fast");
    assert.match(result.stderr, /--ids may be given only once/);
    assert.equal(result.stdout, "");
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security audit-memory rejects repeated --since flags", async () => {
  const env = await makeCliEnv();
  try {
    const result = await runCli(
      ["security", "audit-memory", "--since", "2026-01-01", "--since", "2026-02-01", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(result.exitCode, 1, "repeated --since must fail fast");
    assert.match(result.stderr, /--since may be given only once/);
    assert.equal(result.stdout, "");
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security quarantine-untrusted is dispatched by the standalone CLI", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    await writeMemoryFile(env.memoryDir, "import-row", "import:documents");
    await writeMemoryFile(env.memoryDir, "user-row", "user");

    const result = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(result.exitCode, 0, `quarantine-untrusted failed: ${result.stderr}`);
    // SAFETY: the CLI's --json path prints the quarantine sweep report serialized by the command.
    const report = JSON.parse(result.stdout) as {
      dryRun: boolean;
      untrustedMatches: number;
      quarantinedMemoryIds: string[];
    };
    assert.equal(report.dryRun, false);
    assert.equal(report.untrustedMatches, 2);
    assert.deepEqual([...report.quarantinedMemoryIds].sort(), ["connector-row", "import-row"]);
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security quarantine-untrusted honors an operator-configured untrustedOrigins list", async () => {
  const env = await makeCliEnv();
  try {
    await writeFile(
      env.configPath,
      JSON.stringify({ ...configRecord(env.memoryDir), untrustedOrigins: ["user"] }),
      "utf8",
    );
    await writeMemoryFile(env.memoryDir, "user-row", "user");
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");

    const result = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(result.exitCode, 0, `quarantine-untrusted failed: ${result.stderr}`);
    // SAFETY: the CLI's --json path prints the quarantine sweep report serialized by the command.
    const report = JSON.parse(result.stdout) as {
      untrustedMatches: number;
      quarantinedMemoryIds: string[];
    };
    // The configured list replaces the sweep default: `user` matches, while
    // the default `connector:*` row does not.
    assert.equal(report.untrustedMatches, 1);
    assert.deepEqual(report.quarantinedMemoryIds, ["user-row"]);
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security heal-untrusted-quarantine --ids narrows the heal to the named memory", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    await writeMemoryFile(env.memoryDir, "import-row", "import:documents");
    const sweep = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(sweep.exitCode, 0, `sweep failed: ${sweep.stderr}`);

    const heal = await runCli(
      ["security", "heal-untrusted-quarantine", "--write", "--ids", "connector-row", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(heal.exitCode, 0, `heal --ids failed: ${heal.stderr}`);
    // SAFETY: the CLI's --json path prints the heal report serialized by the command.
    const report = JSON.parse(heal.stdout) as { healedMemoryIds: string[] };
    assert.deepEqual(report.healedMemoryIds, ["connector-row"]);
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security heal-untrusted-quarantine accepts --ids=value without healing every row", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    await writeMemoryFile(env.memoryDir, "import-row", "import:documents");
    const sweep = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(sweep.exitCode, 0, `sweep failed: ${sweep.stderr}`);

    const heal = await runCli(
      ["security", "heal-untrusted-quarantine", "--write", "--ids=connector-row", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(heal.exitCode, 0, `heal --ids= failed: ${heal.stderr}`);
    // SAFETY: the CLI's --json path prints the heal report serialized by the command.
    const report = JSON.parse(heal.stdout) as { healedMemoryIds: string[] };
    assert.deepEqual(report.healedMemoryIds, ["connector-row"]);
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security rejects an unrecognized option before healing anything", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    const sweep = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(sweep.exitCode, 0, `sweep failed: ${sweep.stderr}`);

    const heal = await runCli(
      ["security", "heal-untrusted-quarantine", "--write", "--id=connector-row", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(heal.exitCode, 1);
    assert.match(heal.stderr, /Unknown option/);
    assert.equal(heal.stdout, "");
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security rejects =value assignments on boolean switches without writing", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    const memoryPath = path.join(env.memoryDir, "facts", "2026-12-20", "connector-row.md");
    const before = await readFile(memoryPath, "utf8");
    for (const rest of [
      ["quarantine-untrusted", "--write=false", "--json"],
      ["audit-memory", "--quarantine=false", "--json"],
      ["heal-untrusted-quarantine", "--write=false", "--json"],
    ]) {
      const result = await runCli(["security", ...rest], { env: cliEnv(env) });
      assert.equal(result.exitCode, 1, `${rest.join(" ")} must fail fast`);
      assert.match(result.stderr, /Unknown option/);
      assert.equal(result.stdout, "");
    }
    assert.equal(await readFile(memoryPath, "utf8"), before, "a rejected switch must not write");
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security heal rejects short flags and bare positional tokens before healing anything", async () => {
  const env = await makeCliEnv();
  try {
    await writeMemoryFile(env.memoryDir, "connector-row", "connector:calendar");
    await writeMemoryFile(env.memoryDir, "import-row", "import:documents");
    const sweep = await runCli(["security", "quarantine-untrusted", "--write", "--json"], {
      env: cliEnv(env),
    });
    assert.equal(sweep.exitCode, 0, `sweep failed: ${sweep.stderr}`);

    const rejected: { rest: string[]; pattern: RegExp }[] = [
      { rest: ["-i", "connector-row", "--write", "--json"], pattern: /Unknown option/ },
      { rest: ["connector-row", "--write", "--json"], pattern: /Unexpected argument/ },
      { rest: ["--write", "--ids", "connector-row", "import-row", "--json"], pattern: /Unexpected argument/ },
    ];
    for (const { rest, pattern } of rejected) {
      const heal = await runCli(["security", "heal-untrusted-quarantine", ...rest], {
        env: cliEnv(env),
      });
      assert.equal(heal.exitCode, 1, `${rest.join(" ")} must fail fast`);
      assert.match(heal.stderr, pattern);
      assert.equal(heal.stdout, "");
    }

    // Nothing was healed by the rejected invocations: both swept rows remain candidates.
    const heal = await runCli(
      ["security", "heal-untrusted-quarantine", "--write", "--json"],
      { env: cliEnv(env) },
    );
    assert.equal(heal.exitCode, 0, `heal failed: ${heal.stderr}`);
    // SAFETY: the CLI's --json path prints the heal report serialized by the command.
    const report = JSON.parse(heal.stdout) as { healedMemoryIds: string[] };
    assert.deepEqual([...report.healedMemoryIds].sort(), ["connector-row", "import-row"]);
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});

test("security rejects an unknown subcommand with usage", async () => {
  const env = await makeCliEnv();
  try {
    const unknown = await runCli(["security", "not-a-subcommand"], { env: cliEnv(env) });
    assert.equal(unknown.exitCode, 1);
    for (const subcommand of ["audit-memory", "quarantine-untrusted", "heal-untrusted-quarantine"]) {
      assert.ok(unknown.stderr.includes(subcommand), `usage should mention ${subcommand}`);
    }
  } finally {
    await rm(env.home, { recursive: true, force: true });
  }
});
