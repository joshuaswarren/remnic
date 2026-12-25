#!/usr/bin/env python3
"""One large request must not hold a pool back from everyone else (no external network)."""
import base64
import importlib.util
import json
import os
import struct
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


# What llama.cpp's server sent, with status 500, for an input over its physical batch size.
TOO_LARGE = {"error": {"code": 500, "type": "server_error", "message": (
    "input (2068 tokens) is too large to process. increase the physical batch size (current batch size: 2048)")}}


class _Upstream(BaseHTTPRequestHandler):
    """Answers at once, or never (until the test ends) when `hangs(payload)` is true.

    Refuses with a 500 and `refusal` when `refuses(payload)` is true.
    """

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.hits.append(payload)
        if self.server.hangs(payload):
            self.server.released.wait(30)
            return
        refused = self.server.refuses(payload)
        if refused:
            out = self.server.refusal
        elif "input" in payload:
            # Each vector holds its own text's length, so a mixed-up order shows.
            rows = []
            for index, item in enumerate(payload["input"]):
                width = self.server.embedding_width(item)
                vector = [float(len(item))] * width
                if payload.get("encoding_format") == "base64":
                    vector = base64.b64encode(struct.pack(f"<{width}f", *vector)).decode()
                rows.append({"index": index, "embedding": vector})
            out = {
                "model": payload["model"],
                "data": rows,
                "usage": {"prompt_tokens": len(payload["input"]), "total_tokens": len(payload["input"])},
            }
        else:
            out = {"choices": [{"message": {"content": "ok"}}]}
        data = json.dumps(out).encode()
        self.send_response(500 if refused else self.server.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, _format, *_args):
        pass


class RequestSizeCase(unittest.TestCase):
    def setUp(self):
        self.mod = load_proxy_module()  # fresh slots, cooldowns and counters for every test
        self.mod.EMBED_TIMEOUT_S, self.mod.EMBED_DEADLINE_S, self.mod.FAIL_COOLDOWN_S = 1.5, 20.0, 60.0
        self.released = threading.Event()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.mod.POOL_FILE = os.path.join(tmp.name, "pool.json")
        self.mod.EMBED_POOL_FILE = os.path.join(tmp.name, "embed.json")
        self.a, self.b = self.upstream(), self.upstream()
        self.url = self.serve(ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler))
        self.addCleanup(self.released.set)  # runs first: frees held calls before the servers close

    def serve(self, server):
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def upstream(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), _Upstream)
        server.hits, server.status, server.released = [], 200, self.released
        server.hangs = server.refuses = lambda _payload: False
        server.refusal = TOO_LARGE
        server.embedding_width = lambda _item: 4
        server.url = self.serve(server)
        return server

    def call(self, path, payload, **headers):
        req = urllib.request.Request(
            self.url + path, json.dumps(payload).encode(), {"Content-Type": "application/json", **headers})
        try:
            with urllib.request.urlopen(req, timeout=40) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    def health(self):
        with urllib.request.urlopen(self.url + "/health", timeout=20) as resp:
            return json.loads(resp.read())


class EmbedSizeTest(RequestSizeCase):
    def pool(self, **extra):
        with open(self.mod.EMBED_POOL_FILE, "w", encoding="utf-8") as fh:
            json.dump({"enabled": True, "model": "e", "dimensions": 4,
                       "members": [{"url": self.a.url}, {"url": self.b.url}], **extra}, fh)

    def embed(self, inputs):
        return self.call("/v1/embeddings", {"model": "e", "input": inputs})

    def members_down(self):
        return {base for (_file, base), until in self.mod._target_down_until.items() if until > time.monotonic()}

    def hits(self):
        return [hit["input"] for hit in self.a.hits + self.b.hits]

    def test_an_input_too_slow_for_every_member_leaves_the_pool_up(self):
        self.pool()
        self.a.hangs = self.b.hangs = lambda payload: len(payload["input"]) > 2
        status, body = self.embed(["x"] * 3)
        self.assertEqual((status, body["error"]), (504, "no embed member finished this input in time"))
        self.assertEqual((len(self.a.hits), len(self.b.hits)), (1, 1))  # tried once on each, not again
        self.assertEqual(self.members_down(), set())
        self.assertEqual(self.embed(["x"])[0], 200)

    def test_a_member_that_hangs_on_what_another_can_answer_is_marked_down(self):
        self.pool(members=[{"url": self.a.url, "weight": 10**9}, {"url": self.b.url}])
        self.a.hangs = lambda _payload: True
        self.assertEqual(self.embed(["x"])[0], 200)
        self.assertEqual(self.members_down(), {self.a.url})

    def test_a_timeout_beside_a_busy_member_keeps_both_down(self):
        # Only one member ran out of time on this input, so it may be that member's fault.
        self.mod.EMBED_DEADLINE_S = 4.0
        self.pool()
        self.a.status = 503
        self.b.hangs = lambda _payload: True
        self.assertEqual(self.embed(["x"])[0], 503)
        self.assertEqual(self.members_down(), {self.a.url, self.b.url})

    def test_an_input_too_large_for_every_member_leaves_the_pool_up(self):
        self.pool()
        self.a.refuses = self.b.refuses = lambda payload: len(payload["input"][0]) > 5
        self.assertEqual(self.embed(["x" * 6]), (413, {"error": "the input is too large for every embed member"}))
        self.assertEqual((len(self.a.hits), len(self.b.hits)), (1, 1))  # tried once on each, not again
        self.assertEqual(self.members_down(), set())
        self.assertEqual(self.embed(["x"])[0], 200)

    def test_an_input_too_large_for_one_member_is_answered_by_another(self):
        self.pool(members=[{"url": self.a.url, "weight": 10**9}, {"url": self.b.url}])
        self.a.refuses = lambda _payload: True
        self.assertEqual(self.embed(["x"])[0], 200)
        self.assertEqual((len(self.a.hits), len(self.b.hits)), (1, 1))
        self.assertEqual(self.members_down(), set())

    def test_an_input_too_large_for_one_member_and_too_slow_for_the_rest_leaves_the_pool_up(self):
        for first, second in ((self.a, self.b), (self.b, self.a)):  # whichever answer comes first
            self.pool(members=[{"url": first.url, "weight": 10**9}, {"url": second.url}])
            self.a.refuses = self.b.hangs = lambda _payload: True
            self.assertEqual(self.embed(["x"])[0], 504)
            self.assertEqual(self.members_down(), set())

    def test_any_other_500_still_marks_the_member_down(self):
        self.pool(members=[{"url": self.a.url, "weight": 10**9}, {"url": self.b.url}])
        self.a.refuses, self.a.refusal = lambda _payload: True, {"error": {"code": 500, "message": "out of memory"}}
        self.assertEqual(self.embed(["x"])[0], 200)
        self.assertEqual(self.members_down(), {self.a.url})

    def test_an_attempt_cut_short_by_the_calls_own_deadline_marks_nobody_down(self):
        self.mod.EMBED_DEADLINE_S = 0.5
        self.pool()
        self.a.hangs = self.b.hangs = lambda _payload: True
        self.assertEqual(self.embed(["x"])[0], 504)
        self.assertEqual(self.members_down(), set())

    def test_a_batch_over_the_limit_is_split_and_answered_as_one(self):
        self.pool(max_batch_tokens=10)  # 30 characters
        texts = ["a" * 12, "b" * 15, "c" * 9, "d" * 90, "e" * 3]
        status, body = self.embed(texts)
        self.assertEqual(status, 200)
        self.assertCountEqual(self.hits(), [texts[:2], texts[2:3], texts[3:4], texts[4:]])
        self.assertEqual([row["index"] for row in body["data"]], [0, 1, 2, 3, 4])
        self.assertEqual([row["embedding"][0] for row in body["data"]], [12.0, 15.0, 9.0, 90.0, 3.0])
        self.assertEqual(body["usage"], {"prompt_tokens": 5, "total_tokens": 5})

    def test_a_split_batch_without_fixed_dimensions_rejects_different_widths(self):
        self.pool(dimensions=None, max_batch_tokens=1, members=[{"url": self.a.url}])
        self.a.embedding_width = lambda item: 4 if item == "one" else 3
        for encoding in ("float", "base64"):
            with self.subTest(encoding=encoding):
                payload = {"model": "e", "input": ["one", "two"], "encoding_format": encoding}
                status, body = self.call("/v1/embeddings", payload)
                self.assertEqual(status, 502)
                self.assertNotIn("data", body)
                self.assertEqual(self.members_down(), set())
                self.assertEqual(self.call("/v1/embeddings", {**payload, "input": ["one", "one"]})[0], 200)

    def test_a_batch_at_the_limit_or_without_one_stays_whole(self):
        texts = ["a" * 15, "b" * 15]
        for limits in ({"max_batch_tokens": 10}, {"max_batch_tokens": 0}, {}):
            self.a.hits.clear()
            self.b.hits.clear()
            self.pool(**limits)
            self.assertEqual(self.embed(texts)[0], 200)
            self.assertEqual(self.hits(), [texts], limits)

    def test_token_lists_count_one_token_an_item(self):
        self.pool(max_batch_tokens=4)
        batch = [[1, 2, 3], [4], [5, 6]]
        self.assertEqual(self.embed(batch)[0], 200)
        self.assertCountEqual(self.hits(), [batch[:2], batch[2:]])

    def test_one_failed_part_fails_the_whole_batch(self):
        self.pool(max_batch_tokens=1, members=[{"url": self.a.url}])
        self.a.hangs = lambda payload: payload["input"] == ["bad"]
        self.assertEqual(self.embed(["one", "bad", "two"])[0], 504)
        self.assertEqual(self.hits(), [["one"], ["bad"]])

    def test_an_index_that_is_missing_or_out_of_order_is_kept_straight(self):
        first = json.dumps({"model": "e", "data": [{"index": 1, "embedding": [2]}, {"index": 0, "embedding": [1]}]})
        second = json.dumps({"data": [{"embedding": [3]}], "usage": None})
        rows = json.loads(self.mod.merge_embed_answers([first, second]))["data"]
        self.assertEqual({row["index"]: row["embedding"] for row in rows}, {0: [1], 1: [2], 2: [3]})


class PromptSizeTest(RequestSizeCase):
    def pool(self, **extra):
        with open(self.mod.POOL_FILE, "w", encoding="utf-8") as fh:
            json.dump({"enabled": True, "model": "t", "base": self.a.url, "slots": 1, **extra}, fh)

    def chat(self, chars, operation=None):
        headers = {"X-Remnic-Operation": operation} if operation else {}
        payload = {"messages": [{"role": "user", "content": "x" * chars}], "max_tokens": 8}
        return self.call("/v1/chat/completions", payload, **headers)

    def test_a_large_background_prompt_never_reaches_the_slot_extraction_needs(self):
        self.pool(max_prompt_tokens=1000)
        self.a.hangs = lambda payload: len(payload["messages"][0]["content"]) > 3000
        for operation in ("lcm_summary", None):
            status, body = self.chat(193_000 * 3, operation)
            self.assertEqual(status, 413)
            self.assertEqual(
                body["error"], "the prompt is too large for this pool: about 193000 tokens, limit 1000")
        self.assertEqual(self.a.hits, [])
        self.assertEqual(self.chat(30, "extraction")[0], 200)
        self.assertEqual(self.health()["prompt_too_large_total"], 2)

    def test_extraction_is_never_refused_for_size(self):
        # Remnic drops a chunk whose prompt keeps getting a 413.
        self.pool(max_prompt_tokens=10)
        for operation in ("extraction", "extraction-judge"):
            self.assertEqual(self.chat(3000, operation)[0], 200)
        self.assertEqual(self.health()["prompt_too_large_total"], 0)

    def test_a_prompt_at_the_limit_or_without_one_is_served(self):
        self.pool(max_prompt_tokens=1000)
        self.assertEqual(self.chat(3000, "lcm_summary")[0], 200)
        self.assertEqual(self.chat(3001, "lcm_summary")[0], 413)
        for limits in ({"max_prompt_tokens": 0}, {}):
            self.pool(**limits)
            self.assertEqual(self.chat(600_000, "lcm_summary")[0], 200, limits)

    def test_a_limit_that_is_not_a_whole_number_refuses_the_pool(self):
        for name in ("max_prompt_tokens", "max_batch_tokens"):
            for bad in (-1, 1.5, "many", True, [1]):
                self.pool(**{name: bad})
                status, body = self.chat(30, "extraction")
                self.assertEqual(status, 503, (name, bad))
                self.assertIn(f"a pool's {name} must be a whole number, 0 or more", body["error"])
        self.assertEqual(self.a.hits, [])


if __name__ == "__main__":
    unittest.main()
