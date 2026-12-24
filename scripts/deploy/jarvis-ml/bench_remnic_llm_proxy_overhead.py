#!/usr/bin/env python3
"""What the proxy adds to one embeddings call: the same call sent to a member and through the proxy.

Run from the repo root:
  python3 scripts/deploy/jarvis-ml/bench_remnic_llm_proxy_overhead.py [--calls N] [--member-ms MS]... [--budget-ms N]

The member is a stand-in on the loopback address that answers one 768-number
vector after `--member-ms`. Both ways are called in turns, so they see the same
host. Exits non-zero when the proxy adds more than the budget at the median.

Before the watcher of a caller's connection was woken at the end of a call, the
proxy added 60 to 100 ms: every call ended on a multiple of CANCEL_POLL.
"""
import argparse
import importlib.util
import json
import os
import statistics
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DIMENSIONS = 768


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", os.path.join(here, "remnic-llm-proxy.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Member(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        time.sleep(self.server.delay_s)
        data = json.dumps({"data": [{"index": 0, "embedding": [0.0] * DIMENSIONS}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, _format, *_args):
        pass


def serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


def call_ms(base):
    req = urllib.request.Request(
        base + "/v1/embeddings", json.dumps({"model": "e", "input": "what did we decide about the proxy"}).encode(),
        {"Content-Type": "application/json"})
    start = time.perf_counter()
    with urllib.request.urlopen(req, timeout=60) as resp:
        resp.read()
    return (time.perf_counter() - start) * 1000


def p95(samples):
    ordered = sorted(samples)
    return ordered[max(0, round(len(ordered) * 0.95) - 1)]


def measure(calls, member_ms):
    """One row per member time: medians and p95 of both ways, and what the proxy adds at the median."""
    mod = load_proxy_module()
    member, member_url = serve(_Member)
    rows = []
    with tempfile.TemporaryDirectory() as tmp:
        mod.EMBED_POOL_FILE = os.path.join(tmp, "embed.json")
        with open(mod.EMBED_POOL_FILE, "w", encoding="utf-8") as fh:
            json.dump({"enabled": True, "model": "e", "dimensions": DIMENSIONS, "members": [{"url": member_url}]}, fh)
        proxy, proxy_url = serve(mod.Handler)
        try:
            for ms in member_ms:
                member.delay_s = ms / 1000
                direct, proxied = [], []
                for _ in range(calls):
                    direct.append(call_ms(member_url))
                    proxied.append(call_ms(proxy_url))
                rows.append({
                    "member_ms": ms,
                    "direct_p50": statistics.median(direct), "direct_p95": p95(direct),
                    "proxied_p50": statistics.median(proxied), "proxied_p95": p95(proxied),
                    "added_p50": statistics.median(proxied) - statistics.median(direct),
                })
        finally:
            for server in (proxy, member):
                server.shutdown()
                server.server_close()
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--calls", type=int, default=40, help="calls per way and member time (default 40)")
    parser.add_argument("--member-ms", type=float, action="append",
                        help="time the member takes to answer; may be given several times (default 0, 15, 40, 130)")
    parser.add_argument("--budget-ms", type=float, default=25.0,
                        help="most the proxy may add at the median (default 25)")
    args = parser.parse_args()
    if args.calls < 1:
        parser.error("--calls must be 1 or more")
    member_ms = args.member_ms or [0.0, 15.0, 40.0, 130.0]
    if any(ms < 0 for ms in member_ms):
        parser.error("--member-ms must be 0 or more")
    rows = measure(args.calls, member_ms)
    print(f"{args.calls} calls per row, times in ms; budget for what the proxy adds at the median: {args.budget_ms:g}")
    print(f"{'':6}{'member':>8}{'direct p50':>12}{'p95':>8}{'proxy p50':>12}{'p95':>8}{'added':>8}")
    over = False
    for row in rows:
        verdict = "OVER" if row["added_p50"] > args.budget_ms else "ok"
        over = over or verdict == "OVER"
        print(f"{verdict:6}{row['member_ms']:8.0f}{row['direct_p50']:12.1f}{row['direct_p95']:8.1f}"
              f"{row['proxied_p50']:12.1f}{row['proxied_p95']:8.1f}{row['added_p50']:8.1f}")
    return 1 if over else 0


if __name__ == "__main__":
    sys.exit(main())
