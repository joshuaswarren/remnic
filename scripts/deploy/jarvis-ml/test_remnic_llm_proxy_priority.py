#!/usr/bin/env python3
"""Extraction-priority tests for remnic-llm-proxy (no external network)."""
import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "remnic-llm-proxy.py")
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _SlowTarget(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.server.release.wait(timeout=30)
        payload = json.dumps({"choices": [{"message": {"role": "assistant", "content": "ok"}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_args):
        pass


class PriorityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_proxy_module()
        cls._saved = os.environ.get("PRIORITY_OPERATIONS")
        os.environ.pop("PRIORITY_OPERATIONS", None)
        cls.upstream = ThreadingHTTPServer(("127.0.0.1", 0), _SlowTarget)
        cls.upstream.release = threading.Event()
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start()
        cls.tmp = tempfile.TemporaryDirectory()
        cls.pool_file = os.path.join(cls.tmp.name, "extraction-pool.json")
        with open(cls.pool_file, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "enabled": True,
                    "base": f"http://127.0.0.1:{cls.upstream.server_address[1]}",
                    "model": "remnic-core",
                    "key": "k",
                    "slots": 1,
                },
                fh,
            )
        cls.mod.POOL_FILE = cls.pool_file
        cls.proxy = ThreadingHTTPServer(("127.0.0.1", 0), cls.mod.Handler)
        threading.Thread(target=cls.proxy.serve_forever, daemon=True).start()
        cls.proxy_url = f"http://127.0.0.1:{cls.proxy.server_address[1]}/v1/chat/completions"

    @classmethod
    def tearDownClass(cls):
        cls.upstream.release.set()
        cls.proxy.shutdown()
        cls.proxy.server_close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        cls.tmp.cleanup()
        if cls._saved is None:
            os.environ.pop("PRIORITY_OPERATIONS", None)
        else:
            os.environ["PRIORITY_OPERATIONS"] = cls._saved

    def _post(self, operation, results, name):
        body = json.dumps({"messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}).encode()
        req = urllib.request.Request(
            self.proxy_url,
            data=body,
            headers={"Content-Type": "application/json", "X-Remnic-Operation": operation},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                results.append((name, resp.status, time.monotonic()))
        except Exception as err:  # noqa: BLE001 - record whatever the proxy returned
            results.append((name, repr(err), time.monotonic()))

    def _wait_for_health(self, field, minimum, timeout=10.0):
        deadline = time.monotonic() + timeout
        url = self.proxy_url.replace("/v1/chat/completions", "/health")
        while time.monotonic() < deadline:
            try:
                with urllib.request.urlopen(url, timeout=2) as resp:
                    if json.loads(resp.read()).get(field, 0) >= minimum:
                        return
            except Exception:  # noqa: BLE001 - poll until the proxy answers
                pass
            time.sleep(0.025)
        raise AssertionError(f"/health {field} never reached {minimum}")

    def test_extraction_op_jumps_ahead_of_queued_summary_work(self):
        results = []
        holder = threading.Thread(target=self._post, args=("lcm-summarize", results, "holder"), daemon=True)
        low = threading.Thread(target=self._post, args=("hourly_summary", results, "low"), daemon=True)
        high = threading.Thread(target=self._post, args=("extraction", results, "high"), daemon=True)
        holder.start()
        self._wait_for_health("pool_active", 1)  # holder owns the one slot
        low.start()
        high.start()
        # The upstream only answers once we release it, and `high` must be a
        # registered priority waiter first — then `low` structurally cannot
        # take the freed slot, so the order below does not depend on timing.
        self._wait_for_health("priority_queued", 1)
        self.upstream.release.set()
        holder.join(30)
        high.join(30)
        low.join(30)
        order = [name for name, *_ in results]
        self.assertEqual(
            order,
            ["holder", "high", "low"],
            f"extraction must take the freed slot before the queued summary call: {results}",
        )
        for name, status, _t in results:
            self.assertEqual(status, 200, f"{name} failed: {results}")

    def test_is_priority_operation_classifier(self):
        mod = self.mod
        self.assertTrue(mod.is_priority_operation({"X-Remnic-Operation": "extraction"}))
        self.assertTrue(mod.is_priority_operation({"X-Remnic-Operation": "extraction-judge"}))
        self.assertFalse(mod.is_priority_operation({"X-Remnic-Operation": "lcm-summarize"}))
        self.assertFalse(mod.is_priority_operation({"X-Remnic-Operation": "hourly_summary"}))
        self.assertFalse(mod.is_priority_operation({"X-Remnic-Operation": "recall"}))
        self.assertFalse(mod.is_priority_operation({}))


if __name__ == "__main__":
    unittest.main()
