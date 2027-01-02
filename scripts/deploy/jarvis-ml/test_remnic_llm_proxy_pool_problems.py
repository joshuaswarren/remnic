#!/usr/bin/env python3
"""An unusable pool file must say why: in the 503, in /health and at startup."""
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
from http.server import ThreadingHTTPServer


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", os.path.join(here, "remnic-llm-proxy.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# file content (None: no such file) -> text the reason must contain
BROKEN_FILES = {
    "missing": (None, "does not exist"),
    "not-json": ("{oops", "not valid JSON"),
    "not-an-object": ('["http://upstream-secret"]', "must hold a JSON object"),
    "disabled": ('{"enabled": false, "base": "http://upstream-secret"}', "is not enabled"),
    "unset-switch": ('{"base": "http://upstream-secret"}', "is not enabled"),
    "quoted-disabled": ('{"enabled": "false", "base": "http://upstream-secret"}', "enabled must be a boolean"),
    "numeric-enabled": ('{"enabled": 1, "base": "http://upstream-secret"}', "enabled must be a boolean"),
    "no-members": ('{"enabled": true, "key": "secret-key"}', "lists no base, targets or members"),
    "nested-too-deep": ("[" * 100_000 + "]" * 100_000, ("not valid JSON", "must hold a JSON object")),
}

# enabled pool with a value of the wrong type -> text the reason must contain
WRONG_TYPES = {
    "slots-text": ({"members": [{"url": "http://h", "slots": "x"}]}, "slots and weight"),
    "slots-list": ({"members": [{"url": "http://h", "slots": [1]}]}, "slots and weight"),
    "slots-negative": ({"members": [{"url": "http://h", "slots": -1}]}, "at least 1"),
    "slots-zero": ({"base": "http://h", "slots": 0}, "at least 1"),
    "slots-fraction": ({"members": [{"url": "http://h", "slots": 1.5}]}, "slots and weight"),
    "slots-bool": ({"members": [{"url": "http://h", "slots": True}]}, "slots and weight"),
    "weight-fraction": ({"members": [{"url": "http://h", "weight": 1.5}]}, "slots and weight"),
    "weight-bool": ({"members": [{"url": "http://h", "weight": False}]}, "slots and weight"),
    "weight-infinite": ({"members": [{"url": "http://h", "weight": float("inf")}]}, "slots and weight"),
    "base-number": ({"base": 123}, "base must be a string"),
    "url-list": ({"members": [{"url": ["http://h"]}]}, "base must be a string"),
    "model-list": ({"members": [{"url": "http://h", "model": ["m"]}]}, "model must be a string"),
    "dimensions-text": ({"base": "http://h", "dimensions": "768"}, "dimensions must be a whole number"),
    "dimensions-fraction": ({"base": "http://h", "dimensions": 768.5}, "dimensions must be a whole number"),
    "dimensions-true": ({"base": "http://h", "dimensions": True}, "dimensions must be a whole number"),
    "members-number": ({"members": 42}, "must be a list"),
    "members-object": ({"members": {"a": 1}}, "must be a list"),
    "member-text": ({"members": ["http://h"]}, "has no base"),
}


class PoolProblemsTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_proxy_module()
        self.mod.POOL_FILE = ""
        self.mod.RECALL_POOL_FILE = ""
        self.mod.EMBED_POOL_FILE = ""
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.proxy = ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler)
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()
        self.addCleanup(self.proxy.server_close)
        self.addCleanup(self.proxy.shutdown)
        self.base = f"http://127.0.0.1:{self.proxy.server_address[1]}"

    def _write(self, name, content):
        path = os.path.join(self.tmp.name, f"{name}.json")
        if content is not None:
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(content)
        return path

    def _embed_error(self):
        req = urllib.request.Request(
            f"{self.base}/v1/embeddings", data=b'{"input": "x"}',
            headers={"Content-Type": "application/json"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(caught.exception.code, 503)
        return json.loads(caught.exception.read())["error"]

    def _health(self):
        with urllib.request.urlopen(f"{self.base}/health", timeout=10) as resp:
            return json.loads(resp.read())

    def test_unset_embed_pool_names_the_variable(self):
        self.assertIn("EMBED_POOL_FILE is not set", self._embed_error())
        self.assertEqual(self._health()["pool_problems"]["embed_pool"], "EMBED_POOL_FILE is not set")

    def test_each_broken_file_reports_its_own_reason(self):
        for name, (content, expected) in BROKEN_FILES.items():
            want = (expected,) if isinstance(expected, str) else expected
            with self.subTest(name):
                self.mod.EMBED_POOL_FILE = self._write(name, content)
                health = self._health()
                problem = health["pool_problems"]["embed_pool"]
                self.assertIsNotNone(problem)
                self.assertTrue(any(e in problem for e in want), (name, health))
                self.assertIsNone(health["embed_pool"])
                error = self._embed_error()
                self.assertTrue(any(e in error for e in want), (name, error))
                for text in (error, json.dumps(health)):
                    self.assertNotIn("secret", text)
                    self.assertNotIn(self.tmp.name, text)

    def test_non_object_file_does_not_break_health_for_any_pool(self):
        path = self._write("list", "[]")
        for var, field in (("POOL_FILE", "pool"), ("RECALL_POOL_FILE", "recall_pool")):
            with self.subTest(var):
                setattr(self.mod, var, path)
                self.assertIn("must hold a JSON object", self._health()["pool_problems"][field])

    def test_refused_pool_is_a_problem_and_a_good_one_is_not(self):
        mixed = {"enabled": True, "members": [
            {"url": "http://127.0.0.1:1", "model": "a"}, {"url": "http://127.0.0.1:2", "model": "b"}]}
        self.mod.EMBED_POOL_FILE = self._write("mixed", json.dumps(mixed))
        self.assertIn("different models", self._health()["pool_problems"]["embed_pool"])
        good = {"enabled": True, "model": "a", "members": [{"url": "http://127.0.0.1:1"}]}
        self.mod.EMBED_POOL_FILE = self._write("good", json.dumps(good))
        self.assertIsNone(self._health()["pool_problems"]["embed_pool"])

    def test_wrong_types_are_reported_and_never_raise(self):
        for name, (pool, expected) in WRONG_TYPES.items():
            with self.subTest(name):
                self.mod.EMBED_POOL_FILE = self._write(name, json.dumps({"enabled": True, **pool}))
                self.assertIn(expected, self._health()["pool_problems"]["embed_pool"] or "")
                self.assertIn(expected, self._embed_error())
                # Startup runs the same check: one bad pool must not stop the others being served.
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    self.mod.warn_unusable_pools()
                self.assertIn(expected, stderr.getvalue())

    def test_unparseable_url_does_not_break_health(self):
        self.mod.EMBED_POOL_FILE = self._write("bad-url", json.dumps({"enabled": True, "base": "http://[bad"}))
        self.assertIsNone(self._health()["embed_pool"]["base_host"])

    def test_startup_warns_only_about_unusable_pools(self):
        good = {"enabled": True, "model": "a", "base": "http://127.0.0.1:1"}
        self.mod.POOL_FILE = self._write("good", json.dumps(good))
        self.mod.RECALL_POOL_FILE = self.mod.POOL_FILE
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.mod.warn_unusable_pools()
        self.assertEqual(
            stderr.getvalue(),
            "remnic-llm-proxy: POST /v1/embeddings will answer 503: EMBED_POOL_FILE is not set\n")


if __name__ == "__main__":
    unittest.main()
