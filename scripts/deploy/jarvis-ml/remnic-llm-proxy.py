#!/usr/bin/env python3
"""Remnic LLM routing proxy for jarvis-ml (127.0.0.1:4399).

Remnic's `localLlmUrl` and `localLlmFastUrl` point here. One proxy, three rules:

1. Chat completion POSTs go to POOL_FILE (trained extraction pool) by default.
   A pool file either names one upstream ({base, model, key}) or lists several
   under "targets" (each {base, key, slots, model?}); a call takes the first
   target with a free slot, a busy/failing target is skipped for
   POOL_FAIL_COOLDOWN_S, and all targets must declare the same trained model
   name or the pool is refused.
   POST /v1/embeddings routes to EMBED_POOL_FILE (qmd embed members, same
   target machinery): one member per request, EMBED_TIMEOUT_S per attempt,
   and a member returning vectors with the wrong `dimensions` count is
   cooled down like a failing one — wrong dims would corrupt the index.
   An unset or unusable pool file answers 503 with the reason; /health lists
   it under "pool_problems" and startup logs it to stderr. That includes a
   base that is no http(s) URL and a key that no HTTP header can carry.
   A pool file is read again for every request: a changed `slots` counts for
   the next call, with no restart.
   Two optional limits in a pool file keep one large request from holding a
   pool back (unset or 0: no limit). Both count tokens by estimate, 3
   characters each, which is high.
   "max_prompt_tokens" (chat): a prompt over it gets a 413 before it takes a
   slot. Priority calls (extraction, below) are exempt.
   "max_batch_tokens" (embeddings): a batch over it is sent in several parts,
   one after the other, and answered as one.
   When RECALL_POOL_FILE is set and the caller sends `X-Remnic-Operation`
   matching recall-side ops (see `should_use_recall_pool`), the same request
   goes to the recall pool instead (e.g. jarvis-ml qwen 4-slot on :8091).
   `X-Remnic-Priority` may be present for operator visibility; routing ignores it.
   On the extraction pool, `X-Remnic-Operation` matching the extraction
   family (PRIORITY_OPERATIONS to override) gets first claim on freed slots:
   ordinary callers hold back while a priority caller is queued, so queued
   extraction drains ahead of summary work.
   Dedicated extraction lane: when GENERAL_POOL_FILE is set, POOL_FILE serves
   the extraction family only and every other non-recall chat call (summary,
   consolidation, unlabelled) goes to the general pool. Each lane has its own
   slots, queue and failure cooldowns in this proxy, so a long or oversized
   general prompt, or a busy answer it draws, cannot take an extraction slot
   or cool the extraction lane down here. That is proxy-side isolation only:
   when both files name the same upstream, that server must really have at
   least the two slot counts combined (or reserve them per lane itself), or
   a general request can still delay extraction inside the server. The
   general pool must resolve to the trained pool's model (the policy below)
   and must be a different file; a general pool that is missing, disabled or
   refused fails 503 immediately and never spills onto the extraction lane.
   Trained-model-only policy (Joshua, 2026-11-06): memory-writing paths stay
   on the trained pool; recall-side local LLM ops may use the recall pool.
   If RECALL_POOL_FILE is unset/disabled, recall ops get 503 immediately (no
   fallback to the extraction pool — that path recreates 30–70 s recall stalls).
   remnic-server is the only client of this proxy. NO MiniMax or other
   fallback: pool missing/disabled fails 503 immediately; a target that is
   busy or failing (429/5xx/transport error) is skipped for a while (see
   `cooldown_s`: a full one only as long as it asks) and tried again until
   CHAT_TIMEOUT_S, then 503. The 503 comes sooner when no target can be back
   by then. Caller deadlines are respected structurally: the disconnect
   watcher aborts any wait the moment the caller gives up (fast ops cap at
   localLlmFastTimeoutMs=150 s, task ops at localLlmTimeoutMs=600 s).
2. Every other GET (/v1/models, backend detection) passes to MiniMax. Any
   other POST gets a 404 here, so no request text leaves through this route.
3. GET /health reports queue depth (in-flight + busy-wait counters)
   without touching any upstream.

The reranker (QMD rerank) does not traverse this proxy and is unchanged.

shortcut: non-streaming only; Remnic does not stream these calls.
Cancellation: when the downstream caller disconnects, the pending upstream
request is torn down promptly (see _cancellable_open); no fallback is sent.
"""
import base64
import contextlib
import errno
import functools
import http.client
import json
import math
import os
import random
import re
import select
import socket
import ssl
import struct
import sys
import urllib.parse
import threading
import time
import traceback
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MINIMAX = "https://api.minimax.io"
# POOL_FILE and RECALL_POOL_FILE must be set in the environment (see jarvis-ml deploy notes).
POOL_FILE = os.environ.get("POOL_FILE", "")
RECALL_POOL_FILE = os.environ.get("RECALL_POOL_FILE", "")
EMBED_POOL_FILE = os.environ.get("EMBED_POOL_FILE", "")
# Optional. Set: POOL_FILE becomes the dedicated extraction lane and the rest
# of the non-recall chat traffic uses this pool. Unset: one shared pool.
GENERAL_POOL_FILE = os.environ.get("GENERAL_POOL_FILE", "")

CANCEL_POLL = 0.1  # downstream liveness poll cadence; bounds cancel latency and watcher join
BUSY_STATUSES = {429, 500, 502, 503}  # engine busy/unavailable: wait and retry, never fall back
BUSY_WAIT_S = 10.0      # a target that answers 429 without naming a wait is skipped this long
MIN_BUSY_WAIT_S = 1.0   # shortest skip, whatever wait the target names
CHAT_TIMEOUT_S = 600.0  # total budget per chat request including busy waits (caller caps: 150 s fast / 600 s task; abort ends waits)
TIMEOUT_STATUS = 504    # computed upstream timeout expired; the call is not retried


def _env_number(name, default, zero_ok=False):
    """One numeric knob from the environment, of the type of its default.

    A value the proxy cannot use falls back to the default with a stderr note
    instead of a traceback at import: a typo in one knob must not take the whole
    proxy down before it can serve /health. A float is a time or a rate, so nan
    and numbers below zero are no use either, nor is zero unless `zero_ok`; inf
    is taken, as no limit. A whole number below 1 is left alone: it is a default
    for `slots`, and the pool check names it as the reason when a pool uses it.
    """
    raw = os.environ.get(name, "")
    if not raw.strip():
        return default
    whole = isinstance(default, int)
    try:
        value = int(raw) if whole else float(raw)
    except ValueError:
        problem = "is not a whole number" if whole else "is not a number"
    else:
        if whole or value > 0 or (zero_ok and value == 0):  # nan is neither
            return value
        problem = "must be zero or more" if zero_ok else "must be more than zero"
    print(f"WARN: {name}={raw!r} {problem}; using {default}", file=sys.stderr)
    return default


MAX_POOL_INFLIGHT = _env_number("POOL_MAX_INFLIGHT", 2)  # Studio chat requests in flight at once
MAX_RECALL_POOL_INFLIGHT = _env_number("RECALL_MAX_POOL_INFLIGHT", 4)
MAX_GENERAL_POOL_INFLIGHT = _env_number("GENERAL_MAX_POOL_INFLIGHT", 2)
FAIL_COOLDOWN_S = _env_number("POOL_FAIL_COOLDOWN_S", 30.0, zero_ok=True)  # a failing target is skipped this long
EMBED_TIMEOUT_S = _env_number("EMBED_TIMEOUT_S", 3.0)  # per-member embed attempt; timeout fails over
EMBED_DEADLINE_S = _env_number("EMBED_DEADLINE_S", 30.0)  # total embed budget; under the daemon's ~60 s query budget
EMBED_MEMBER_SLOTS = _env_number("EMBED_MEMBER_SLOTS", 8)  # default concurrency per embed member
PREFILL_TOK_S = _env_number("PREFILL_TOK_S", 129.0)   # prompt processing rate of the pool (default: Studio)
DECODE_TOK_S = _env_number("DECODE_TOK_S", 19.9)     # generation rate of the pool (default: Studio; Spark under load measured about 2)
TIMEOUT_MARGIN = 1.25   # multiplier on prefill + decode time
TIMEOUT_FLOOR_S = 15.0  # seconds added on top (connect, queueing inside the engine)
QUEUE_BUDGET_S = _env_number("QUEUE_BUDGET_S", 300.0, zero_ok=True)  # added to request_timeout_s (not a wall-clock queue cap; verified 322s wall under load)
CHARS_PER_TOKEN = 3.0   # conservative: overestimates prompt tokens, lengthens the timeout
DEFAULT_MAX_TOKENS = 4096
_lock = threading.Lock()
# Per (pool file, target base): slot semaphore and cooldown end for a failing target.
_target_semaphores = {}
# Per pool file: queued priority calls; ordinary calls hold back while > 0.
_priority_waiters = {}
_target_in_flight = {}
_target_down_until = {}
_health = {
    "prompt_too_large_total": 0,
    "extraction_in_flight": 0,
    "pool_active": 0,
    "recall_in_flight": 0,
    "recall_pool_active": 0,
    "extraction_busy_waits_total": 0,
    "recall_busy_waits_total": 0,
    "extraction_last_busy_unix": 0.0,
    "recall_last_busy_unix": 0.0,
    "extraction_last_503_unix": 0.0,
    "recall_last_503_unix": 0.0,
    "general_in_flight": 0,
    "general_pool_active": 0,
    "general_busy_waits_total": 0,
    "general_last_busy_unix": 0.0,
    "general_last_503_unix": 0.0,
    "embed_in_flight": 0,
    "embed_last_503_unix": 0.0,
}

DEFAULT_RECALL_OPERATIONS = frozenset({
    "recall",
    "rerank",
    "recognition-tier",
    "deep-recall-policy",
    "deep_recall",
    "who_knows",
})


def should_use_recall_pool(headers) -> bool:
    """Route when remnic sends X-Remnic-Operation for recall-side local LLM work."""
    op = (headers.get("X-Remnic-Operation") or "").strip()
    if not op:
        return False
    override = os.environ.get("RECALL_OPERATIONS", "").strip()
    if override:
        return op in {part.strip() for part in override.split(",") if part.strip()}
    if op == "recall" or op.startswith(("recall_", "recall-")):
        return True
    return op in DEFAULT_RECALL_OPERATIONS


def is_priority_operation(headers) -> bool:
    """Backlog-draining ops (extraction family) get first claim on freed slots.

    Extraction drains a growing queue; lcm/hourly summaries are periodic
    background work that can wait behind it.
    """
    op = (headers.get("X-Remnic-Operation") or "").strip()
    if not op:
        return False
    override = os.environ.get("PRIORITY_OPERATIONS", "").strip()
    if override:
        return op in {part.strip() for part in override.split(",") if part.strip()}
    return op.startswith("extraction")


def chat_lane(headers) -> str:
    """The lane a chat call runs in: "recall", "extraction" or "general".

    Without GENERAL_POOL_FILE every non-recall call shares the extraction
    pool. With it, only the extraction family stays there; a call without
    an operation header is not known to be extraction and goes general.
    """
    if should_use_recall_pool(headers):
        return "recall"
    if GENERAL_POOL_FILE and not is_priority_operation(headers):
        return "general"
    return "extraction"


class CallerDisconnected(Exception):
    """The downstream caller closed its connection; no further upstream work is done."""


def _caller_eof(sock, wait: float = 0.0):
    """True once sock is readable and peeked empty (caller gone), or sock itself is dead."""
    try:
        ready, _, _ = select.select([sock], [], [], wait)
    except (OSError, ValueError):
        return True
    if not ready:
        return False
    try:
        return sock.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


def _teardown(conn):
    # http.client moves the socket into the response object once headers arrive
    # (conn.sock becomes None), so tear down the socket we dialed, not conn.sock.
    sock = getattr(conn, "live_sock", None) or getattr(conn, "sock", None)
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass
    conn.sock = None


def _watch_caller(downstream, cancel, conns, wake):
    """Bounded select(MSG_PEEK) watcher: caller EOF cancels and tears down the upstream links.

    `wake` turns readable when the upstream call is over. Without it the watcher
    sat out its poll, and the answer to the caller waited for that: every call
    through the proxy ended on a multiple of CANCEL_POLL.
    """
    try:
        while not cancel.is_set():
            try:
                ready, _, _ = select.select([downstream, wake], [], [], CANCEL_POLL)
            except (OSError, ValueError):
                ready = [downstream]  # a dead caller socket: _caller_eof says so
            if downstream in ready and _caller_eof(downstream):
                cancel.set()
                for conn in list(conns):
                    _teardown(conn)
                return
    finally:
        wake.close()


class _UpstreamConnection(http.client.HTTPConnection):
    """HTTPConnection whose dial is pollable so caller disconnect can cancel it."""

    def __init__(self, *args, context=None, gone=None, **kwargs):
        if context is not None:
            self.default_port = 443  # before super() parses host/port
        super().__init__(*args, **kwargs)
        self.context = context
        self.gone = gone

    def connect(self):
        self.sock = self._dial()
        if self.context is not None:
            self.sock = self.context.wrap_socket(self.sock, server_hostname=self.host)
        self.live_sock = self.sock

    def _dial(self):
        """Connect to the first address of the host that answers.

        A name can have several addresses, and a server may listen on one of
        them only: `localhost` is ::1 before 127.0.0.1 on most hosts, and most
        model servers listen on 127.0.0.1. Each address gets an equal share of
        the time that is left, so one that never answers cannot use all of it.
        """
        timeout_s = float(self.timeout) if self.timeout is not None else 0.0
        deadline = time.monotonic() + timeout_s
        addresses = socket.getaddrinfo(self.host, self.port, 0, socket.SOCK_STREAM)
        for position, (family, *_rest, addr) in enumerate(addresses):
            last = position == len(addresses) - 1
            now = time.monotonic()
            try:
                sock = self._dial_one(family, addr, deadline if last else now + (deadline - now) / (len(addresses) - position))
            except OSError:
                if last:
                    raise
                continue
            sock.setblocking(True)
            sock.settimeout(self.timeout)
            return sock
        raise OSError(errno.EADDRNOTAVAIL, "the upstream host has no address")

    def _dial_one(self, family, addr, deadline):
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.setblocking(False)
        try:
            sock.connect(addr)
        except BlockingIOError:
            pass
        except OSError:
            sock.close()
            raise
        while True:
            if self.gone and self.gone():
                sock.close()
                raise CallerDisconnected("downstream caller disconnected")
            left = deadline - time.monotonic()
            if left <= 0:
                sock.close()
                raise TimeoutError(errno.ETIMEDOUT, "upstream connect timed out")
            if not select.select([], [sock], [], min(CANCEL_POLL, left))[1]:
                continue
            err = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if err == 0:
                break
            if err in (errno.EINPROGRESS, errno.EALREADY, errno.EWOULDBLOCK, errno.EINTR):
                continue
            sock.close()
            raise OSError(err, os.strerror(err))
        return sock


class _HTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, conn_factory):
        super().__init__()
        self._conn_factory = conn_factory

    def http_open(self, req):
        return self.do_open(self._conn_factory, req)


class _HTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, conn_factory):
        super().__init__()  # default validating SSL context, same as urlopen
        self._conn_factory = conn_factory

    def https_open(self, req):
        # CPython 3.11 leaves _context None here (3.12+ fills it in), and a
        # None context makes _UpstreamConnection skip TLS on port 443.
        context = getattr(self, "_context", None) or ssl.create_default_context()
        return self.do_open(self._conn_factory, req, context=context)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse redirects that would carry Authorization to another origin or off TLS."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        old = urllib.parse.urlparse(req.full_url)
        dest = urllib.parse.urlparse(new.full_url)
        if (old.scheme, old.netloc) != (dest.scheme, dest.netloc) or (dest.scheme != "https" and old.scheme == "https"):
            return None
        return new


def _tracked(conns, factory):
    def make(*args, **kwargs):
        conn = factory(*args, **kwargs)
        conns.append(conn)
        return conn
    return make


@contextlib.contextmanager
def _cancellable_open(req, timeout, downstream):
    """urlopen over a watcher-cancellable connection.

    Redirect (301/302/303 -> GET, 307/308 keep method+body), HTTPError mapping and
    Authorization handling stay stock urllib; only the dial and teardown are ours.
    DNS resolution happens before the pollable dial and is not interruptible.
    """
    gone = (lambda: _caller_eof(downstream)) if downstream is not None else None
    conns = []
    factory = functools.partial(_UpstreamConnection, gone=gone)
    opener = urllib.request.build_opener(
        _HTTPHandler(_tracked(conns, factory)),
        _HTTPSHandler(_tracked(conns, factory)),
        _SafeRedirectHandler(),
    )
    cancel = threading.Event()
    watcher = None
    if downstream is not None:
        wake, call_over = socket.socketpair()
        watcher = threading.Thread(target=_watch_caller, args=(downstream, cancel, conns, wake), daemon=True)
        watcher.start()
    keep_response = False
    try:
        yield opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as err:
        # Drain and close the error body while the watcher is still active:
        # after the finally joins the watcher, err.read() can hang or raise
        # where sibling except clauses cannot route it to failover. The body
        # is stashed on err.drained_body for the caller's except clause.
        try:
            err.drained_body = err.read()
        finally:
            err.close()
        keep_response = False
        raise
    except CallerDisconnected:
        raise
    except BaseException as err:
        if cancel.is_set():
            raise CallerDisconnected("downstream caller disconnected") from err
        raise
    finally:
        cancel.set()
        if watcher is not None:
            call_over.close()  # the watcher's poll ends now, not when its time is up
            watcher.join(CANCEL_POLL * 3)
        if not keep_response:
            for conn in conns:
                conn.close()


def read_pool_file(env_name, path):
    """Load one pool file: (pool, None), or (None, what the operator must fix).

    Unset, missing, malformed and disabled used to look the same, so a pool
    that was never configured answered 503 for weeks unnoticed. The reason
    names the variable only; it never quotes the path or the file's contents.
    """
    if not path:
        return None, f"{env_name} is not set"
    try:
        with open(path, encoding="utf-8") as fh:
            pool = json.load(fh)
    except FileNotFoundError:
        return None, f"the file {env_name} names does not exist"
    except OSError as err:
        return None, f"the file {env_name} names cannot be read: {err.strerror}"
    except (ValueError, RecursionError):
        return None, f"the file {env_name} names is not valid JSON"
    if not isinstance(pool, dict):
        return None, f"the file {env_name} names must hold a JSON object"
    enabled = pool.get("enabled", False)
    if not isinstance(enabled, bool):
        return None, f"the pool {env_name} names: enabled must be a boolean"
    if not enabled:
        return None, f"the pool {env_name} names is not enabled"
    if not (pool.get("base") or pool.get("targets") or pool.get("members")):
        return None, f"the pool {env_name} names lists no base, targets or members"
    return pool, None


def load_pool():
    return read_pool_file("POOL_FILE", POOL_FILE)[0]


def load_general_pool():
    """The general-lane pool, or (None, reason) when it must not be used.

    Refused when it is the file of another lane (no isolation: the extraction,
    recall or embed pool, also through a symlink or a second path) or when
    it does not resolve to the trained pool's model (trained-model-only
    policy). Both pools are resolved the way calls are routed, so a model
    named only on targets counts, and a general pool naming no model is
    refused: its calls would otherwise run on whatever model the caller sent.
    The reason keeps the "pool missing or disabled" wording the caller treats
    as a terminal configuration error, not as saturation.
    """
    # Slots, cooldowns and waiters are kept per pool file path, so a second
    # path to another lane's file would send both lanes to one upstream with
    # two separate sets of limits.
    for lane, other_file in (("extraction", POOL_FILE), ("recall", RECALL_POOL_FILE), ("embed", EMBED_POOL_FILE)):
        if not other_file:
            continue
        try:
            if os.path.samefile(GENERAL_POOL_FILE, other_file):
                return None, f"GENERAL_POOL_FILE is the {lane} pool file"
        except OSError:
            pass  # a missing file is reported by the load below
    pool, problem = read_pool_file("GENERAL_POOL_FILE", GENERAL_POOL_FILE)
    if pool is None:
        return None, f"file unreadable or not enabled: {problem}"
    targets, refuse_reason = pool_targets(pool, MAX_GENERAL_POOL_INFLIGHT)
    if targets is None:
        return None, refuse_reason
    trained_targets, _ = pool_targets(load_pool(), MAX_POOL_INFLIGHT)
    trained = trained_targets[0]["model"] if trained_targets else None
    if not trained:
        return None, "the trained pool resolves to no model to hold the general pool to"
    # pool_targets leaves every target of a pool on that pool's one model.
    if targets[0]["model"] != trained:
        return None, "general pool does not resolve to the trained pool's model"
    return pool, None


def _host_of(url):
    """Hostname to show in /health; None for anything that is not a usable URL."""
    try:
        return urllib.parse.urlparse(url).hostname if isinstance(url, str) else None
    except ValueError:
        return None


def _clean_base(base):
    """A target's base as it is dialed and counted: no blanks around it and no slash at its end."""
    return base.strip().rstrip("/")


def _base_problem(base):
    """Why no request could be sent to this base, or None. Never quotes the base."""
    if any(ch.isspace() or not ch.isprintable() for ch in base):
        return "a pool target's base must not hold blanks or control characters"
    try:
        url = urllib.parse.urlsplit(base)
        _port = url.port  # raises for a port that is no number or out of range
        named_user = url.username is not None or url.password is not None
    except ValueError:
        return "a pool target's base is not a valid URL"
    if url.scheme not in ("http", "https") or not url.hostname:
        return "a pool target's base must be an http or https URL with a host"
    if named_user:
        return "a pool target's base must not hold a user name or password; use key"
    if "?" in base or "#" in base:
        return "a pool target's base must not have a query or a fragment"
    return None


def _key_problem(key):
    """Why this key could not be sent as a bearer token, or None. Never quotes the key."""
    try:
        key.encode("latin-1")
    except UnicodeEncodeError:
        return "a pool target's key holds characters that an HTTP header cannot carry"
    if "\r" in key or "\n" in key:
        return "a pool target's key must not hold a line break"
    return None


def pool_health_public(pool, pool_file=""):
    """Health snapshot without secrets or full upstream URLs."""
    if not pool:
        return None
    out = {
        "enabled": bool(pool.get("enabled")),
        "base_host": _host_of(pool.get("base")),
        "model": pool.get("model"),
        "has_key": bool(pool.get("key")),
    }
    members = pool.get("targets") or pool.get("members")
    if isinstance(members, list):
        now = time.monotonic()
        out["targets"] = [
            {
                "name": t.get("name"),
                "base_host": _host_of(base),
                "model": t.get("model", pool.get("model")),
                "slots": t.get("slots"),
                "in_flight": _target_in_flight.get((pool_file, _clean_base(base)), 0),
                "down_for_s": round(max(0.0, _target_down_until.get((pool_file, _clean_base(base)), 0.0) - now), 1),
                "has_key": bool(t.get("key") or pool.get("key")),
            }
            for t in members
            if isinstance(t, dict) and isinstance(base := t.get("base") or t.get("url") or "", str)
        ]
    return out


def pool_targets(pool, default_slots):
    """Normalize a pool file into its target list, or a refusal reason.

    Old single-target files {base, model, key, extra} become one target whose
    slot count defaults to the pool's inflight cap. In a multi-target file
    every target must declare the same trained model name (its own `model`
    or the pool's) — a mixed file is refused wholesale, because it would
    send trained-model traffic to a box serving something else.
    """
    if not pool:
        return None, "pool missing or disabled"
    for name in ("max_prompt_tokens", "max_batch_tokens"):
        limit = pool.get(name)
        if limit is not None and not (_is_whole_number(limit) and limit >= 0):
            return None, f"a pool's {name} must be a whole number, 0 or more"
    required = pool.get("model")
    raw = pool.get("targets") or pool.get("members")
    if not raw:
        if not pool.get("base"):
            return None, "pool has no base and no targets"
        raw = [{
            "base": pool["base"], "key": pool.get("key"), "model": required,
            "slots": pool.get("slots"), "extra": pool.get("extra"),
        }]
    if not isinstance(raw, list):
        return None, "a pool's targets or members must be a list"
    targets = []
    seen_bases = set()
    for entry in raw:
        base = (entry.get("base") or entry.get("url")) if isinstance(entry, dict) else None
        if not base:
            return None, "a pool target has no base"
        if not isinstance(base, str):
            return None, "a pool target's base must be a string"
        base = _clean_base(base)
        if problem := _base_problem(base):
            return None, problem
        # Slots and cooldowns are shared by normalized base, not by entry.
        if base in seen_bases:
            return None, "pool targets must have distinct bases"
        seen_bases.add(base)
        model = entry.get("model") or required
        if model is not None and not isinstance(model, str):
            return None, "a pool target's model must be a string"
        slots, weight = entry.get("slots"), entry.get("weight")
        slots = default_slots if slots is None else slots
        weight = 1 if weight is None else weight
        if not (_is_whole_number(slots) and _is_whole_number(weight)):
            return None, "a pool target's slots and weight must be whole numbers"
        slots, weight = int(slots), int(weight)
        if slots < 1:
            return None, "a pool target's slots must be at least 1"
        extra = entry.get("extra") or pool.get("extra") or {}
        if not isinstance(extra, dict):
            return None, "a pool target's extra must be an object"
        key = entry.get("key") or pool.get("key")
        if key is not None and not isinstance(key, str):
            return None, "a pool target's key must be a string"
        # A key read from a file often ends in a line break, which is no part of it.
        key = key.strip() if key else None
        if key and (problem := _key_problem(key)):
            return None, problem
        targets.append({
            "base": base,
            "name": entry.get("name"),
            "key": key,
            "model": model,
            "slots": slots,
            "weight": weight,
            "extra": extra,
        })
    try:
        # The pick among free targets draws a float up to the sum of their weights.
        float(sum(max(1, t["weight"]) for t in targets))
    except OverflowError:
        return None, "the weights of a pool's targets are too large"
    declared = {t["model"] for t in targets if t["model"]}
    if len(declared) > 1:
        return None, "pool targets declare different models; refusing the pool"
    if len(targets) > 1 and not declared:
        return None, "multi-target pools must declare the trained model name"
    for t in targets:
        t["model"] = next(iter(declared), t["model"])
    return targets, None


class _Slots:
    """A target's call slots. The limit can change while calls hold slots.

    A pool file is read again for every request, so an operator can lower
    `slots` on a server that is short of memory without a restart. Calls that
    already hold a slot keep it, and no new call starts above the new limit.
    """

    def __init__(self, limit):
        self.limit = limit
        self.used = 0
        self._changed = threading.Condition()

    def resize(self, limit):
        with self._changed:
            if limit != self.limit:
                self.limit = limit
                self._changed.notify_all()

    def acquire(self, blocking=True):
        with self._changed:
            while self.used >= self.limit:
                if not blocking:
                    return False
                self._changed.wait()
            self.used += 1
            return True

    def release(self):
        with self._changed:
            if self.used < 1:
                raise ValueError("slot released more often than it was taken")
            self.used -= 1
            self._changed.notify()


def _target_semaphore(pool_file, target):
    key = (pool_file, target["base"])
    with _lock:
        slots = _target_semaphores.get(key)
        if slots is None:
            slots = _target_semaphores[key] = _Slots(target["slots"])
        else:
            slots.resize(target["slots"])
        return slots


def cooldown_s(status, retry_after, data):
    """How long to skip a target that just failed.

    A 429 or 503 may say when to come back: Retry-After in seconds, or
    LiteLLM's "Try again in N seconds" in the text. That wait counts, up to
    FAIL_COOLDOWN_S. A 429 without one comes from a server that works but is
    full, so it gets BUSY_WAIT_S. The full FAIL_COOLDOWN_S is as long as a whole
    embed call may take: one 429 used to fail every embedding for that long.
    """
    if status not in (429, 503):
        return FAIL_COOLDOWN_S
    named = (re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*", retry_after or "")
             or re.search(r"try again in (\d+(?:\.\d+)?) ?s(?:ec(?:ond)?s?)?\b",
                          data.decode("utf-8", "replace"), re.IGNORECASE))
    if named:
        wait = max(MIN_BUSY_WAIT_S, float(named[1]))
    else:
        wait = BUSY_WAIT_S if status == 429 else FAIL_COOLDOWN_S
    return min(FAIL_COOLDOWN_S, wait)


def _skip_target(target_key, seconds):
    """Skip a target for a while and return when that ends. The caller holds _lock.

    Calls overlap: a short wait must not end the longer cooldown another call set.
    """
    until = max(_target_down_until.get(target_key, 0.0), time.monotonic() + seconds)
    _target_down_until[target_key] = until
    return until


def _acquire_target(pool_file, targets, downstream, deadline, queue_label, priority=False):
    """First target with a free slot; None once the deadline passes.

    A target inside its failure cooldown is skipped. When every target is
    busy or down the caller waits (cancel-aware) — for a down-only pool it
    wakes no later than the earliest cooldown end. When every target is down
    until the deadline or later, the answer is None at once: waiting cannot
    help, and the caller can use its own fallback now. A priority caller gets
    first claim on the next freed slot: ordinary callers hold back while
    any priority caller is queued, so queued extraction drains ahead of
    summary work.
    """
    if priority:
        with _lock:
            _priority_waiters[pool_file] = _priority_waiters.get(pool_file, 0) + 1
    try:
        while True:
            now = time.monotonic()
            if now >= deadline:
                return None
            with _lock:
                if all(_target_down_until.get((pool_file, t["base"]), 0.0) >= deadline for t in targets):
                    return None
                hold_back = not priority and _priority_waiters.get(pool_file, 0) > 0
                # Available targets tried in weighted-random order (weight: more
                # free capacity on a stronger box pulls proportionally more calls).
                order = [] if hold_back else [t for t in targets
                                              if _target_down_until.get((pool_file, t["base"]), 0.0) <= now]
            ordered = []
            while order:
                total = sum(max(1, t["weight"]) for t in order)
                pick, acc, chosen = random.uniform(0, total), 0.0, order[-1]
                for t in order:
                    acc += max(1, t["weight"])
                    if pick <= acc:
                        chosen = t
                        break
                order.remove(chosen)
                ordered.append(chosen)
            for target in ordered:
                sem = _target_semaphore(pool_file, target)
                if sem.acquire(blocking=False):
                    # Recheck under the lock: the failing request publishes the
                    # cooldown there before releasing its slot, so a target that
                    # went down while we waited is never claimed.
                    with _lock:
                        still_up = _target_down_until.get((pool_file, target["base"]), 0.0) <= time.monotonic()
                    if still_up:
                        return target, sem
                    sem.release()
            if _caller_eof(downstream, CANCEL_POLL):
                raise CallerDisconnected(f"downstream caller disconnected while queued for {queue_label}")
            # Bound the retry wait by the cancel cadence and the earliest wake
            # (cooldown end or deadline); a readable-but-not-EOF caller socket
            # makes the poll return instantly and would otherwise spin the CPU.
            wake = deadline
            with _lock:
                for t in targets:
                    until = _target_down_until.get((pool_file, t["base"]), 0.0)
                    if until > now:
                        wake = min(wake, until)
            time.sleep(min(CANCEL_POLL, max(0.0, wake - now)))
    finally:
        if priority:
            with _lock:
                remaining = _priority_waiters.get(pool_file, 0) - 1
                if remaining > 0:
                    _priority_waiters[pool_file] = remaining
                else:
                    _priority_waiters.pop(pool_file, None)


def load_recall_pool():
    return read_pool_file("RECALL_POOL_FILE", RECALL_POOL_FILE)[0]


def load_embed_pool():
    return read_pool_file("EMBED_POOL_FILE", EMBED_POOL_FILE)[0]


def _is_whole_number(value):
    # JSON has one number type, so 768.0 counts. True is an int in Python, and does not.
    return type(value) is int or (type(value) is float and value.is_integer())


def embed_targets(pool):
    """pool_targets for an embed pool, which also fixes the vector size every answer must have."""
    dims = pool.get("dimensions")
    # Text or a fraction never equals a vector's length: every good answer would
    # look wrong and mark its member down.
    if dims is not None and not (_is_whole_number(dims) and dims >= 0):
        return None, "an embed pool's dimensions must be a whole number"
    return pool_targets(pool, EMBED_MEMBER_SLOTS)


def embed_request_problem(payload):
    """Why no member could answer this request, or None.

    A member whose answer has the wrong shape is marked down. For these requests
    no answer has the right shape, so sending them on would mark down every member.
    """
    inputs = payload.get("input")
    if not isinstance(inputs, (str, list)) or inputs == []:
        return "input must be text or a non-empty list"
    # A list mixing numbers with text could be one input or several, so there is
    # no row count to check an answer against.
    if isinstance(inputs, list) and any(isinstance(item, (int, float)) for item in inputs) \
            and not all(type(item) is int for item in inputs):
        return "a token list must hold whole numbers only"
    if payload.get("encoding_format") not in (None, "float", "base64"):
        return "encoding_format must be float or base64"
    dims = payload.get("dimensions")
    if dims is not None and not (_is_whole_number(dims) and dims >= 0):
        return "dimensions must be a whole number"
    return None


def _input_too_large(status, data):
    """Whether a member refused this input for its length, which says nothing about the member.

    llama.cpp's server answered 500 for that until autumn 2026. Newer builds
    answer 400, which goes back to the caller like any other client error.
    """
    return status == 500 and b"too large to process" in data


def embed_pieces(inputs, max_tokens):
    """The batch cut into consecutive parts of at most max_tokens. A longer input goes alone."""
    pieces, room = [], 0.0
    for item in inputs:
        if isinstance(item, str):
            tokens = len(item) / CHARS_PER_TOKEN
        else:
            tokens = len(item) if isinstance(item, list) else 0
        if not pieces or tokens > room:
            pieces.append([])
            room = max_tokens
        pieces[-1].append(item)
        room -= tokens
    return pieces


def merge_embed_answers(answers):
    """Merge checked batch parts, or return None if their vector widths disagree."""
    parsed = [json.loads(data) for data in answers]
    rows, usage = [], {}
    widths = set()
    for answer in parsed:
        start = len(rows)
        for position, row in enumerate(answer["data"]):
            vector = row["embedding"]
            widths.add(len(base64.b64decode(vector)) // 4 if isinstance(vector, str) else len(vector))
            index = row.get("index")
            rows.append({**row, "index": start + (index if type(index) is int else position)})
        counts = answer.get("usage")
        for name, count in (counts if isinstance(counts, dict) else {}).items():
            if type(count) is int:
                usage[name] = usage.get(name, 0) + count
    if len(widths) != 1:
        return None
    return json.dumps({**parsed[0], "data": rows, "usage": usage}).encode()


def pool_problems():
    """Why each pool cannot serve, or None when it can. Same checks a request runs."""
    problems = {}
    for field, env_name, path, slots in (
        ("pool", "POOL_FILE", POOL_FILE, MAX_POOL_INFLIGHT),
        ("recall_pool", "RECALL_POOL_FILE", RECALL_POOL_FILE, MAX_RECALL_POOL_INFLIGHT),
        ("embed_pool", "EMBED_POOL_FILE", EMBED_POOL_FILE, EMBED_MEMBER_SLOTS),
    ):
        pool, problem = read_pool_file(env_name, path)
        if pool:
            _targets, problem = embed_targets(pool) if field == "embed_pool" else pool_targets(pool, slots)
        problems[field] = problem
    if GENERAL_POOL_FILE:
        # Refused for more than its own file's contents: see load_general_pool.
        problems["general_pool"] = load_general_pool()[1]
    return problems


def warn_unusable_pools():
    """Say at startup which routes will answer 503, instead of on the first failed call."""
    routes = {
        "pool": "chat completions",
        "recall_pool": "recall-marked chat completions",
        "general_pool": "chat completions outside the extraction and recall lanes",
        "embed_pool": "POST /v1/embeddings",
    }
    for field, problem in pool_problems().items():
        if problem:
            print(f"remnic-llm-proxy: {routes[field]} will answer 503: {problem}", file=sys.stderr, flush=True)


def _decode_vector(text):
    """Numbers in a base64 embedding (little-endian float32), or None when it is not one."""
    try:
        raw = base64.b64decode(text, validate=True)
        return list(struct.unpack(f"<{len(raw) // 4}f", raw))
    except (ValueError, struct.error):
        return None


def _embed_rows_ok(data, expected_dims, expected_count, allow_base64=False):
    """True only for a well-formed embedding batch: an object with a `data`
    list of exactly one vector per input, each matching the expected dims.
    A vector may be base64 text only when the caller asked for that."""
    try:
        parsed = json.loads(data)
    except (ValueError, TypeError):
        return False
    if not isinstance(parsed, dict):
        return False
    rows = parsed.get("data")
    if not isinstance(rows, list) or len(rows) != expected_count:
        return False
    for row in rows:
        vector = row.get("embedding") if isinstance(row, dict) else None
        if allow_base64 and isinstance(vector, str):
            vector = _decode_vector(vector)
        if not isinstance(vector, list):
            return False
        if expected_dims and len(vector) != expected_dims:
            return False
        try:
            components_ok = all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
                for v in vector
            )
        except OverflowError:
            # An oversized JSON int overflows the int->float conversion.
            components_ok = False
        if not components_ok:
            return False
    return True


def prompt_tokens(payload):
    """Estimated prompt size, on the high side (CHARS_PER_TOKEN)."""
    return sum(len(str(m.get("content", ""))) for m in payload.get("messages", [])) / CHARS_PER_TOKEN


def request_timeout_s(payload):
    """Upstream time budget: prompt tokens / prefill rate + max_tokens / decode rate, plus margin."""
    max_tokens = payload.get("max_tokens") or payload.get("max_completion_tokens") or DEFAULT_MAX_TOKENS
    raw = prompt_tokens(payload) / PREFILL_TOK_S + max_tokens / DECODE_TOK_S
    return min(CHAT_TIMEOUT_S, QUEUE_BUDGET_S + raw * TIMEOUT_MARGIN + TIMEOUT_FLOOR_S)


def _timed_out(err):
    return isinstance(err, TimeoutError) or isinstance(getattr(err, "reason", None), TimeoutError)


def post(base, path, payload, auth, downstream, timeout=CHAT_TIMEOUT_S):
    """One upstream call: (status, body, the Retry-After header of a refusal or None)."""
    headers = {"Content-Type": "application/json"}
    if auth:
        headers["Authorization"] = auth
    req = urllib.request.Request(base + path, data=json.dumps(payload).encode(), headers=headers, method="POST")
    try:
        with _cancellable_open(req, timeout, downstream) as resp:
            return resp.status, resp.read(), None
    except urllib.error.HTTPError as err:
        return err.code, getattr(err, "drained_body", b""), err.headers.get("Retry-After")
    except CallerDisconnected:
        raise
    except (OSError, http.client.HTTPException) as err:
        status = TIMEOUT_STATUS if _timed_out(err) else 502
        return status, json.dumps({"error": str(err)}).encode(), None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, status, data):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _chat_via_pool(
        self,
        payload,
        pool,
        *,
        pool_file,
        default_slots,
        in_flight_field,
        active_field,
        busy_waits_field,
        last_busy_field,
        last_503_field,
        queue_label,
        missing_error,
        busy_error,
        disconnect_label,
        priority=False,
        pool_problem=None,
    ):
        targets, refuse_reason = pool_targets(pool, default_slots)
        if targets is None:
            with _lock:
                _health[last_503_field] = time.time()
            # `pool_problem` is why the file gave no pool; without it the file loaded and its targets were refused.
            return 503, json.dumps({"error": f"{missing_error} ({pool_problem or refuse_reason})"}).encode()
        limit = pool.get("max_prompt_tokens")
        # Not for extraction: Remnic sizes those prompts itself, and it drops
        # a chunk whose prompt keeps getting a 413.
        if limit and not priority and (tokens := prompt_tokens(payload)) > limit:
            with _lock:
                _health["prompt_too_large_total"] += 1
            return 413, json.dumps({
                "error": f"the prompt is too large for this pool: about {tokens:.0f} tokens, limit {limit:.0f}",
            }).encode()
        deadline = time.monotonic() + CHAT_TIMEOUT_S
        with _lock:
            _health[in_flight_field] += 1
        try:
            while True:
                picked = _acquire_target(pool_file, targets, self.connection, deadline, queue_label, priority=priority)
                if picked is None:
                    with _lock:
                        _health[last_503_field] = time.time()
                    return 503, json.dumps({"error": busy_error}).encode()
                target, sem = picked
                target_key = (pool_file, target["base"])
                mark_down = False
                try:
                    auth = "Bearer " + target["key"] if target.get("key") else None
                    body = {**payload,
                            **target["extra"],
                            "model": target["model"] or payload.get("model")}
                    with _lock:
                        _target_in_flight[target_key] = _target_in_flight.get(target_key, 0) + 1
                        _health[active_field] += 1
                    try:
                        # Cap the attempt by the pool deadline so a late attempt
                        # cannot hold the slot past the aggregate budget.
                        status, data, retry_after = post(
                            target["base"], self.path, body, auth, self.connection,
                            min(request_timeout_s(payload), max(0.0, deadline - time.monotonic())))
                        mark_down = status in BUSY_STATUSES
                    finally:
                        with _lock:
                            _target_in_flight[target_key] -= 1
                            _health[active_field] -= 1
                            # Publish the cooldown before the slot is released
                            # so a queued waiter cannot claim a known-bad target.
                            if mark_down:
                                _skip_target(target_key, cooldown_s(status, retry_after, data))
                finally:
                    sem.release()
                if not mark_down:
                    return status, data
                # Failing target: skipped for the cooldown, try the next one.
                if time.monotonic() >= deadline:
                    with _lock:
                        _health[last_503_field] = time.time()
                    return 503, json.dumps({"error": busy_error}).encode()
                with _lock:
                    _health[busy_waits_field] += 1
                    _health[last_busy_field] = time.time()
                if _caller_eof(self.connection, CANCEL_POLL):
                    raise CallerDisconnected(disconnect_label)
        finally:
            with _lock:
                _health[in_flight_field] -= 1

    def _embed_via_pool(self, payload):
        """POST /v1/embeddings: check the request, then send it to the pool.

        The whole input batch goes to one member (qmd batches both legs in one
        call), unless it is over the pool's max_batch_tokens: then each part
        goes to one member, in order, inside the same EMBED_DEADLINE_S.
        """
        pool, refuse_reason = read_pool_file("EMBED_POOL_FILE", EMBED_POOL_FILE)
        targets = None
        if pool:
            targets, refuse_reason = embed_targets(pool)
        if targets is None:
            with _lock:
                _health["embed_last_503_unix"] = time.time()
            return 503, json.dumps({"error": f"embed pool missing or disabled ({refuse_reason})"}).encode()
        problem = embed_request_problem(payload)
        if problem:
            return 400, json.dumps({"error": problem}).encode()
        pool_dims = pool.get("dimensions")
        req_dims = payload.get("dimensions")
        if pool_dims and req_dims and req_dims != pool_dims:
            return 400, json.dumps({"error": "requested dimensions conflict with the pool's fixed dimensions"}).encode()
        expected_dims = req_dims or pool_dims
        inputs = payload.get("input")
        # A flat list of ints is one token-array input, not a batch.
        is_batch = (isinstance(inputs, list) and bool(inputs)
                    and not all(isinstance(item, int) for item in inputs))
        deadline = time.monotonic() + EMBED_DEADLINE_S
        limit = pool.get("max_batch_tokens")
        pieces = embed_pieces(inputs, limit) if is_batch and limit else [inputs]
        answers = []
        for piece in pieces:
            status, data = self._embed_piece(
                {**payload, "input": piece}, targets, expected_dims, len(piece) if is_batch else 1, deadline)
            if status != 200:
                return status, data
            answers.append(data)
        merged = answers[0] if len(answers) == 1 else merge_embed_answers(answers)
        if merged is None:
            return 502, json.dumps({"error": "embed batch parts returned inconsistent dimensions"}).encode()
        return 200, merged

    def _embed_piece(self, payload, targets, expected_dims, expected_count, deadline):
        """One embeddings call to one member, with short-timeout failover.

        A member that errors, times out (EMBED_TIMEOUT_S), or returns vectors
        with the wrong dimension count is cooled down and the call moves to
        the next member — a wrong-dims answer would corrupt the index.

        When the same input runs out of time on every member, the input is too
        slow, not the members. They go back into rotation and the call ends
        with a 504, so one large input cannot stop everyone's embeddings.

        A member that says the input is too large for it stays in rotation. The
        call moves on to members that have not said so, since their limits can
        differ, and ends with a 413 when all of them have.
        """
        ran_out = {}  # member -> the cooldown this call set when it ran out of time there
        refused = set()  # members this input is too large for
        with _lock:
            _health["embed_in_flight"] += 1
        try:
            while True:
                left_to_try = [t for t in targets if (EMBED_POOL_FILE, t["base"]) not in refused]
                if not left_to_try:
                    return 413, json.dumps({"error": "the input is too large for every embed member"}).encode()
                picked = _acquire_target(EMBED_POOL_FILE, left_to_try, self.connection, deadline, "embed pool")
                if picked is None:
                    with _lock:
                        _health["embed_last_503_unix"] = time.time()
                    return 503, json.dumps({"error": "embed pool members unavailable; no fallback"}).encode()
                target, sem = picked
                target_key = (EMBED_POOL_FILE, target["base"])
                mark_down = too_large = False
                try:
                    auth = "Bearer " + target["key"] if target.get("key") else None
                    body = {**payload,
                            **target["extra"],
                            "input": payload["input"],
                            "model": target["model"] or payload.get("model")}
                    with _lock:
                        _target_in_flight[target_key] = _target_in_flight.get(target_key, 0) + 1
                    try:
                        # Per-attempt timeout is capped by the pool deadline so
                        # a late attempt cannot hold the slot past the budget.
                        left = max(0.0, deadline - time.monotonic())
                        status, data, retry_after = post(
                            target["base"], self.path, body, auth, self.connection, min(EMBED_TIMEOUT_S, left))
                        ok200 = status == 200 and _embed_rows_ok(
                            data, expected_dims, expected_count, payload.get("encoding_format") == "base64")
                        too_large = _input_too_large(status, data)
                        # A timeout the call's own deadline cut short says nothing about the member.
                        mark_down = not too_large and (
                            status in BUSY_STATUSES
                            or (status == TIMEOUT_STATUS and left >= EMBED_TIMEOUT_S)
                            or (status == 200 and not ok200))
                    finally:
                        with _lock:
                            _target_in_flight[target_key] -= 1
                            # Publish cooldown before the slot is released so a
                            # queued waiter cannot claim a known-bad target.
                            if mark_down:
                                until = _skip_target(target_key, cooldown_s(status, retry_after, data))
                                if status == TIMEOUT_STATUS:
                                    ran_out[target_key] = until
                            if too_large:
                                refused.add(target_key)
                            # Members that refused the input for its size cannot speak for its speed.
                            could_answer = {(EMBED_POOL_FILE, t["base"]) for t in targets} - refused
                            too_slow = bool(ran_out) and ran_out.keys() == could_answer
                            if too_slow:
                                for key, until in ran_out.items():
                                    if _target_down_until.get(key) == until:
                                        del _target_down_until[key]
                finally:
                    sem.release()
                if ok200:
                    return status, data
                if too_slow or (status == TIMEOUT_STATUS and not mark_down):
                    return TIMEOUT_STATUS, json.dumps({"error": "no embed member finished this input in time"}).encode()
                if not mark_down and not too_large:
                    return status, data  # client errors (4xx) pass through unretried
                if time.monotonic() >= deadline:
                    with _lock:
                        _health["embed_last_503_unix"] = time.time()
                    return 503, json.dumps({"error": "embed pool members unavailable; no fallback"}).encode()
                if _caller_eof(self.connection, CANCEL_POLL):
                    raise CallerDisconnected("downstream caller disconnected while waiting for embed pool")
        finally:
            with _lock:
                _health["embed_in_flight"] -= 1

    def _route_chat(self, payload):
        lane = chat_lane(self.headers)
        if lane == "general":
            return self._chat_via_general_pool(payload)
        recall_op = lane == "recall"
        recall_pool, recall_problem = (
            read_pool_file("RECALL_POOL_FILE", RECALL_POOL_FILE) if recall_op else (None, None)
        )
        if recall_op and not recall_pool:
            # Fail fast: a recall op on the shared extraction pool re-creates the
            # Spark queue stall this split removes (30–70 s recall waits measured).
            with _lock:
                _health["recall_last_503_unix"] = time.time()
            return 503, json.dumps({
                "error": (
                    "recall pool missing or disabled; recall ops must not use "
                    f"the trained extraction pool (no fallback): {recall_problem}"
                ),
            }).encode()
        if recall_pool:
            return self._chat_via_pool(
                payload,
                recall_pool,
                pool_file=RECALL_POOL_FILE,
                default_slots=MAX_RECALL_POOL_INFLIGHT,
                in_flight_field="recall_in_flight",
                active_field="recall_pool_active",
                busy_waits_field="recall_busy_waits_total",
                last_busy_field="recall_last_busy_unix",
                last_503_field="recall_last_503_unix",
                queue_label="recall pool",
                missing_error="recall pool missing or disabled",
                busy_error="recall pool busy beyond deadline; no fallback",
                disconnect_label="downstream caller disconnected while waiting for recall pool",
            )
        pool, pool_problem = read_pool_file("POOL_FILE", POOL_FILE)
        return self._chat_via_pool(
            payload,
            pool,
            pool_problem=pool_problem,
            pool_file=POOL_FILE,
            default_slots=MAX_POOL_INFLIGHT,
            in_flight_field="extraction_in_flight",
            active_field="pool_active",
            busy_waits_field="extraction_busy_waits_total",
            last_busy_field="extraction_last_busy_unix",
            last_503_field="extraction_last_503_unix",
            queue_label="trained model",
            missing_error="trained pool missing or disabled; trained-model-only policy forbids fallback",
            busy_error="trained model busy beyond deadline; no fallback",
            disconnect_label="downstream caller disconnected while waiting for trained model",
            priority=is_priority_operation(self.headers),
        )

    def _chat_via_general_pool(self, payload):
        """Non-extraction, non-recall chat on its own pool; never the extraction lane."""
        pool, refuse_reason = load_general_pool()
        if pool is None:
            # Fail fast: spilling onto the extraction pool is the contention
            # this lane split removes.
            with _lock:
                _health["general_last_503_unix"] = time.time()
            return 503, json.dumps({
                "error": (
                    f"general pool missing or disabled ({refuse_reason}); general ops "
                    "must not use the dedicated extraction pool (no fallback)"
                ),
            }).encode()
        return self._chat_via_pool(
            payload,
            pool,
            pool_file=GENERAL_POOL_FILE,
            default_slots=MAX_GENERAL_POOL_INFLIGHT,
            in_flight_field="general_in_flight",
            active_field="general_pool_active",
            busy_waits_field="general_busy_waits_total",
            last_busy_field="general_last_busy_unix",
            last_503_field="general_last_503_unix",
            queue_label="general pool",
            missing_error="general pool missing or disabled",
            busy_error="general pool busy beyond deadline; no fallback",
            disconnect_label="downstream caller disconnected while waiting for general pool",
        )

    def _forward(self, method):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        route_path = "?"
        try:
            # Match pool endpoints on the parsed path: a query string or an
            # empty/invalid body must not fall through to the MiniMax
            # passthrough, which would forward the caller's Authorization.
            # The same goes for a trailing slash, which is dropped here.
            url = urllib.parse.urlparse(self.path)
            route_path = url.path.rstrip("/")
            chat_op = method == "POST" and route_path.endswith("/chat/completions")
            embed_op = method == "POST" and route_path.endswith("/embeddings")
            if chat_op or embed_op:
                self.path = url._replace(path=route_path).geturl()
                try:
                    payload = json.loads(body) if body else None
                except ValueError:
                    payload = None
                if not isinstance(payload, dict):
                    status, data = 400, json.dumps({"error": "pool endpoint requires a JSON object body"}).encode()
                elif chat_op:
                    status, data = self._route_chat(payload)
                else:
                    status, data = self._embed_via_pool(payload)
            elif method == "POST":
                # Only GETs may leave: a pool path spelled another way (/v1/Embeddings,
                # an encoded slash) would send the caller's text and key to the cloud.
                status, data = 404, json.dumps({"error": "unknown route; POST is served for pool endpoints only"}).encode()
            else:
                status, data = self._passthrough(method, body)
        except CallerDisconnected:
            self.close_connection = True
            return
        except Exception as err:  # noqa: BLE001
            # The caller gets an answer whatever went wrong here: a connection
            # closed without one reads as a network fault. The exception's text
            # stays out of the answer and the log, since it can quote a key.
            print(f"remnic-llm-proxy: {method} {route_path} failed: {type(err).__name__}", file=sys.stderr)
            traceback.print_tb(err.__traceback__, file=sys.stderr)
            sys.stderr.flush()
            status, data = 500, json.dumps({"error": f"the proxy failed on this request ({type(err).__name__})"}).encode()
        self._send(status, data)

    def _passthrough(self, method, body):
        req = urllib.request.Request(MINIMAX + self.path, data=body, method=method,
                                     headers={"Authorization": self.headers.get("Authorization") or ""})
        try:
            with _cancellable_open(req, 60, self.connection) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            return err.code, getattr(err, "drained_body", b"")
        except (OSError, http.client.HTTPException) as err:
            return 502, json.dumps({"error": str(err)}).encode()

    def do_GET(self):
        if self.path == "/health":
            with _lock:
                snapshot = {
                    **_health,
                    "priority_queued": _priority_waiters.get(POOL_FILE, 0),
                    "pool": pool_health_public(load_pool(), POOL_FILE),
                    "recall_pool": pool_health_public(load_recall_pool(), RECALL_POOL_FILE),
                    "extraction_lane_dedicated": bool(GENERAL_POOL_FILE),
                    "general_pool": pool_health_public(
                        load_general_pool()[0] if GENERAL_POOL_FILE else None, GENERAL_POOL_FILE),
                    "embed_pool": pool_health_public(load_embed_pool(), EMBED_POOL_FILE),
                    "pool_problems": pool_problems(),
                }
            return self._send(200, json.dumps(snapshot).encode())
        self._forward("GET")

    def do_POST(self):
        self._forward("POST")

    def log_message(self, _format, *_args):
        pass


if __name__ == "__main__":
    warn_unusable_pools()
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 4399), Handler).serve_forever()
