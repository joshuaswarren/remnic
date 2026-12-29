#!/usr/bin/env node
/**
 * Air-gapped smoke: run the built server with no network and no model key, and
 * fail if anything it starts tries to leave the machine.
 *
 *   node scripts/airgap-smoke.mjs             the smoke
 *   node scripts/airgap-smoke.mjs -- CMD ...  count the outbound attempts of CMD
 *
 * The run gets its own network namespace whose only interface is loopback, so
 * nothing can get out. strace follows every process and thread in it, native
 * code included, and records each attempt, so an error the caller swallows
 * still counts. Name lookups count too, whatever address the resolver has.
 *
 * Before the smoke, the counter must catch planted attempts. Exit codes: 0 no
 * attempt; 1 the smoke failed or something tried to leave; 2 attempts cannot be
 * counted on this host, so nothing is proven.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SERVER_BIN = path.join(path.dirname(SELF), "..", "packages", "remnic-server", "bin", "remnic-server.js");
const PORT = 4318;
const TOKEN = "airgap-smoke";

const CALLS = "connect,sendto,sendmsg,sendmmsg";
const ENTRY = /\b(?:connect|sendto|sendmsg|sendmmsg)\(/;
const ADDRESS = /inet_(?:addr|pton)\((?:AF_INET6, )?"([^"]+)"/g;
const DNS_PORT = /sin6?_port=htons\(53\)/;
// The host's resolver daemons would look a name up for us, out of sight. When none
// answers, the caller falls back to DNS, and that is counted instead.
const RESOLVER_SOCKET = /sun_path="[^"]*(?:systemd\/resolve|nscd)/;

/** Whether a trace line is an attempt to reach something off this machine. */
export function isOutbound(line) {
  if (!ENTRY.test(line)) return false;
  if (RESOLVER_SOCKET.test(line)) return !line.includes(" = -1 ");
  if (DNS_PORT.test(line)) return true;
  // One sendmmsg can name many addresses. None at all means a Unix or netlink
  // socket, or a send on a socket whose connect was judged already.
  return [...line.matchAll(ADDRESS)].some(([, address]) => !/^(?:127\.|::1$|::ffff:127\.)/.test(address));
}

/** The trace's calls, one per line: strace splits a call in two when another thread interrupts it. */
export function wholeCalls(trace) {
  const unfinished = new Map();
  const calls = [];
  for (const line of trace.split("\n")) {
    const pid = line.split(" ", 1)[0];
    const resumed = /<\.\.\. \w+ resumed>(.*)$/.exec(line);
    if (line.endsWith("<unfinished ...>")) {
      unfinished.set(pid, line.slice(0, -"<unfinished ...>".length));
    } else if (resumed && unfinished.has(pid)) {
      calls.push(unfinished.get(pid) + resumed[1]);
      unfinished.delete(pid);
    } else {
      calls.push(line);
    }
  }
  return [...calls, ...unfinished.values()]; // killed mid-call: still an attempt
}

/** Run a command with loopback only. Returns its exit status and every outbound attempt. */
export function runAirgapped(command, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "remnic-airgap-trace-"));
  const trace = path.join(dir, "trace");
  try {
    const result = spawnSync(
      "unshare",
      [
        "--user",
        "--map-root-user",
        "--net",
        "sh",
        "-c",
        'ip link set lo up && exec "$@"',
        "sh",
        "strace",
        "-f",
        "--seccomp-bpf",
        "-q",
        "-v", // without it, sendmmsg addresses print as [...]
        "-s0",
        "-e",
        "signal=none",
        `--trace=${CALLS},io_uring_setup`,
        // io_uring would connect without a syscall for strace to see.
        "--inject=io_uring_setup:error=ENOSYS",
        `--output=${trace}`,
        "--",
        ...command,
      ],
      // strace ignores SIGTERM.
      { stdio: "inherit", timeout: 180_000, killSignal: "SIGKILL", ...options }
    );
    let lines = [];
    try {
      lines = wholeCalls(readFileSync(trace, "utf8"));
    } catch {
      // Reported below: no trace is not the same as no attempts.
    }
    if (!lines.some((line) => line.includes("+++ exited with "))) {
      throw new Error(`no completed trace: ${result.error?.message ?? "unshare, ip or strace failed"}`);
    }
    return { status: result.status, outbound: lines.filter(isOutbound) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Plant one attempt of each kind, errors swallowed, next to a loopback one that must not count. */
export function checkCounter() {
  const planted = `
    const quiet = (socket) => socket.on("error", () => {});
    quiet(require("net").connect(443, "192.0.2.1"));
    quiet(require("net").connect(443, "2001:db8::1"));
    quiet(require("net").connect(9, "127.0.0.1"));
    require("dns").lookup("airgap-smoke.example", () => {});
    fetch("http://192.0.2.2/").catch(() => {});`;
  const { outbound } = runAirgapped([process.execPath, "-e", planted]);
  const kinds = { IPv4: /"192\.0\.2\.1"/, IPv6: /"2001:db8::1"/, fetch: /"192\.0\.2\.2"/ };
  const missed = Object.keys(kinds).filter((kind) => !outbound.some((line) => kinds[kind].test(line)));
  if (!outbound.some((line) => RESOLVER_SOCKET.test(line) || DNS_PORT.test(line))) missed.push("DNS");
  if (missed.length > 0) throw new Error(`the counter missed its own planted ${missed.join(", ")} attempt`);
  if (outbound.some((line) => /htons\(9\)/.test(line))) throw new Error("the counter counted a loopback connection");
}

async function api(method, route, body) {
  const response = await fetch(`http://127.0.0.1:${PORT}/engram/v1/${route}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route}: HTTP ${response.status} ${text}`);
  return text;
}

/** Start the server as a user would, store a memory, and recall it. */
async function workload() {
  const home = mkdtempSync(path.join(os.tmpdir(), "remnic-airgap-"));
  const config = path.join(home, "remnic.config.json");
  writeFileSync(
    config,
    JSON.stringify({
      remnic: { memoryDir: path.join(home, "memory"), openaiApiKey: false },
      // QMD may not be installed: open after its first failed warm-up, not a minute later.
      server: { readinessDegradedAfterAttempts: 1 },
    })
  );
  // A fresh home, and no provider key or REMNIC_* setting from the caller.
  const env = { PATH: process.env.PATH, HOME: home, REMNIC_AUTH_TOKEN: TOKEN };
  const server = spawn(
    process.execPath,
    [SERVER_BIN, "--config", config, "--host", "127.0.0.1", "--port", String(PORT)],
    { env, cwd: home, stdio: "inherit" }
  );
  const exited = new Promise((resolve) => server.once("exit", (code, signal) => resolve(code ?? signal)));
  try {
    const deadline = Date.now() + 90_000;
    while (
      !(await api("GET", "health").then(
        () => true,
        () => false
      ))
    ) {
      if (server.exitCode !== null) throw new Error(`the server exited with ${server.exitCode}`);
      if (Date.now() > deadline) throw new Error("the server did not become healthy");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const fact = "The Tamarind lighthouse keeps its spare lamp in the north cellar.";
    await api("POST", "memories", { content: fact, category: "fact" });
    const recalled = await api("POST", "recall", { query: "Where is the Tamarind lighthouse spare lamp?" });
    if (!recalled.includes("north cellar")) throw new Error(`recall did not return the stored memory: ${recalled}`);
    console.log("airgap-smoke: stored a memory and recalled it");
  } finally {
    server.kill("SIGTERM");
    await exited;
    rmSync(home, { recursive: true, force: true });
  }
  const status = await exited;
  if (status !== 0) throw new Error(`the server did not shut down cleanly: ${status}`);
}

function main(argv) {
  try {
    checkCounter();
  } catch (error) {
    console.error(`airgap-smoke: ERROR: outbound attempts cannot be counted: ${error.message}`);
    return 2;
  }
  const command = argv[0] === "--" ? argv.slice(1) : [process.execPath, SELF, "--workload"];
  const { status, outbound } = runAirgapped(command);
  for (const line of outbound) console.error(`  blocked: ${line}`);
  const failed = status !== 0 || outbound.length > 0;
  console.log(`airgap-smoke: ${failed ? "FAIL" : "PASS"}: ${outbound.length} outbound calls, exit status ${status}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "--workload") await workload();
  else process.exitCode = main(process.argv.slice(2));
}
