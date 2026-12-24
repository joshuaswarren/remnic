#!/usr/bin/env python3
"""A full server is skipped for as long as it asks, not as long as a broken one (no external network)."""
import json
import socket
import threading
import time
import unittest

from test_remnic_llm_proxy_request_size import RequestSizeCase, _Upstream


class _FullAtFirst(_Upstream):
    """Gives each of `server.refusals` (status, headers, body) once, then answers normally."""

    def do_POST(self):
        if not self.server.refusals:
            return super().do_POST()
        self.server.hits.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        status, headers, body = self.server.refusals.pop(0)
        self.send_response(status)
        for name, value in {**headers, "Content-Length": str(len(body))}.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)


class BusyWaitTest(RequestSizeCase):
    # The base class sets a 60 s failure cooldown and a 20 s embed deadline, so a
    # call that waits out the failure cooldown cannot succeed here.
    def setUp(self):
        super().setUp()
        self.a.RequestHandlerClass = _FullAtFirst
        self.mod.CHAT_TIMEOUT_S = 20.0
        for path in (self.mod.EMBED_POOL_FILE, self.mod.POOL_FILE):
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"enabled": True, "model": "m", "targets": [{"base": self.a.url, "slots": 1}]}, fh)

    def embed(self):
        return self.call("/v1/embeddings", {"model": "m", "input": ["x"]})[0]

    def extract(self):
        payload = {"messages": [{"role": "user", "content": "x"}], "max_tokens": 8}
        return self.call("/v1/chat/completions", payload, **{"X-Remnic-Operation": "extraction"})[0]

    def test_a_full_embed_member_is_tried_again_when_its_retry_after_ends(self):
        self.mod.BUSY_WAIT_S = 60.0  # only the named wait is short enough
        self.a.refusals = [(429, {"Retry-After": "1"}, b"{}")]
        self.assertEqual(self.embed(), 200)
        self.assertEqual(len(self.a.hits), 2)

    def test_extraction_goes_on_after_the_wait_litellm_names_in_its_text(self):
        self.mod.BUSY_WAIT_S = 60.0  # only the named wait is short enough
        self.a.refusals = [
            (429, {}, b'{"error": {"message": "No deployments available for selected model, Try again in 1 seconds."}}'),
        ]
        self.assertEqual(self.extract(), 200)
        self.assertEqual(len(self.a.hits), 2)

    def test_a_429_that_names_no_wait_uses_the_busy_wait(self):
        self.mod.BUSY_WAIT_S = 1.0
        for call in (self.embed, self.extract):
            self.a.hits.clear()
            self.a.refusals = [(429, {}, b"{}")]
            self.assertEqual(call(), 200)
            self.assertEqual(len(self.a.hits), 2)

    def test_how_long_a_failing_target_is_skipped(self):
        named = b"Try again in 7.5 seconds"
        for status, retry_after, body, expected in (
            (429, "5", b"", 5.0),
            (429, "5", named, 5.0),  # the header wins
            (429, None, named, 7.5),
            (429, "0", b"", 1.0),  # never a tight loop
            (429, "9" * 400, b"", 60.0),  # never longer than a broken target
            (429, "Wed, 21 Oct 2026 07:28:00 GMT", b"", 10.0),
            (429, "-3", b"", 10.0),
            (429, "nan", b"\xff\xfe", 10.0),
            (503, "5", b"", 5.0),
            (503, None, b"", 60.0),
            (500, "5", named, 60.0),
            (502, None, b"", 60.0),
            (504, None, b"", 60.0),
            (200, None, named, 60.0),  # a malformed answer
        ):
            self.assertEqual(self.mod.cooldown_s(status, retry_after, body), expected, (status, retry_after, body))

    def test_a_call_ends_at_once_when_no_target_can_be_back_in_time(self):
        # Down for 60 s, and either call gives up after 20 s: waiting cannot help.
        for call in (self.embed, self.extract):
            self.mod._target_down_until.clear()
            self.a.hits.clear()
            self.a.refusals = [(500, {}, b"{}")]
            start = time.monotonic()
            self.assertEqual(call(), 503)
            self.assertLess(time.monotonic() - start, 10)
            self.assertEqual(len(self.a.hits), 1)

    def test_a_call_still_waits_for_a_target_that_is_only_full(self):
        pool, down, full = "pool.json", {"base": "http://down", "slots": 1, "weight": 1}, {"base": "http://full", "slots": 1, "weight": 1}
        with self.mod._lock:
            self.mod._skip_target((pool, down["base"]), 60.0)
        slot = self.mod._target_semaphore(pool, full)
        slot.acquire(full["slots"])
        threading.Timer(0.3, slot.release).start()
        caller, proxy_side = socket.socketpair()
        with caller, proxy_side:
            picked = self.mod._acquire_target(pool, [down, full], proxy_side, time.monotonic() + 20, "test pool")
        self.assertIsNotNone(picked, "the full target was free again long before the deadline")
        self.assertIs(picked[0], full)

    def test_a_short_wait_does_not_cut_a_longer_cooldown_short(self):
        key = (self.mod.POOL_FILE, self.a.url)
        with self.mod._lock:
            broken = self.mod._skip_target(key, 60.0)
            self.assertEqual(self.mod._skip_target(key, 1.0), broken)
        self.assertGreater(self.mod._target_down_until[key], time.monotonic() + 30)


if __name__ == "__main__":
    unittest.main()
