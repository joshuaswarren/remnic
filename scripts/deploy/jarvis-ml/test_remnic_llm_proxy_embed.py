#!/usr/bin/env python3
"""Embed-pool routing tests for remnic-llm-proxy (no external network)."""
import base64
import contextlib
import importlib.util
import io
import json
import os
import re
import struct
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace


def load_proxy_module():
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "remnic-llm-proxy.py")
    spec = importlib.util.spec_from_file_location("remnic_llm_proxy", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Embedder(BaseHTTPRequestHandler):
    hits = []

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        kind = getattr(self.server, "pool_kind", "unknown")
        payload_in = json.loads(body.decode()) if body else {}
        _Embedder.hits.append((kind, payload_in))
        delay = getattr(self.server, "delay", 0.0)
        if delay:
            time.sleep(delay)
        status = getattr(self.server, "status", 200)
        dims = getattr(self.server, "dims", 768)
        raw = getattr(self.server, "raw_body", None)
        if raw is not None:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        inputs = payload_in.get("input") or []
        if isinstance(inputs, str):
            inputs = [inputs]
        # A flat token array is one input under the embeddings API.
        if isinstance(inputs, list) and inputs and all(isinstance(i, int) for i in inputs):
            inputs = [inputs]
        payload = json.dumps({
            "data": [{"embedding": [0.0] * dims, "index": i} for i, _ in enumerate(inputs)],
            "model": payload_in.get("model", "embed-model"),
            "usage": {"prompt_tokens": 1, "total_tokens": 1},
        }).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format, *args):  # noqa: A002
        pass


class _PickFirst:
    """Deterministic weighted-pick stub: always choose the first listed member."""

    @staticmethod
    def uniform(_a, _b):
        return 0.0


def _serve(kind, **attrs):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Embedder)
    server.pool_kind = kind
    for key, val in attrs.items():
        setattr(server, key, val)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


class EmbedPoolTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_proxy_module()
        cls.mod.FAIL_COOLDOWN_S = 60.0
        cls.mod.EMBED_TIMEOUT_S = 2.0
        cls.mod.EMBED_DEADLINE_S = 20.0
        _Embedder.hits = []
        cls.up_a, cls.base_a = _serve("a")
        cls.up_busy, cls.base_busy = _serve("busy", status=503)
        cls.up_wrong, cls.base_wrong = _serve("wrong-dims", dims=384)
        cls.up_array, cls.base_array = _serve("array-body", raw_body=b"[]")
        cls.up_b, cls.base_b = _serve("b")
        cls.tmp = tempfile.TemporaryDirectory()
        cls.pool_file = os.path.join(cls.tmp.name, "embed-pool.json")
        cls.saved = cls.mod.EMBED_POOL_FILE
        cls.mod.EMBED_POOL_FILE = cls.pool_file
        cls.proxy = ThreadingHTTPServer(("127.0.0.1", 0), cls.mod.Handler)
        threading.Thread(target=cls.proxy.serve_forever, daemon=True).start()
        cls.embed_url = f"http://127.0.0.1:{cls.proxy.server_address[1]}/v1/embeddings"

    @classmethod
    def tearDownClass(cls):
        cls.mod.EMBED_POOL_FILE = cls.saved
        cls.proxy.shutdown()
        for server in (cls.up_a, cls.up_busy, cls.up_wrong, cls.up_array, cls.up_b):
            server.shutdown()
        cls.tmp.cleanup()

    def setUp(self):
        _Embedder.hits.clear()
        self.mod._target_down_until.clear()
        self.mod._target_semaphores.clear()
        self.mod._target_in_flight.clear()

    def _write_pool(self, pool):
        with open(self.pool_file, "w", encoding="utf-8") as fh:
            json.dump(pool, fh)

    def _post(self, inputs):
        body = json.dumps({"model": "embeddinggemma-300m", "input": inputs}).encode()
        req = urllib.request.Request(
            self.embed_url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        return urllib.request.urlopen(req, timeout=30)

    def test_embed_routes_batch_to_one_member(self):
        self._write_pool({
            "enabled": True, "pool": "qmd-embed", "model": "embeddinggemma-300m",
            "dimensions": 768,
            "members": [{"name": "one", "url": self.base_a, "weight": 1}],
        })
        with self._post(["x", "y", "z"]) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode())
        self.assertEqual(len(data["data"]), 3)
        self.assertEqual(len(_Embedder.hits), 1)  # batch stays atomic on one member
        self.assertEqual(_Embedder.hits[0][1]["input"], ["x", "y", "z"])

    def test_busy_member_fails_over_to_next(self):
        saved_random = self.mod.random
        self.mod.random = _PickFirst
        self.addCleanup(lambda: setattr(self.mod, "random", saved_random))
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [
                {"name": "busy", "url": self.base_busy, "weight": 1},
                {"name": "b", "url": self.base_b, "weight": 1},
            ],
        })
        with self._post("ping") as resp:
            self.assertEqual(resp.status, 200)
        with self._post("ping2") as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "busy"), 1)
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "b"), 2)

    def test_wrong_dimensions_member_is_cooled_down(self):
        saved_random = self.mod.random
        self.mod.random = _PickFirst
        self.addCleanup(lambda: setattr(self.mod, "random", saved_random))
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [
                {"name": "wrong", "url": self.base_wrong, "weight": 100},
                {"name": "b", "url": self.base_b, "weight": 1},
            ],
        })
        with self._post("ping") as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode())
        self.assertEqual(len(data["data"][0]["embedding"]), 768)  # served by b, not wrong-dims
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "wrong-dims"), 1)  # tried once, then cooled
        with self._post("again") as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "b"), 2)

    def test_mixed_member_models_refuse_the_pool(self):
        self._write_pool({
            "enabled": True, "dimensions": 768,
            "members": [
                {"name": "m1", "url": self.base_a, "model": "embeddinggemma-300m"},
                {"name": "m2", "url": self.base_b, "model": "other-embed"},
            ],
        })
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post("ping")
        self.assertEqual(caught.exception.code, 503)
        self.assertEqual(_Embedder.hits, [])




    def test_embed_rows_ok_rejects_malformed_batches(self):
        good = json.dumps({"data": [{"embedding": [0.0] * 768}]}).encode()
        self.assertTrue(self.mod._embed_rows_ok(good, 768, 1))
        self.assertFalse(self.mod._embed_rows_ok(b"[]", 768, 1))  # top-level array, not an error crash
        self.assertFalse(self.mod._embed_rows_ok(b'{"data": []}', 768, 1))  # empty batch
        self.assertFalse(self.mod._embed_rows_ok(good, 768, 2))  # one vector for two inputs
        self.assertFalse(self.mod._embed_rows_ok(good, 384, 1))  # wrong dims
        self.assertFalse(self.mod._embed_rows_ok(b'{"data": [{"embedding": "x"}]}', 768, 1))
        self.assertFalse(self.mod._embed_rows_ok(b"not-json", 768, 1))

    def test_embed_rows_ok_rejects_non_finite_components(self):
        good = json.dumps({"data": [{"embedding": [0.5, 1, -0.25]}]}).encode()
        self.assertTrue(self.mod._embed_rows_ok(good, 3, 1))  # int and float components ok
        for bad in ([None, 0.2, 0.3], [True, 0.2, 0.3], ["x", 0.2, 0.3]):
            body = json.dumps({"data": [{"embedding": bad}]}).encode()
            self.assertFalse(self.mod._embed_rows_ok(body, 3, 1), bad)
        # NaN/Infinity are not representable in JSON; encode them as produced
        # anyway by a lax upstream serializer.
        for bad in (b'{"data": [{"embedding": [NaN, 0.2, 0.3]}]}',
                    b'{"data": [{"embedding": [Infinity, 0.2, 0.3]}]}'):
            self.assertFalse(self.mod._embed_rows_ok(bad, 3, 1), bad)
        huge = ('{"data": [{"embedding": [%s, 0.2, 0.3]}]}' % ("1" * 400)).encode()
        self.assertFalse(self.mod._embed_rows_ok(huge, 3, 1))  # int overflow -> invalid, no crash

    def test_flat_token_array_is_one_input(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}],
        })
        with self._post([1, 2, 3, 4]) as resp:
            data = json.loads(resp.read())
            self.assertEqual(len(data["data"]), 1)  # one vector for the token array

    def test_top_level_array_body_fails_over(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [
                {"name": "array", "url": self.base_array, "weight": 100},
                {"name": "b", "url": self.base_b, "weight": 1},
            ],
        })
        saved_random = self.mod.random
        self.mod.random = _PickFirst
        self.addCleanup(lambda: setattr(self.mod, "random", saved_random))
        with self._post("ping") as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "array-body"), 1)
        self.assertEqual(sum(1 for k, _ in _Embedder.hits if k == "b"), 1)

    def test_conflicting_requested_dimensions_rejected(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}],
        })
        body = json.dumps({"model": "embeddinggemma-300m", "input": "x", "dimensions": 256}).encode()
        req = urllib.request.Request(self.embed_url, data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(caught.exception.code, 400)
        self.assertEqual(_Embedder.hits, [])

    def _status(self, path, payload):
        req = urllib.request.Request(self.embed_url.replace("/v1/embeddings", path), data=json.dumps(payload).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status
        except urllib.error.HTTPError as err:
            return err.code

    def test_request_no_member_can_answer_leaves_the_pool_up(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}, {"name": "b", "url": self.base_b}],
        })
        for payload in (
            {}, {"input": []}, {"input": None}, {"input": 7}, {"input": {"text": "x"}},
            {"input": [1, "x"]}, {"input": [1, 2.5]}, {"input": [True, "x"]},
            {"input": "x", "encoding_format": "int8"},
            {"input": "x", "dimensions": -1}, {"input": "x", "dimensions": "768"}, {"input": "x", "dimensions": 768.5}, {"input": "x", "dimensions": True},
        ):
            with self.subTest(payload):
                _Embedder.hits.clear()
                self.assertEqual(self._status("/v1/embeddings", payload), 400)
                self.assertEqual(_Embedder.hits, [])
                self.assertEqual(self._status("/v1/embeddings", {"input": "good", "encoding_format": "float"}), 200)

    def test_whole_number_dimensions_written_as_a_float_still_work(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768.0,
            "members": [{"name": "a", "url": self.base_a}],
        })
        self.assertEqual(self._status("/v1/embeddings", {"input": "x"}), 200)
        self.assertEqual(self._status("/v1/embeddings", {"input": "x", "dimensions": 768.0}), 200)

    def test_requests_that_worked_before_still_work(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}],
        })
        for payload in (
            {"input": "x", "dimensions": 0}, {"input": "x", "dimensions": None}, {"input": "x", "encoding_format": None},
            {"input": [1, 2]}, {"input": [[1, 2], [3]]}, {"input": [[1, 2], "x"]},
            # The stock OpenAI client asks for base64; this member answers with plain numbers.
            {"input": "x", "encoding_format": "base64"},
        ):
            with self.subTest(payload):
                self.assertEqual(self._status("/v1/embeddings", payload), 200)

    def test_base64_vectors_pass_only_when_asked_for_and_the_right_size(self):
        def body(vector):
            return json.dumps({"data": [{"embedding": base64.b64encode(struct.pack(f"<{len(vector)}f", *vector)).decode()}]}).encode()
        ok = self.mod._embed_rows_ok
        self.assertTrue(ok(body([0.5] * 768), 768, 1, allow_base64=True))
        self.assertFalse(ok(body([0.5] * 768), 768, 1))  # the caller asked for plain numbers
        self.assertFalse(ok(body([0.5] * 384), 768, 1, allow_base64=True))
        self.assertFalse(ok(body([float("nan")] * 768), 768, 1, allow_base64=True))
        for text in ("not base64!", "AAA=", "é"):
            self.assertFalse(ok(json.dumps({"data": [{"embedding": text}]}).encode(), None, 1, allow_base64=True), text)

    def test_trailing_slash_and_query_stay_on_the_pool(self):
        cloud, cloud_base = _serve("cloud")
        self.addCleanup(cloud.shutdown)
        saved_cloud = self.mod.MINIMAX
        self.mod.MINIMAX = cloud_base
        self.addCleanup(lambda: setattr(self.mod, "MINIMAX", saved_cloud))
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}],
        })
        for path in ("/v1/embeddings/", "/v1/embeddings//", "/v1/embeddings/?trace=1"):
            with self.subTest(path):
                _Embedder.hits.clear()
                self.assertEqual(self._status(path, {"input": "private"}), 200)
                self.assertEqual([kind for kind, _ in _Embedder.hits], ["a"])
        for path in ("/v1/Embeddings", "/v1/embeddings%2f", "/v1%2fembeddings", "/v1/embeddings/.", "/v1/Chat/Completions", "/"):
            with self.subTest(path):
                _Embedder.hits.clear()
                self.assertEqual(self._status(path, {"input": "private"}), 404)
                self.assertEqual(_Embedder.hits, [])
        # No chat pool is set here: a pool route answers 503 and must not reach the cloud.
        _Embedder.hits.clear()
        saved_pool = self.mod.POOL_FILE
        self.mod.POOL_FILE = ""
        self.addCleanup(lambda: setattr(self.mod, "POOL_FILE", saved_pool))
        self.assertEqual(self._status("/v1/chat/completions/", {"messages": []}), 503)
        self.assertEqual(_Embedder.hits, [])

    def test_requested_dimensions_validated_against_response(self):
        # Pool has no fixed dims; the caller's requested dims gate the answer.
        # The 768 member is marked down; the 384 member matches and serves.
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m",
            "members": [
                {"name": "a", "url": self.base_a, "weight": 100},
                {"name": "wrong", "url": self.base_wrong, "weight": 1},
            ],
        })
        saved_random = self.mod.random
        self.mod.random = _PickFirst
        self.addCleanup(lambda: setattr(self.mod, "random", saved_random))
        body = json.dumps({"model": "embeddinggemma-300m", "input": "x", "dimensions": 384}).encode()
        req = urllib.request.Request(self.embed_url, data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode())
        self.assertEqual(len(data["data"][0]["embedding"]), 384)

    def test_extra_model_does_not_override_pool_model(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a, "extra": {"model": "rogue-model"}}],
        })
        with self._post("ping") as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual(_Embedder.hits[0][1]["model"], "embeddinggemma-300m")

    def test_embed_extra_cannot_replace_input(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"url": self.base_a, "extra": {"input": ["other", "text"], "truncate": True}}],
        })
        with self._post(["first", "second"]) as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual([payload["input"] for _, payload in _Embedder.hits], [["first", "second"]])
        self.assertTrue(_Embedder.hits[0][1]["truncate"])

    def test_non_object_extra_refuses_the_pool(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m",
            "members": [{"name": "a", "url": self.base_a, "extra": ["rogue"]}],
        })
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self._post("ping")
        self.assertEqual(caught.exception.code, 503)
        self.assertEqual(_Embedder.hits, [])

    def test_query_string_still_routes_to_pool(self):
        self._write_pool({
            "enabled": True, "model": "embeddinggemma-300m", "dimensions": 768,
            "members": [{"name": "a", "url": self.base_a}],
        })
        body = json.dumps({"model": "embeddinggemma-300m", "input": "x"}).encode()
        req = urllib.request.Request(self.embed_url + "?ignored=1", data=body,
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            self.assertEqual(resp.status, 200)
        self.assertEqual(len(_Embedder.hits), 1)  # pool served it, not the MiniMax passthrough

    def test_missing_body_on_pool_endpoint_is_400(self):
        req = urllib.request.Request(self.embed_url, data=b"",
                                     headers={"Content-Type": "application/json"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(caught.exception.code, 400)
        self.assertEqual(_Embedder.hits, [])


def test_pool_wait_does_not_miss_a_cooldown_before_the_deadline(monkeypatch):
    mod = load_proxy_module()
    now = [10.0]
    target = {"base": "http://embed.example", "slots": 1, "weight": 1}
    ready_at = 10.03125
    mod._target_down_until[("pool", target["base"])] = ready_at

    def advance(seconds):
        now[0] += seconds

    def poll(_socket, wait=0.0):
        advance(wait)
        return False

    monkeypatch.setattr(mod, "time", SimpleNamespace(monotonic=lambda: now[0], sleep=advance))
    monkeypatch.setattr(mod, "_caller_eof", poll)
    picked = mod._acquire_target("pool", [target], None, 10.0625, "embed pool")
    assert picked is not None and picked[0] == target
    picked[1].release()
    assert now[0] == ready_at


def test_pool_failover_does_not_wait_before_trying_a_ready_member(tmp_path, monkeypatch):
    mod = load_proxy_module()
    mod.random = _PickFirst
    bases = ["http://first.example", "http://second.example"]
    pool_file = tmp_path / "pool.json"
    pool_file.write_text(json.dumps({
        "enabled": True, "model": "m", "targets": [{"base": base} for base in bases],
    }))
    mod.EMBED_POOL_FILE = mod.POOL_FILE = str(pool_file)
    handler = object.__new__(mod.Handler)
    handler.connection = None
    handler.headers = {}
    calls, waits = [], []

    def post(base, *_args):
        calls.append(base)
        return (503, b"{}", None) if base == bases[0] else (200, b'{"data":[{"embedding":[1]}]}', None)

    def poll(_socket, wait=0.0):
        waits.append(wait)
        return False

    monkeypatch.setattr(mod, "post", post)
    monkeypatch.setattr(mod, "_caller_eof", poll)
    for path, route, payload in (
        ("/v1/embeddings", handler._embed_via_pool, {"input": "sample"}),
        ("/v1/chat/completions", handler._route_chat, {"messages": []}),
    ):
        handler.path = path
        mod._target_down_until.clear()
        calls.clear()
        assert route(payload)[0] == 200
        assert calls == bases
    assert not any(waits), "only queueing should wait for caller EOF"


def test_embed_response_identifies_every_input_once():
    mod = load_proxy_module()
    first, second = {"embedding": [1], "index": 0}, {"embedding": [2], "index": 1}

    def valid(*rows):
        return mod._embed_rows_ok(json.dumps({"data": rows}), None, len(rows))

    assert valid(second, first)  # explicit indices still allow responses out of order
    assert valid({"embedding": [1]}, {"embedding": [2]})  # implicit positions
    assert not valid(first, {**second, "index": 0})
    assert not valid(first, {**second, "index": 2})
    assert not valid(first, {**second, "index": True})
    assert not valid(second, {"embedding": [1]})  # implicit position collides with explicit index


def test_embed_response_requires_nonempty_vectors_of_one_size():
    mod = load_proxy_module()
    for vectors in ([[]], [[1], [1, 2]]):
        body = json.dumps({"data": [{"embedding": vector} for vector in vectors]})
        assert not mod._embed_rows_ok(body, None, len(vectors)), vectors
class EnvFloatConfigTest(unittest.TestCase):
    """A numeric knob with a typo'd value must not traceback at import: the
    proxy falls back to the default and says so on stderr."""

    def _load_with(self, **env):
        here = os.path.dirname(os.path.abspath(__file__))
        spec = importlib.util.spec_from_file_location(
            "remnic_llm_proxy_env", os.path.join(here, "remnic-llm-proxy.py"))
        old = {k: os.environ.get(k) for k in env}
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)  # a knob may be absent in a clean environment
            else:
                os.environ[k] = v
        try:
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return mod

    def test_garbage_knob_falls_back_to_default(self):
        mod = self._load_with(EMBED_TIMEOUT_S="3s", EMBED_DEADLINE_S="", POOL_FAIL_COOLDOWN_S="30s")
        self.assertEqual(mod.EMBED_TIMEOUT_S, 3.0)
        self.assertEqual(mod.EMBED_DEADLINE_S, 30.0)
        self.assertEqual(mod.FAIL_COOLDOWN_S, 30.0)

    def test_valid_knob_and_empty_value_are_honoured(self):
        mod = self._load_with(EMBED_TIMEOUT_S="7.5", EMBED_DEADLINE_S="60")
        self.assertEqual(mod.EMBED_TIMEOUT_S, 7.5)
        self.assertEqual(mod.EMBED_DEADLINE_S, 60.0)
        clean = self._load_with(EMBED_TIMEOUT_S=None)
        self.assertEqual(clean.EMBED_TIMEOUT_S, 3.0)

    # knob in the environment -> name in the module, default, whether zero means something
    KNOBS = {
        "POOL_MAX_INFLIGHT": ("MAX_POOL_INFLIGHT", 2, True),
        "RECALL_MAX_POOL_INFLIGHT": ("MAX_RECALL_POOL_INFLIGHT", 4, True),
        "GENERAL_MAX_POOL_INFLIGHT": ("MAX_GENERAL_POOL_INFLIGHT", 2, True),
        "EMBED_MEMBER_SLOTS": ("EMBED_MEMBER_SLOTS", 8, True),
        "POOL_FAIL_COOLDOWN_S": ("FAIL_COOLDOWN_S", 30.0, True),
        "EMBED_TIMEOUT_S": ("EMBED_TIMEOUT_S", 3.0, False),
        "EMBED_DEADLINE_S": ("EMBED_DEADLINE_S", 30.0, False),
        "PREFILL_TOK_S": ("PREFILL_TOK_S", 129.0, False),
        "DECODE_TOK_S": ("DECODE_TOK_S", 19.9, False),
        "QUEUE_BUDGET_S": ("QUEUE_BUDGET_S", 300.0, True),
    }

    def _value(self, knob, raw):
        """The value the module takes for `knob`, and what it says on stderr."""
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            mod = self._load_with(**{knob: raw})
        return getattr(mod, self.KNOBS[knob][0]), said.getvalue()

    def test_every_numeric_knob_survives_a_value_it_cannot_use(self):
        for knob, (_, default, zero_ok) in self.KNOBS.items():
            bad = ["3s", "1,5", "nan"] + ([] if isinstance(default, int) else ["-3"] + ([] if zero_ok else ["0"]))
            for raw in bad:
                with self.subTest(knob=knob, raw=raw):
                    value, said = self._value(knob, raw)
                    self.assertEqual((value, type(value)), (default, type(default)))
                    self.assertIn(f"WARN: {knob}={raw!r}", said)

    def test_a_knob_that_is_unset_blank_or_usable_is_taken_without_a_word(self):
        for knob, (_, default, zero_ok) in self.KNOBS.items():
            usable = {None: default, "": default, " ": default, " 7 ": type(default)(7)}
            if zero_ok:
                usable["0"] = type(default)(0)
            if isinstance(default, float):
                usable["inf"] = float("inf")  # no limit
            for raw, expected in usable.items():
                with self.subTest(knob=knob, raw=raw):
                    self.assertEqual(self._value(knob, raw), (expected, ""))

    def test_every_number_from_the_environment_goes_through_the_helper(self):
        """A new knob read with a bare int() or float() would bring the traceback back."""
        with open(self._load_with().__file__, encoding="utf-8") as fh:
            source = fh.read()
        self.assertEqual(re.findall(r"(?:int|float)\(\s*os\.(?:environ|getenv)[^\n]*", source), [])
        self.assertEqual(set(re.findall(r'_env_number\("(\w+)"', source)), set(self.KNOBS))

    def test_a_default_of_no_slots_is_a_reason_and_not_a_silent_eight(self):
        with tempfile.TemporaryDirectory() as folder:
            pool = os.path.join(folder, "pool.json")
            with open(pool, "w", encoding="utf-8") as fh:
                json.dump({"enabled": True, "targets": [{"base": "http://127.0.0.1:9", "model": "m"}]}, fh)
            mod = self._load_with(EMBED_MEMBER_SLOTS="0", EMBED_POOL_FILE=pool)
            self.assertIn("slots must be at least 1", mod.pool_problems()["embed_pool"])


if __name__ == "__main__":
    unittest.main()
