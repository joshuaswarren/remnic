#!/usr/bin/env python3
"""Dedicated-extraction-lane tests for remnic-llm-proxy (no external network).

Every test drives the real proxy handler over loopback HTTP against local
upstream servers. The upstream decides how to answer from the prompt text,
because the proxy does not forward the caller's operation header.
"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# About 193K tokens at the proxy's 3 chars/token estimate: the prompt size
# that motivated the lane split.
OVERSIZED_PROMPT = "HOLD " + "x" * (193_000 * 3)


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "remnic-llm-proxy.py")
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Upstream(BaseHTTPRequestHandler):
    """Answers by prompt prefix: HOLD blocks until released, BUSY answers 429."""

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode()) if length else {}
        prompt = (body.get("messages") or [{}])[0].get("content", "")
        with self.server.lock:
            self.server.hits.append((self.server.name, prompt[:16], body.get("model")))
        if prompt.startswith("BUSY"):
            return self._answer(429, {"error": "No deployments available"})
        if prompt.startswith("HOLD"):
            self.server.release.wait(timeout=30)
        self._answer(200, {"choices": [{"message": {"role": "assistant", "content": self.server.name}}]})

    def _answer(self, status, obj):
        payload = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):
        pass


class ExtractionLaneTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_proxy_module()  # fresh slot, cooldown and health state per test
        for name in ("PRIORITY_OPERATIONS", "RECALL_OPERATIONS"):
            saved = os.environ.pop(name, None)
            if saved is not None:
                self.addCleanup(os.environ.__setitem__, name, saved)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.servers = []
        self.extraction_up = self._upstream("extraction")
        self.general_up = self._upstream("general")
        self.mod.POOL_FILE = self._pool("extraction-pool.json", self.extraction_up)
        self.mod.GENERAL_POOL_FILE = self._pool("general-pool.json", self.general_up)
        self.proxy = ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler)
        threading.Thread(target=self.proxy.serve_forever, daemon=True).start()
        self.addCleanup(self._stop, self.proxy)
        self.base_url = f"http://127.0.0.1:{self.proxy.server_address[1]}"

    def _stop(self, server):
        release = getattr(server, "release", None)
        if release is not None:
            release.set()
        server.shutdown()
        server.server_close()

    def _upstream(self, name):
        server = ThreadingHTTPServer(("127.0.0.1", 0), _Upstream)
        server.name = name
        server.hits = []
        server.lock = threading.Lock()
        server.release = threading.Event()
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(self._stop, server)
        return server

    def _pool(self, filename, upstream, *, slots=1, model="remnic-core", enabled=True, target_model=None):
        """A single-target pool file; `target_model` names the model on a targets entry instead."""
        path = os.path.join(self.tmp.name, filename)
        base = f"http://127.0.0.1:{upstream.server_address[1]}"
        pool = {"enabled": enabled, "key": "lane-test-key-must-not-leak"}
        if target_model is not None:
            pool["targets"] = [{"base": base, "model": target_model, "slots": slots}]
        else:
            pool.update({"base": base, "slots": slots})
            if model is not None:
                pool["model"] = model
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(pool, fh)
        return path

    def _post(self, operation, prompt="ping"):
        headers = {"Content-Type": "application/json"}
        if operation:
            headers["X-Remnic-Operation"] = operation
        body = json.dumps({"messages": [{"role": "user", "content": prompt}], "max_tokens": 8}).encode()
        req = urllib.request.Request(self.base_url + "/v1/chat/completions", data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode() or "{}")

    def _post_async(self, operation, prompt, results, name):
        def run():
            results[name] = self._post(operation, prompt)
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread

    def _health(self):
        with urllib.request.urlopen(self.base_url + "/health", timeout=5) as resp:
            return json.loads(resp.read().decode())

    def _wait_for_health(self, field, minimum, timeout=10.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._health().get(field, 0) >= minimum:
                return
            time.sleep(0.025)
        raise AssertionError(f"/health {field} never reached {minimum}: {self._health()}")

    def test_lane_classifier(self):
        lane = self.mod.chat_lane
        self.assertEqual(lane({"X-Remnic-Operation": "extraction"}), "extraction")
        self.assertEqual(lane({"X-Remnic-Operation": "extraction-judge"}), "extraction")
        self.assertEqual(lane({"X-Remnic-Operation": "lcm-summarize"}), "general")
        self.assertEqual(lane({"X-Remnic-Operation": "hourly_summary"}), "general")
        self.assertEqual(lane({}), "general")
        self.assertEqual(lane({"X-Remnic-Operation": "recall"}), "recall")
        self.mod.GENERAL_POOL_FILE = ""
        self.assertEqual(lane({"X-Remnic-Operation": "lcm-summarize"}), "extraction")
        self.assertEqual(lane({}), "extraction")

    def test_each_lane_reaches_only_its_own_pool(self):
        for operation in ("extraction", "extraction-judge", "extraction-faithfulness"):
            status, body = self._post(operation)
            self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "extraction"), operation)
        for operation in ("lcm-summarize", "hourly_summary", "consolidation", "proactive_extraction", None):
            status, body = self._post(operation)
            self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "general"), operation)
        self.assertEqual(len(self.extraction_up.hits), 3)
        self.assertEqual(len(self.general_up.hits), 5)

    def test_unset_general_pool_keeps_the_shared_pool(self):
        self.mod.GENERAL_POOL_FILE = ""
        status, body = self._post("lcm-summarize")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "extraction"))
        self.assertEqual(self.general_up.hits, [])
        self.assertFalse(self._health()["extraction_lane_dedicated"])

    def test_oversized_general_prompt_does_not_delay_extraction(self):
        results = {}
        holder = self._post_async("lcm-summarize", OVERSIZED_PROMPT, results, "holder")
        self._wait_for_health("general_pool_active", 1)  # the one general slot is taken
        queued = self._post_async("hourly_summary", "HOLD queued", results, "queued")
        self._wait_for_health("general_in_flight", 2)  # and a second general call is waiting for it
        started = time.monotonic()
        status, body = self._post("extraction")
        elapsed = time.monotonic() - started
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "extraction"))
        self.assertLess(elapsed, 5.0, "extraction waited behind the general lane")
        health = self._health()
        self.assertEqual(health["general_pool_active"], 1, "the oversized prompt must still be running")
        self.assertEqual(health["extraction_busy_waits_total"], 0)
        self.general_up.release.set()
        holder.join(30)
        queued.join(30)
        self.assertEqual(results["holder"][0], 200)
        self.assertEqual(results["queued"][0], 200)

    def test_same_upstream_is_partitioned_by_lane_slots(self):
        shared = self._upstream("shared")
        self.mod.POOL_FILE = self._pool("extraction-shared.json", shared, slots=1)
        self.mod.GENERAL_POOL_FILE = self._pool("general-shared.json", shared, slots=1)
        results = {}
        holder = self._post_async("lcm-summarize", OVERSIZED_PROMPT, results, "holder")
        self._wait_for_health("general_pool_active", 1)
        status, body = self._post("extraction")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "shared"))
        self.assertEqual(self._health()["general_pool_active"], 1)
        shared.release.set()
        holder.join(30)
        self.assertEqual(results["holder"][0], 200)

    def test_busy_answer_to_general_lane_does_not_cool_down_extraction(self):
        shared = self._upstream("shared")
        self.mod.POOL_FILE = self._pool("extraction-shared.json", shared)
        self.mod.GENERAL_POOL_FILE = self._pool("general-shared.json", shared)
        self.mod.CHAT_TIMEOUT_S = 1.0  # the general caller gives up quickly; the cooldown outlives it
        status, body = self._post("lcm-summarize", "BUSY summary")
        self.assertEqual(status, 503)
        self.assertIn("general pool busy beyond deadline", body["error"])
        base = f"http://127.0.0.1:{shared.server_address[1]}"
        down_until = self.mod._target_down_until
        self.assertGreater(down_until[(self.mod.GENERAL_POOL_FILE, base)], time.monotonic(),
                           "the general lane must be cooling down for the rest of this test")
        self.assertNotIn((self.mod.POOL_FILE, base), down_until)
        self.mod.CHAT_TIMEOUT_S = 600.0
        started = time.monotonic()
        status, body = self._post("extraction")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "shared"))
        self.assertLess(time.monotonic() - started, 5.0, "extraction waited out the general lane's cooldown")
        health = self._health()
        self.assertEqual(health["extraction_busy_waits_total"], 0)
        self.assertEqual(health["extraction_last_503_unix"], 0.0)
        self.assertGreater(health["general_last_503_unix"], 0.0)
        self.assertNotIn((self.mod.POOL_FILE, base), down_until)
        self.assertEqual([hit[1] for hit in shared.hits if hit[1].startswith("BUSY")], ["BUSY summary"],
                         "the cooled-down general lane must not have retried the busy upstream")

    def _assert_general_refused(self, needle):
        status, body = self._post("lcm-summarize")
        self.assertEqual(status, 503)
        # The caller treats this wording as a terminal configuration error.
        self.assertIn("general pool missing or disabled", body["error"])
        self.assertIn(needle, body["error"])
        self.assertEqual(self.general_up.hits, [])
        self.assertEqual(self.extraction_up.hits, [], "a refused general call must not spill onto the extraction lane")
        status, body = self._post("extraction")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "extraction"))

    def test_general_pool_problem_is_in_health_and_the_startup_warning(self):
        self.assertIsNone(self._health()["pool_problems"]["general_pool"])
        self.mod.GENERAL_POOL_FILE = os.path.join(self.tmp.name, "absent.json")
        problem = self._health()["pool_problems"]["general_pool"]
        self.assertEqual(problem, "file unreadable or not enabled: the file GENERAL_POOL_FILE names does not exist")
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.mod.warn_unusable_pools()
        self.assertIn(
            f"remnic-llm-proxy: chat completions outside the extraction and recall lanes will answer 503: {problem}\n",
            stderr.getvalue())
        # Without the dedicated lane there is no general pool to report.
        self.mod.GENERAL_POOL_FILE = ""
        self.assertNotIn("general_pool", self._health()["pool_problems"])

    def test_missing_general_pool_fails_closed(self):
        self.mod.GENERAL_POOL_FILE = os.path.join(self.tmp.name, "absent.json")
        self._assert_general_refused("file unreadable or not enabled")

    def test_disabled_general_pool_fails_closed(self):
        self.mod.GENERAL_POOL_FILE = self._pool("general-off.json", self.general_up, enabled=False)
        self._assert_general_refused("file unreadable or not enabled")

    def test_general_pool_must_not_be_the_extraction_file(self):
        link = os.path.join(self.tmp.name, "general-link.json")
        os.symlink(self.mod.POOL_FILE, link)
        self.mod.GENERAL_POOL_FILE = link
        self._assert_general_refused("is the extraction pool file")

    def test_general_pool_must_not_be_another_lanes_file(self):
        # The recall and embed files name the trained model too, so only the
        # file identity check can refuse them.
        for lane, attr in (("recall", "RECALL_POOL_FILE"), ("embed", "EMBED_POOL_FILE")):
            with self.subTest(lane=lane):
                other = self._pool(f"{lane}-pool.json", self.general_up)
                saved = getattr(self.mod, attr)
                setattr(self.mod, attr, other)
                try:
                    paths = [other]
                    for name, alias in ((f"general-{lane}-link.json", os.symlink), (f"general-{lane}-hard.json", os.link)):
                        paths.append(os.path.join(self.tmp.name, name))
                        alias(other, paths[-1])
                    for path in paths:
                        self.mod.GENERAL_POOL_FILE = path
                        # The helper ends with one extraction call; forget it before the next path.
                        del self.extraction_up.hits[:]
                        self._assert_general_refused(f"is the {lane} pool file")
                finally:
                    setattr(self.mod, attr, saved)

    def test_unset_lane_files_do_not_refuse_the_general_pool(self):
        self.mod.RECALL_POOL_FILE = ""
        self.mod.EMBED_POOL_FILE = ""
        status, body = self._post("lcm-summarize")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "general"))

    def test_general_pool_must_declare_the_trained_model(self):
        self.mod.GENERAL_POOL_FILE = self._pool("general-other.json", self.general_up, model="another-model")
        self._assert_general_refused("does not resolve to the trained pool's model")

    def test_general_pool_without_a_model_is_refused(self):
        # Unrefused, its calls would run on whatever model name the caller sent.
        self.mod.GENERAL_POOL_FILE = self._pool("general-unnamed.json", self.general_up, model=None)
        self._assert_general_refused("does not resolve to the trained pool's model")

    def test_models_named_only_on_targets_are_compared(self):
        self.mod.POOL_FILE = self._pool("extraction-targets.json", self.extraction_up, target_model="remnic-core")
        self.mod.GENERAL_POOL_FILE = self._pool("general-targets-other.json", self.general_up,
                                                target_model="another-model")
        self._assert_general_refused("does not resolve to the trained pool's model")
        self.mod.GENERAL_POOL_FILE = self._pool("general-targets-same.json", self.general_up,
                                                target_model="remnic-core")
        status, body = self._post("lcm-summarize")
        self.assertEqual((status, body["choices"][0]["message"]["content"]), (200, "general"))
        self.assertEqual([hit[2] for hit in self.general_up.hits], ["remnic-core"])

    def test_general_pool_is_refused_while_the_trained_model_is_unknown(self):
        absent = os.path.join(self.tmp.name, "extraction-absent.json")  # never written
        unnamed = self._pool("extraction-unnamed.json", self.extraction_up, model=None)
        for pool_file in (absent, unnamed):
            self.mod.POOL_FILE = pool_file
            status, body = self._post("lcm-summarize")
            self.assertEqual(status, 503, pool_file)
            self.assertIn("general pool missing or disabled", body["error"])
            self.assertIn("resolves to no model", body["error"])
        self.assertEqual(self.general_up.hits, [])

    def test_health_reports_both_lanes_without_secrets(self):
        health = self._health()
        self.assertTrue(health["extraction_lane_dedicated"])
        for field in ("pool", "general_pool"):
            block = health[field]
            self.assertNotIn("key", block)
            self.assertNotIn("base", block)
            self.assertEqual(block["base_host"], "127.0.0.1")
            self.assertTrue(block["has_key"])
        self.assertNotIn("lane-test-key-must-not-leak", json.dumps(health))


if __name__ == "__main__":
    unittest.main()
