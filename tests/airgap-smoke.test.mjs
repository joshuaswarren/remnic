import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT_CODES, egressReceipt, isOutbound, wholeCalls } from "../scripts/airgap-smoke.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/airgap-smoke.mjs", import.meta.url));

// The smoke plants real attempts before each run; these hold the line-by-line judgement.
const inet = (address, port = 443) =>
  `7 connect(18, {sa_family=AF_INET, sin_port=htons(${port}), sin_addr=inet_addr("${address}")}, 16) = -1 ENETUNREACH (Network is unreachable)`;
const inet6 = (address) =>
  `7 connect(18, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "${address}", &sin6_addr), sin6_scope_id=0}, 28) = -1 ENETUNREACH (Network is unreachable)`;
const unix = (path, result) => `7 connect(18, {sa_family=AF_UNIX, sun_path="${path}"}, 110) = ${result}`;

test("an address off this machine is an outbound attempt, loopback is not", () => {
  assert.equal(isOutbound(inet("192.0.2.1")), true);
  assert.equal(isOutbound(inet("10.0.0.5")), true);
  assert.equal(isOutbound(inet6("2001:db8::1")), true);
  assert.equal(isOutbound(inet("127.0.0.1")), false);
  assert.equal(isOutbound(inet6("::1")), false);
  assert.equal(isOutbound(inet6("::ffff:127.0.0.1")), false);
  assert.equal(isOutbound(inet6("::ffff:192.0.2.1")), true);
});

test("a datagram to an address counts without a connect", () => {
  assert.equal(
    isOutbound(
      '7 sendto(3, ""..., 1, 0, {sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.1")}, 16) = 1'
    ),
    true
  );
});

test("every address in a datagram batch is judged", () => {
  const to = (address) =>
    `{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("${address}")}}}`;
  const batch = (...addresses) => `7 sendmmsg(3, [${addresses.map(to).join(", ")}], ${addresses.length}, 0) = 1`;
  assert.equal(isOutbound(batch("127.0.0.1", "192.0.2.1")), true);
  assert.equal(isOutbound(batch("192.0.2.1", "127.0.0.1")), true);
  assert.equal(isOutbound(batch("127.0.0.1", "127.0.0.2")), false);
});

test("a call split by another thread is judged whole, once", () => {
  const trace = [
    "7 sendmmsg(3,  <unfinished ...>",
    inet("127.0.0.1").replace(/^7/, "8"),
    '7 <... sendmmsg resumed>[{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("192.0.2.1")}}}], 1, 0) = 1',
    '9 connect(4, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("192.0.2.2")}, 16 <unfinished ...>',
  ].join("\n");
  const outbound = wholeCalls(trace).filter(isOutbound);
  assert.equal(outbound.length, 2);
  assert.match(outbound[0], /sendmmsg.*192\.0\.2\.1/);
  assert.match(outbound[1], /192\.0\.2\.2/);
});

test("a name lookup counts even when the resolver is on loopback", () => {
  assert.equal(isOutbound(inet("127.0.0.53", 53)), true);
  assert.equal(isOutbound(unix("/run/systemd/resolve/io.systemd.Resolve", "0")), true);
  // Nothing answered there, so the lookup goes on to DNS and is counted as that.
  assert.equal(isOutbound(unix("/var/run/nscd/socket", "-1 ENOENT (No such file or directory)")), false);
});

test("local sockets and other trace lines do not count", () => {
  assert.equal(isOutbound(unix("/tmp/app.sock", "0")), false);
  assert.equal(
    isOutbound('7 sendto(3, ""..., 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20'),
    false
  );
  assert.equal(isOutbound("7 +++ exited with 0 +++"), false);
});

test("only a counted zero from a run that succeeded passes", () => {
  const judge = (run) => {
    const { result, outboundCalls } = egressReceipt({ workload: "test", ...run });
    return [result, outboundCalls, EXIT_CODES[result]];
  };
  assert.deepEqual(judge({ status: 0, outbound: [] }), ["pass", 0, 0]);
  assert.deepEqual(judge({ status: 0, outbound: [inet("192.0.2.1")] }), ["fail", 1, 1]);
  assert.deepEqual(judge({ status: 1, outbound: [] }), ["fail", 0, 1]);
  assert.deepEqual(judge({ status: null, outbound: [] }), ["fail", 0, 1]);
  assert.deepEqual(judge({ error: "no completed trace" }), ["unproven", null, 2]);
});

test("a run that cannot count replaces an earlier receipt and does not claim zero", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "airgap-receipt-"));
  const file = path.join(dir, "receipt.json");
  try {
    writeFileSync(file, '{"result":"pass","outboundCalls":0}');
    // An empty PATH hides unshare and strace, whatever this host has installed.
    const run = spawnSync(process.execPath, [SCRIPT, "--receipt", file, "--", "tool", "--key=s3cret"], {
      env: { PATH: dir },
      encoding: "utf8",
    });
    assert.equal(run.status, 2, run.stderr);
    const text = readFileSync(file, "utf8");
    const receipt = JSON.parse(text);
    assert.equal(receipt.result, "unproven");
    assert.equal(receipt.outboundCalls, null);
    assert.match(receipt.error, /no completed trace/);
    assert.doesNotMatch(text, /s3cret/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bad argument stops the run instead of dropping the receipt", () => {
  for (const args of [["--receipt"], ["--receipt", "--", "true"], ["--reciept", "receipt.json"]]) {
    const run = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /needs a file|unknown argument/);
  }
});
