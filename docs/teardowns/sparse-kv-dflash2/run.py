#!/usr/bin/env python3
"""Replay the receipts offline, or build NeuralSplice and measure a new ABBA."""

import argparse
import hashlib
import json
import math
import os
import platform
import random
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import ExitStack, contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
NEURALSPLICE = "8f185a9407fb853336de9bfe979d9f3a5703e1d8"
LLAMA = "fb8774a79f7138415cb6d48d5fc85c632bfcdc0f"
PATCHED_TREE = "6761122eb2d1fcc4d0cf66e8ec96894c0df6d764"  # LLAMA + llama-ls-partial.patch
TARGET = "gemma-4-E2B-it-Q4_0.gguf"
DRAFT = "gemma-4-e2b-it-dflash2-Q8_0.gguf"
MODELS = {
    TARGET: ("ggml-org/gemma-4-E2B-it-GGUF/resolve/2a8538c2e2d4687953a86c422c7c623cfd022880",
             "8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52"),
    DRAFT: ("oneiron-dev/gemma-4-E2B-it-DFlash2-GGUF/resolve/bf9c6de06dbcd74ccfbf2addc9de4aeac24b90d9",
            "6fee6aed5c650ee17289e63c30c79cdad8e7ac013eff64a5076d3f5110fd6e6b"),
}
STOCK = "http://127.0.0.1:8080"
DOOR = "http://127.0.0.1:18092"


def check(condition, message):
    if not condition:
        raise ValueError(message)


def verify(path, digest):
    with path.open("rb") as f:
        actual = hashlib.file_digest(f, "sha256").hexdigest()
    check(actual == digest, f"{path.name}: expected SHA-256 {digest}, got {actual}")


def verify_receipts():
    """Check every raw receipt against SHA256SUMS. CI checks receipts.log, which is this script's own output."""
    for line in (HERE / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split("  ", 1)
        if name != "receipts.log":
            verify(HERE / name, digest)


def prepare(work):
    """Build the unmodified stock server and a separate, patched worker."""
    def run(*cmd, cwd=work):
        subprocess.run(cmd, cwd=cwd, check=True, stdout=sys.stderr)

    def checkout(name, repo, rev):
        folder = work / name
        if not folder.exists():
            run("git", "init", "-q", name)
            run("git", "fetch", "--depth=1", f"https://github.com/{repo}.git", rev, cwd=folder)
            run("git", "checkout", "--detach", rev, cwd=folder)
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=folder, text=True).strip()
        check(head == rev, f"wrong revision in {name}")
        run("git", "diff", "--quiet", "HEAD", cwd=folder)
        return folder

    check(subprocess.check_output(["zig", "version"], text=True).strip() == "0.17.1", "need Zig 0.17.1")
    ns = checkout("ns", "joshuaswarren/neuralsplice", NEURALSPLICE)
    stock = checkout("llama-stock", "ggml-org/llama.cpp", LLAMA)
    native = ns / "layer-splice/native"
    patched = work / "llama-src"
    patch = native / "llama-ls-partial.patch"
    if not patched.exists():
        run("git", "worktree", "add", "--detach", patched, LLAMA, cwd=stock)
        run("git", "apply", "--index", patch, cwd=patched)
    tree = subprocess.check_output(["git", "write-tree"], cwd=patched, text=True).strip()
    check(tree == PATCHED_TREE, "patched llama.cpp tree differs from pin")
    run("git", "diff", "--quiet", cwd=patched)
    run("make", cwd=native)
    run("zig", "build", "-Doptimize=ReleaseFast", cwd=native / "splice-core")
    for folder, target in [(stock, "llama-server"), (patched, "llama-common")]:
        run("cmake", "-S", ".", "-B", "build-ls", "-DCMAKE_BUILD_TYPE=Release",
            "-DGGML_NATIVE=ON", "-DLLAMA_USE_PREBUILT_UI=OFF", cwd=folder)
        run("cmake", "--build", "build-ls", "--target", target, "-j4", cwd=folder)
    run("make", f"LLAMA_SRC={patched}", f"LLAMA_BUILD={patched}/build-ls", "ls-worker-llamacpp", cwd=native)
    for name, (source, digest) in MODELS.items():
        if not (work / name).exists():
            run("curl", "-fsSL", "--retry", "3", "-o", name, f"https://huggingface.co/{source}/{name}")
        verify(work / name, digest)
    return native


@contextmanager
def server(work, name, args, *, ready, shm=None):
    # Keep the stock process on its own unpatched libllama.
    lib = "llama-src" if shm else "llama-stock"
    env = dict(os.environ, LD_LIBRARY_PATH=str(work / lib / "build-ls/bin"))
    if shm:
        env["LSP1_SHM_DIR"] = shm
    log = work / f"{name}.log"
    with log.open("wb") as out:
        proc = subprocess.Popen(args, cwd=work, env=env, stdout=out, stderr=out)
        try:
            deadline = time.monotonic() + (900 if isinstance(ready, Path) else 180)
            while True:
                check(proc.poll() is None and time.monotonic() < deadline, f"startup failed: see {log}")
                if isinstance(ready, Path):
                    if ready.is_file():
                        break
                else:
                    try:
                        with urllib.request.urlopen(ready, timeout=2):
                            break
                    except OSError:
                        pass
                time.sleep(0.5)
            yield
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


@contextmanager
def splice(work, native, *, draft):
    mode = "dflash2" if draft else "lease"
    with tempfile.TemporaryDirectory(dir="/dev/shm") as shm, ExitStack() as stack:
        ready = Path(shm) / "worker.ready"
        door = [native / "splice-core/zig-out/bin/splice-core", "serve", "--session", mode,
                "--listen", "127.0.0.1:18092", "--in", "drv2a", "--out", "b2drv", "--timeout", "1800",
                "--detokenize-url", STOCK + "/detokenize", "--chans", "drv2a:u32:1x8192;b2drv:u32:1x1048576"]
        worker = [native / "ls-worker-llamacpp", "--model", TARGET, "--layers", "0:-1", "--first", "--last",
                  "--session", mode, "--chan-in", "drv2a", "--chan-out", "b2drv", "--n-ctx", "8192",
                  "--n-gpu-layers", "0", "--threads", "4", "--ready-file", ready]
        if draft:
            door += ["--managed-decode", "--spec-k", "2"]
            worker += ["--draft-spec", "draft-dflash2", "--draft-model", DRAFT]
        stack.enter_context(server(work, mode + "-door", door, ready=DOOR + "/v1/splice/stats", shm=shm))
        stack.enter_context(server(work, mode + "-worker", worker, ready=ready, shm=shm))
        yield


def proc_field(path, name):
    for line in Path(path).read_text().splitlines():
        key, _, value = line.partition(":")
        if key.strip() == name and value.strip():
            return value.strip()
    raise ValueError(f"missing {name} in {path}")


def measure(work, original, variant, expected_prompts):
    work.mkdir(parents=True, exist_ok=True)
    name = "original" if original else "sparse" if variant == "both" else f"sparse-{variant}"
    output = work / f"{name}.json"
    check(not output.exists(), f"will not overwrite {output}")
    # Refuse an incomplete hardware receipt before downloading weights or timing requests.
    hardware = {
        "cpu": proc_field("/proc/cpuinfo", "model name"),
        "arch": platform.machine(),
        "online_cpus": os.cpu_count(),
        "mem_total_kib": int(proc_field("/proc/meminfo", "MemTotal").removesuffix(" kB")),
        "os": platform.freedesktop_os_release()["PRETTY_NAME"],
        "threads": 4,
        "gpu_layers": 0,
    }
    for port in (8080, 18092):
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind(("127.0.0.1", port))
    native = prepare(work)
    sys.path.insert(0, str(work / "ns"))
    from benchmarks import aba_sparse_spec as bench

    prefix, root, requests, gen, blocks = (4096, 4096, 4, 128, 2) if original else (512, 256, 2, 32, 1)
    stock = [work / "llama-stock/build-ls/bin/llama-server", "--model", TARGET, "--alias", TARGET,
             "--host", "127.0.0.1", "--port", "8080", "--ctx-size", "8192", "--parallel", "1", "--threads", "4"]
    with server(work, "stock", stock, ready=STOCK + "/health"):
        prompts = bench.kv.workload(prefix, requests, 0, STOCK)
        prompt_hash = hashlib.sha256(json.dumps(prompts).encode()).hexdigest()
        check(prompt_hash == expected_prompts, "tokenizer did not reproduce the pinned input IDs")
        arms = {
            "A": lambda p: bench.abba.run_llama(STOCK, p, gen, cache_prompt=False),
            "B": lambda p: bench.run_door(DOOR, p, gen, session=bench.SESSION, root_prefix=root),
        }
        with splice(work, native, draft=variant != "lease"):
            rows = bench.kv.measure(prompts, arms, superblocks=blocks)
        if variant == "lease":
            summary = bench.kv.summarize(rows, root_prefix=root)
            for row in rows:
                row["arm"] = {"A": "A", "B": "C"}[row["arm"]]
        else:
            summary = bench.summarize(rows, root_prefix=root, draft=bench.drafter_identity(work / DRAFT))
        if variant == "both":
            # An unpaired lease-only control: same warm-up, prompts and budget as B.
            with splice(work, native, draft=False):
                arms["B"](prompts[-1])
                for b in [r for r in rows if r["arm"] == "B"]:
                    i = b["request"]
                    rows.append({"arm": "C", "request": i, "input_n": len(prompts[i]), **arms["B"](prompts[i])})
    for row in rows:
        row.pop("text", None)  # compare raw output IDs, not decoded text
    result = {
        "neuralsplice": NEURALSPLICE, "llama_cpp": LLAMA,
        "model_sha256": {name: digest for name, (_, digest) in MODELS.items()},
        "hardware": hardware, "variant": variant,
        "workload": {"prefix_len": prefix, "root_prefix": root, "suffix_len": bench.kv.SUFFIX_LEN,
                     "gen": gen, "requests": requests, "superblocks": blocks, "seed": 0,
                     "sparsity": 1 - root / prefix, "prompt_ids_sha256": prompt_hash},
        "input_tokens": prompts, "rows": rows, "summary": summary,
    }
    with output.open("x") as f:
        # One line per prompt/observation keeps the raw arrays together.
        fields = []
        for key, value in result.items():
            if key in ("input_tokens", "rows"):
                text = "[\n  " + ",\n  ".join(map(json.dumps, value)) + "\n]"
            else:
                text = json.dumps(value, indent=2)
            fields.append(f'{json.dumps(key)}: {text}')
        f.write("{\n  " + ",\n".join(fields).replace("\n", "\n  ") + "\n}\n")
    print(f"[receipt] fresh measurement: {output}", file=sys.stderr)
    return result


def interval(log_ratios):
    """NeuralSplice's seeded percentile bootstrap over paired requests."""
    rng = random.Random(0)
    n = len(log_ratios)
    means = sorted(statistics.fmean(log_ratios[rng.randrange(n)] for _ in range(n)) for _ in range(2000))
    return math.exp(means[50]), math.exp(means[1949])


def reproduce(data, variant):
    w, rows, report = data["workload"], data["rows"], data["summary"]
    prompts = data["input_tokens"]
    check(hashlib.sha256(json.dumps(prompts).encode()).hexdigest() == w["prompt_ids_sha256"], "prompt IDs")
    check(data["neuralsplice"] == NEURALSPLICE and data["llama_cpp"] == LLAMA, "source revisions")
    check(data["model_sha256"] == {name: digest for name, (_, digest) in MODELS.items()}, "GGUF hashes")
    length = w["prefix_len"] + w["suffix_len"]
    count = w["requests"] * w["superblocks"] * 2
    check(len(prompts) == w["requests"] and all(len(p) == length for p in prompts), "input tokens")
    check(all(r["input_n"] == length and len(r["tokens"]) == r["n_gen_actual"] for r in rows), "token counts")
    a, b, c = ([r for r in rows if r["arm"] == arm] for arm in "ABC")
    # The pinned receipt holds every arm; a live run holds only the arms it measured.
    measured = data.get("variant", "both")
    check((len(a), len(b), len(c)) == (count, count * (measured != "lease"), count * (measured != "dflash2")),
          "arm counts")
    check(all(r["prompt_n"] == length for r in a), "baseline reused KV")
    check(all(r["server_timings"]["restored"] and r["server_timings"]["root_n"] == w["root_prefix"]
              and r["prompt_n"] == length - w["root_prefix"] for r in b + c), "missing root restore")
    check(all(r["spec_decode_active"] for r in b) and not any(r["spec_decode_active"] for r in c),
          "unexpected speculation mode")
    print(f"[receipt] input={length} root={w['root_prefix']} seed={w['seed']} prompts={w['prompt_ids_sha256']}")

    def rate(row):
        return (length + len(row["tokens"])) / row["wall_s"]

    shown = [("stock", a)]
    if variant != "lease":
        shown.append(("DFlash2", b))
    if variant != "dflash2":
        shown.append(("lease-only", c))
    for name, arm in shown:
        check([r["request"] for r in arm] == list(range(w["requests"])) * (2 * w["superblocks"]), "request order")
        identical = sum(x["tokens"] == y["tokens"] for x, y in zip(a, arm))
        evaluated = sum(r["prompt_n"] for r in arm)
        generated = sum(len(r["tokens"]) for r in arm)
        print(f"[receipt] {name} evaluated={evaluated} generated={generated} identical={identical}/{count} "
              f"effective={statistics.fmean(map(rate, arm)):.3f} tok/s")

    if variant == "lease" and measured == "both":
        # C ran after the ABBA, so its rows have no pairs and support no interval.
        ratio = statistics.fmean(map(rate, c)) / statistics.fmean(map(rate, a))
        print(f"[receipt] lease-only/stock unpaired={ratio:.3f}x (separate control, no interval or verdict)")
        return
    arm = c if variant == "lease" else b
    check(all((x["block"], x["half"]) == (y["block"], y["half"]) for x, y in zip(a, arm)), "unpaired rows")
    logs = [math.log(rate(y) / rate(x)) for x, y in zip(a, arm)]
    speed = math.exp(statistics.fmean(logs))
    low, high = interval(logs)
    if variant == "lease":
        check(sum(x["tokens"] == y["tokens"] for x, y in zip(a, c)) == report["parity"]["identical"],
              "parity mismatch")
        for actual, expected in zip((speed, low, high), (report["speedup"], *report["ci95"])):
            check(math.isclose(actual, expected, rel_tol=1e-10), "timing mismatch against upstream summary")
        print(f"[receipt] lease-only/stock paired={speed:.3f}x ci95=[{low:.3f},{high:.3f}] "
              f"verdict={report['verdict']}")
        for reason in report["reasons"]:
            print(f"[receipt] {reason}")
        return
    decode_a = sum(len(r["tokens"]) for r in a) / sum(r["server_timings"]["predicted_ms"] / 1000 for r in a)
    decode_b = sum(len(r["tokens"]) for r in b) / sum(r["decode_us"] / 1e6 for r in b)
    accepted = sum(r["accepted"] for r in b)
    offered = sum(r["offered"] for r in b)
    matches = sum(x["tokens"] == y["tokens"] for x, y in zip(a, b))
    check((matches, accepted, offered) == (report["parity"]["identical"], report["spec"]["accepted"],
                                           report["spec"]["offered"]), "parity or draft count mismatch")
    for actual, expected in zip((speed, low, high, decode_a, decode_b),
                                (report["speedup"], *report["ci95"], report["decode"]["baseline"]["tok_s"],
                                 report["decode"]["splice"]["tok_s"])):
        check(math.isclose(actual, expected, rel_tol=1e-10), "timing mismatch against upstream summary")
    print(f"[receipt] paired={speed:.3f}x ci95=[{low:.3f},{high:.3f}] decode={decode_a:.3f}->{decode_b:.3f} "
          f"ratio={decode_b/decode_a:.3f}x accepted={accepted}/{offered} verdict={report['verdict']}")
    for reason in report["reasons"]:
        print(f"[receipt] {reason}")


def upstream(mode):
    """Print each Gemma report from NeuralSplice CI after re-deriving its verdict from its recorded totals."""
    widths = {}
    for line in (HERE / "upstream/worker-lines.log").read_text().splitlines():
        if "verify_limit=" in line:
            widths[line.split()[0]] = line.rpartition("=")[2]
    for path in sorted((HERE / "upstream").glob(f"*-{mode}.json")):
        run = path.name.split("-")[0]
        report = json.loads(path.read_bytes())
        w, parity, (low, high) = report["workload"], report["parity"], report["ci95"]
        passed = parity["identical"] == parity["total"] and report["speedup"] >= 2 and low > 1.8
        extra = ""
        if mode == "combined":
            spec, dec = report["spec"], report["decode"]
            a, b = (dec[arm]["tokens"] / dec[arm]["seconds"] for arm in ("baseline", "splice"))
            check(math.isclose(b / a, dec["ratio"], rel_tol=1e-10), f"{path.name}: decode ratio")
            passed = passed and spec["accepted"] > 0
            extra = f"verify_width={widths[run]} accepted={spec['accepted']}/{spec['offered']} decode={b/a:.3f}x "
        check(report["verdict"] == ("PASS" if passed else "FAIL"), f"{path.name}: verdict")
        print(f"[receipt] upstream {mode} run={run} root={w['root_prefix']}/{w['prefix_len']} gen={w['gen']} "
              f"prompts={w['prompt_ids_sha256'][:8]} paired={report['speedup']:.3f}x ci95=[{low:.3f},{high:.3f}] "
              f"identical={parity['identical']}/{parity['total']} {extra}verdict={report['verdict']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", type=Path, metavar="DIR", help="build and run in a dedicated Linux work directory")
    parser.add_argument("--original", action="store_true", help="with --live, use the larger zero-eviction PR workload")
    parser.add_argument("--variant", choices=("both", "dflash2", "lease"), default="both",
                        help="fixed-budget ablation: compare stock with one lease arm alone, or with both (default)")
    args = parser.parse_args()
    if args.original and not args.live:
        parser.error("--original requires --live DIR")
    if args.original and args.variant == "lease":
        parser.error("--original has no lease-only arm")
    if args.original:
        args.variant = "dflash2"
    verify_receipts()
    sparse = json.loads((HERE / "receipt.json").read_bytes())
    if args.live:
        pr = json.loads((HERE / "upstream/52656198707-combined.json").read_bytes())
        workload = (pr if args.original else sparse)["workload"]
        data = measure(args.live.resolve(), args.original, args.variant, workload["prompt_ids_sha256"])
        check(data["workload"] == workload, "workload drift")
        reproduce(data, args.variant)
        return

    reproduce(sparse, args.variant)
    if args.variant != "lease":
        upstream("combined")
    if args.variant != "dflash2":
        upstream("lease-only")
    print("[receipt] SKIP live inference (use --live DIR)")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit(f"[receipt] FAIL: {exc}")
