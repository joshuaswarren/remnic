import assert from "node:assert/strict";
import test from "node:test";

import { isOutbound } from "../scripts/airgap-smoke.mjs";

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
