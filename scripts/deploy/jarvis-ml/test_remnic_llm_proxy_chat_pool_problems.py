#!/usr/bin/env python3
"""A chat call to an unusable pool file says why, like /health does (no external network).

Each case drives the real handler over loopback HTTP. The trained pool is the
one memory extraction uses, so its 503 is what extraction gets when the file
is the problem.
"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SECRET_KEY = "chat-pool-problem-test-key-must-not-leak"
UNSET = object()  # the pool file variable is empty
MISSING = object()  # the pool file is never written


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", os.path.join(here, "remnic-llm-proxy.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Upstream(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        with self.server.lock:
            self.server.hits += 1
        if self.path.endswith("/embeddings"):
            body = {"data": [{"index": 0, "embedding": [0.0, 1.0]}]}
        else:
            body = {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}
        payload = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):
        pass


class ChatPoolProblemsTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_proxy_module()  # fresh slot, cooldown and health state per test
        for name in ("PRIORITY_OPERATIONS", "RECALL_OPERATIONS"):
            saved = os.environ.pop(name, None)
            if saved is not None:
                self.addCleanup(os.environ.__setitem__, name, saved)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), _Upstream)
        self.upstream.hits = 0
        self.upstream.lock = threading.Lock()
        self.proxy = ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler)
        for server in (self.upstream, self.proxy):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
        self.upstream_base = f"http://127.0.0.1:{self.upstream.server_address[1]}"
        self.url = f"http://127.0.0.1:{self.proxy.server_address[1]}"
        self.good = {"enabled": True, "base": self.upstream_base, "model": "remnic-core", "key": SECRET_KEY}
        good_path = self._write("good", self.good)
        self.mod.POOL_FILE = self.mod.RECALL_POOL_FILE = good_path
        self.mod.EMBED_POOL_FILE = self._write("good-embed", {**self.good, "model": "embed-model"})

    def _write(self, name, content):
        if content is UNSET:
            return ""
        path = os.path.join(self.tmp.name, f"{name}.json")
        if content is MISSING:
            return path
        with open(path, "wb") as fh:
            fh.write(content if isinstance(content, bytes) else json.dumps(content).encode())
        return path

    def _call(self, path, body=None, operation=None):
        headers = {"Content-Type": "application/json"}
        if operation:
            headers["X-Remnic-Operation"] = operation
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, headers=headers, method="POST" if data else "GET")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode())

    def _chat(self, operation):
        return self._call("/v1/chat/completions", {"model": "m", "messages": [{"role": "user", "content": "ping"}]},
                          operation)

    def _embed(self):
        return self._call("/v1/embeddings", {"model": "m", "input": "ping"})

    def _health(self):
        return self._call("/health")[1]

    def _unusable_files(self):
        return [
            ("unset", UNSET, "is not set"),
            ("missing", MISSING, "does not exist"),
            ("not-json", b'{"enabled": true, "key": "' + SECRET_KEY.encode(), "is not valid JSON"),
            ("not-an-object", [self.good], "must hold a JSON object"),
            ("disabled", {**self.good, "enabled": False}, "is not enabled"),
            ("no-base", {"enabled": True, "model": "remnic-core", "key": SECRET_KEY}, "lists no base, targets or members"),
        ]

    def test_chat_503_ends_with_the_reason_health_gives(self):
        lanes = (
            ("trained", "POOL_FILE", "pool", "extraction",
             "trained pool missing or disabled; trained-model-only policy forbids fallback ("),
            ("recall", "RECALL_POOL_FILE", "recall_pool", "recall",
             "recall pool missing or disabled; recall ops must not use the trained extraction pool (no fallback): "),
        )
        for lane, variable, field, operation, prefix in lanes:
            for name, content, expected in self._unusable_files():
                with self.subTest(lane=lane, case=name):
                    saved = getattr(self.mod, variable)
                    path = self._write(f"{lane}-{name}", content)
                    setattr(self.mod, variable, path)
                    try:
                        status, body = self._chat(operation)
                        problem = self._health()["pool_problems"][field]
                    finally:
                        setattr(self.mod, variable, saved)
                    self.assertEqual(status, 503, body)
                    self.assertIn(variable, problem)
                    self.assertIn(expected, problem)
                    # The client matches "pool missing or disabled" as a configuration error.
                    closing = ")" if lane == "trained" else ""
                    self.assertEqual(body["error"], f"{prefix}{problem}{closing}")
                    text = json.dumps(body)
                    self.assertNotIn(SECRET_KEY, text)
                    self.assertNotIn(self.upstream_base, text)
                    self.assertNotIn(self.tmp.name, text)
        self.assertEqual(self.upstream.hits, 0, "a refused pool must not reach an upstream")

    def test_a_refused_target_keeps_its_own_reason(self):
        self.mod.POOL_FILE = self._write("slots-text", {**self.good, "slots": "x"})
        status, body = self._chat("extraction")
        self.assertEqual(status, 503, body)
        self.assertEqual(
            body["error"],
            "trained pool missing or disabled; trained-model-only policy forbids fallback "
            "(a pool target's slots and weight must be whole numbers)",
        )

    def test_usable_pools_still_serve(self):
        self.assertEqual(self._chat("extraction")[0], 200)
        self.assertEqual(self._chat("recall")[0], 200)
        self.assertEqual(self._embed()[0], 200)
        self.assertEqual(self._health()["pool_problems"], {"pool": None, "recall_pool": None, "embed_pool": None})

    def test_embed_dimensions_that_are_not_a_number_refuse_the_pool(self):
        reason = "an embed pool's dimensions must be a number of at least 1"
        for name, dimensions in (("text", "768"), ("flag", True), ("list", [768]), ("negative", -2)):
            with self.subTest(case=name):
                self.mod.EMBED_POOL_FILE = self._write(f"dims-{name}", {**self.good, "dimensions": dimensions})
                status, body = self._embed()
                self.assertEqual((status, body["error"]), (503, f"embed pool missing or disabled ({reason})"))
                self.assertEqual(self._health()["pool_problems"]["embed_pool"], reason)
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    self.mod.warn_unusable_pools()
                self.assertEqual(stderr.getvalue(),
                                 f"remnic-llm-proxy: POST /v1/embeddings will answer 503: {reason}\n")
        self.assertEqual(self.upstream.hits, 0, "a refused pool must not reach an upstream")

    def test_embed_dimensions_that_are_a_number_or_unset_still_serve(self):
        # The upstream answers with vectors of length 2.
        for name, pool in (("two", {**self.good, "dimensions": 2}), ("two-float", {**self.good, "dimensions": 2.0}),
                           ("zero", {**self.good, "dimensions": 0}), ("null", {**self.good, "dimensions": None})):
            with self.subTest(case=name):
                self.mod.EMBED_POOL_FILE = self._write(f"dims-{name}", pool)
                self.assertEqual(self._embed()[0], 200)
                self.assertIsNone(self._health()["pool_problems"]["embed_pool"])


if __name__ == "__main__":
    unittest.main()
