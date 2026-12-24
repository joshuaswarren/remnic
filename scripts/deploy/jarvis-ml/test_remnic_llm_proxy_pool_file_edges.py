#!/usr/bin/env python3
"""What a pool file can hold that a request could not use, and what the proxy adds to a call's time."""
import contextlib
import importlib.util
import io
import json
import os
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", os.path.join(here, "remnic-llm-proxy.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Member(BaseHTTPRequestHandler):
    """Answers one vector per input, after `server.delay` seconds."""

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        server = self.server
        with server.count:
            server.now += 1
            server.peak = max(server.peak, server.now)
        # The path as it was sent: the base class would fold `//v1` into `/v1`.
        server.hits.append((self.requestline.split()[1], self.headers.get("Authorization")))
        time.sleep(server.delay)
        with server.count:
            server.now -= 1
        inputs = payload["input"] if isinstance(payload["input"], list) else [payload["input"]]
        data = json.dumps({"data": [{"index": i, "embedding": [0.0] * 4} for i, _ in enumerate(inputs)]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, _format, *_args):
        pass


# a member's field -> value no request could use -> text the reason must contain
UNUSABLE = {
    "key-with-a-line-break": ({"key": "hidden-a\r\nX-Extra: 1"}, "key must not hold a line break"),
    "key-no-header-can-carry": ({"key": "hidden-\u2603"}, "key holds characters"),
    "url-without-a-scheme": ({"url": "some-host:8080"}, "must be an http or https URL"),
    "url-of-another-scheme": ({"url": "file:///some-host/pool"}, "must be an http or https URL"),
    "url-without-a-host": ({"url": "http://"}, "must be an http or https URL"),
    "url-that-does-not-parse": ({"url": "http://[some-host"}, "not a valid URL"),
    "url-with-a-port-out-of-range": ({"url": "http://some-host:99999"}, "not a valid URL"),
    "url-with-a-blank-inside": ({"url": "http://some host:8080"}, "blanks or control characters"),
    "url-with-a-user-name": ({"url": "http://user:hidden-pw@127.0.0.1:8080"}, "user name or password"),
    "url-with-a-query": ({"url": "http://some-host:8080?x=1"}, "query or a fragment"),
    "weights-too-large-to-add-up": ({"weight": 10**400}, "weights of a pool's targets are too large"),
}


class PoolFileEdgesTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_proxy_module()  # fresh slots, cooldowns and counters for every test
        self.mod.EMBED_TIMEOUT_S, self.mod.EMBED_DEADLINE_S = 5.0, 20.0
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = tmp.name
        self.mod.POOL_FILE = self.mod.RECALL_POOL_FILE = ""
        self.mod.EMBED_POOL_FILE = os.path.join(tmp.name, "embed.json")
        self.member = ThreadingHTTPServer(("127.0.0.1", 0), _Member)
        self.member.hits, self.member.delay, self.member.count = [], 0.0, threading.Lock()
        self.member.now = self.member.peak = 0
        self.member_url = self.serve(self.member)
        self.url = self.serve(ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler))

    def serve(self, server):
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def pool(self, **member):
        with open(self.mod.EMBED_POOL_FILE, "w", encoding="utf-8") as fh:
            json.dump({"enabled": True, "model": "e", "dimensions": 4,
                       "members": [{"url": self.member_url, **member}]}, fh)

    def embed(self):
        req = urllib.request.Request(
            self.url + "/v1/embeddings", json.dumps({"model": "e", "input": "x"}).encode(),
            {"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=40) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    def health(self):
        with urllib.request.urlopen(self.url + "/health", timeout=20) as resp:
            return json.loads(resp.read())

    def burst(self, calls):
        """Peak number of calls the member held at once while `calls` callers asked together."""
        self.member.peak = 0
        threads = [threading.Thread(target=self.embed) for _ in range(calls)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return self.member.peak

    def test_a_value_no_request_could_use_is_reported_and_answered(self):
        # Each of these raised in the request and closed the caller's connection
        # without an answer, while /health and startup called the pool usable.
        for name, (member, expected) in UNUSABLE.items():
            with self.subTest(name):
                self.pool(**member)
                status, body = self.embed()
                self.assertEqual(status, 503)
                self.assertIn(expected, body["error"])
                health = self.health()
                self.assertIn(expected, health["pool_problems"]["embed_pool"])
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    self.mod.warn_unusable_pools()
                self.assertIn(expected, stderr.getvalue())
                # A key or password shows nowhere, and the reason does not quote the base.
                # /health names a member's host elsewhere, as it does for a usable pool.
                for text in (body["error"], json.dumps(health), stderr.getvalue()):
                    self.assertNotIn("hidden", text)
                for text in (body["error"], health["pool_problems"]["embed_pool"], stderr.getvalue()):
                    self.assertNotIn("some", text)
                self.assertEqual(self.member.hits, [])

    def test_duplicate_bases_are_refused_until_the_pool_file_is_fixed(self):
        with open(self.mod.EMBED_POOL_FILE, "w", encoding="utf-8") as fh:
            json.dump({"enabled": True, "model": "e", "dimensions": 4, "members": [
                {"base": self.member_url, "slots": 1},
                {"url": f" {self.member_url}/ ", "slots": 4},
            ]}, fh)

        status, body = self.embed()
        problem = "pool targets must have distinct bases"
        self.assertEqual(status, 503)
        self.assertIn(problem, body["error"])
        self.assertEqual(self.health()["pool_problems"]["embed_pool"], problem)
        self.assertEqual(self.member.hits, [])

        self.pool(slots=1)
        self.assertIsNone(self.health()["pool_problems"]["embed_pool"])
        self.assertEqual(self.embed()[0], 200)

    def test_blanks_around_a_key_or_a_base_are_no_part_of_it(self):
        # A key read from a file ends in a line break. It used to close the caller's connection.
        self.pool(url=f" {self.member_url}\n", key="sk-from-a-file\n")
        self.assertEqual(self.embed()[0], 200)
        self.assertEqual(self.member.hits, [("/v1/embeddings", "Bearer sk-from-a-file")])

    def test_a_slash_at_the_end_of_a_base_does_not_double_the_path(self):
        self.pool(url=self.member_url + "/")
        self.assertEqual(self.embed()[0], 200)
        self.assertEqual(self.member.hits[0][0], "/v1/embeddings")
        # /health counts the member under the same base the request used.
        self.member.delay = 0.6
        caller = threading.Thread(target=self.embed)
        caller.start()
        deadline = time.monotonic() + 10
        while self.health()["embed_pool"]["targets"][0]["in_flight"] != 1 and time.monotonic() < deadline:
            time.sleep(0.02)
        in_flight = self.health()["embed_pool"]["targets"][0]["in_flight"]
        caller.join()
        self.assertEqual(in_flight, 1)

    def test_a_host_with_two_addresses_is_reached_on_the_one_that_listens(self):
        # `localhost` is ::1 before 127.0.0.1 on most hosts, and the member listens on 127.0.0.1 only.
        port = self.member.server_address[1]
        real = socket.getaddrinfo

        def two_addresses(host, *args, **kwargs):
            if host != "two-addresses.test":
                return real(host, *args, **kwargs)
            return [
                (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", port, 0, 0)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port)),
            ]

        self.mod.socket.getaddrinfo = two_addresses
        self.addCleanup(setattr, self.mod.socket, "getaddrinfo", real)
        self.pool(url=f"http://two-addresses.test:{port}")
        self.assertEqual(self.embed()[0], 200)
        self.assertEqual(self.mod._target_down_until, {})

    def test_a_host_that_listens_nowhere_is_still_a_failed_member(self):
        port = self.member.server_address[1]
        self.member.shutdown()
        self.member.server_close()
        self.mod.FAIL_COOLDOWN_S = 60.0
        self.pool(url=f"http://localhost:{port}")
        status, body = self.embed()
        self.assertEqual((status, body["error"]), (503, "embed pool members unavailable; no fallback"))

    def test_changed_slots_count_for_the_next_call(self):
        # The file is read for every request, and /health showed the new number
        # at once. The member went on getting the old number of calls.
        self.member.delay = 0.3
        self.pool(slots=1)
        self.assertEqual(self.burst(4), 1)
        self.pool(slots=4)
        self.assertEqual(self.burst(4), 4)
        self.pool(slots=1)
        self.assertEqual(self.burst(4), 1)
        self.assertEqual(self.health()["embed_pool"]["targets"][0]["slots"], 1)

    def test_fewer_slots_start_no_call_while_more_than_that_are_running(self):
        target = {"base": "http://member", "slots": 3}
        slots = self.mod._target_semaphore("pool.json", target)
        self.assertTrue(all(slots.acquire(blocking=False) for _ in range(3)))
        slots = self.mod._target_semaphore("pool.json", {**target, "slots": 1})
        slots.release()
        slots.release()
        self.assertFalse(slots.acquire(blocking=False), "one call still runs, and one is the limit")
        slots.release()
        self.assertTrue(slots.acquire(blocking=False))
        slots.release()
        with self.assertRaises(ValueError):
            slots.release()

    def test_a_request_that_fails_inside_the_proxy_is_answered(self):
        # What http.client says about a header it refuses: the text quotes the key.
        text = "Invalid header value b'Bearer secret-key'"

        def fail(_handler, _payload):
            raise RuntimeError(text)

        self.mod.Handler._embed_via_pool = fail
        self.pool()
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            status, body = self.embed()
        self.assertEqual((status, body["error"]), (500, "the proxy failed on this request (RuntimeError)"))
        self.assertIn("POST /v1/embeddings failed: RuntimeError", stderr.getvalue())
        self.assertNotIn("secret", stderr.getvalue())
        # The proxy goes on serving.
        self.assertEqual(self.health()["pool_problems"]["embed_pool"], None)

    def test_the_answer_does_not_wait_for_the_callers_watcher(self):
        # Every call ended on a multiple of CANCEL_POLL: a member that answered in
        # 2 ms cost 100 ms through the proxy. A long poll here makes that plain on any host.
        self.mod.CANCEL_POLL = 3.0
        self.pool()
        took = []
        for _ in range(3):
            start = time.monotonic()
            self.assertEqual(self.embed()[0], 200)
            took.append(time.monotonic() - start)
        self.assertLess(min(took), 1.5, took)

    def test_a_caller_that_leaves_still_ends_the_call_to_the_member(self):
        self.member.delay = 30.0
        self.mod.EMBED_TIMEOUT_S = 25.0
        self.pool()
        host, port = self.url.removeprefix("http://").split(":")
        body = json.dumps({"model": "e", "input": "x"}).encode()
        caller = socket.create_connection((host, int(port)), timeout=10)
        caller.sendall(b"POST /v1/embeddings HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
                       + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
        deadline = time.monotonic() + 10
        while not self.member.hits and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(self.member.hits), 1)
        caller.close()
        while self.mod._health["embed_in_flight"] and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.mod._health["embed_in_flight"], 0, "the call went on after its caller had left")


if __name__ == "__main__":
    unittest.main()
