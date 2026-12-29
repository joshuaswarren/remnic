#!/usr/bin/env python3
"""Teardown #2 repro: SelfForge-35B Gen-8.1 on the 42 held-out OptBench-v5h kernels.

See teardowns/2026-12-28-selfforge-gen81-unseen-v5h.md.

Default run (no GPU): checks the committed campaign log, task rows and receipt JSON against
the write-up, recomputes the statistics, compares the receipt JSON with Hugging Face,
fetches the benchmark scripts at the pinned toolkit commit and checks each against its
committed SHA-256, and verifies the pinned task manifest. The three network steps skip
loudly when offline. The second output line names the checkout and Python that ran it.

Live run (CUDA host, model already served by llama-server): add --endpoint. It runs the
42 tasks through the public SelfForge-Toolkit harness. That executes model-written code,
so use a disposable machine.

    scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py
    scripts/repro-teardown-2-selfforge-gen81-unseen-v5h.py \
        --endpoint http://127.0.0.1:8080/v1 --out v5h-rows.jsonl

Exit status reflects verification failures only. A live score is reported, never gated.
"""
import argparse
import collections
import hashlib
import http.client
import json
import math
import os
import platform
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

STEM = Path(__file__).resolve().parent.parent / "teardowns" / "2026-12-28-selfforge-gen81-unseen-v5h"
HF = ("https://huggingface.co/joshuaswarren/SelfForge-35B/resolve/"
      "6b908430f7390882fa17a858bb9ec9c6668eae41/gen8.1/")
TOOLKIT = "https://github.com/joshuaswarren/SelfForge-Toolkit"
TOOLKIT_COMMIT = "290fa751dea58133c9970f247ac71e4e9ce58217"
MANIFEST_SHA256 = "e831a119302622b8fbb6f2116234f7cb86d749c54d6b328faef0643e8fd4cb92"
# sha256sum -c format: the seven benchmark scripts at TOOLKIT_COMMIT, byte for byte.
SCRIPT_PINS = STEM.with_suffix(".toolkit-scripts.sha256")
# Inherited from a hook or another checkout, these would point our git calls at that repo.
GIT_ENV = {k: v for k, v in os.environ.items()
           if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
                        "GIT_COMMON_DIR")}
WINNER, BASELINE = "moe_ties70_30_d35", "moe_gen6_ctrl"
SUITE_SIZES = {"General-5": 5, "Canary-50": 50, "OptBench-v4": 60, "OptBench-v5h": 42}


def receipt(msg):
    print(f"[receipt] {msg}", flush=True)


def network_receipt(msg):
    """Report a step that depends on the network. stdout must repeat, so this goes to stderr."""
    print(f"[receipt] {msg}", file=sys.stderr, flush=True)


def check(ok, msg):
    if not ok:
        print(f"[receipt] FAIL: {msg}", file=sys.stderr)
        sys.exit(1)


def checkout_receipt():
    """Name the commit and Python that ran, so a committed log says which tree produced it."""
    here = Path(__file__).resolve().parent  # the repo holding the script, not the caller's cwd
    try:
        sha = subprocess.run(["git", "rev-parse", "--short=9", "HEAD"], capture_output=True,
                             text=True, check=True, timeout=30, cwd=here, env=GIT_ENV).stdout.strip()
        dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=no"],
                               capture_output=True, text=True, check=True, timeout=120,
                               cwd=here, env=GIT_ENV).stdout.strip()
        where = f"{sha}, {'DIRTY' if dirty else 'clean'} tree"
    except (OSError, subprocess.SubprocessError):
        where = "no git checkout"
    receipt(f"run from {where}, python {platform.python_version()}")


def mcnemar(b, c):
    """Exact two-sided McNemar p-value from the discordant counts."""
    n = b + c
    return min(1.0, 2 * sum(math.comb(n, k) for k in range(min(b, c) + 1)) / 2**n)


def check_campaign(doc):
    arms = collections.defaultdict(dict)
    pattern = r"\[(moe_\w+)\].*?(General-5|Canary-50|OptBench-v4|OptBench-v5h)=(\d+)/(\d+)"
    for arm, suite, passed, size in re.findall(pattern, STEM.with_suffix(".campaign.log").read_text()):
        check(int(size) == SUITE_SIZES[suite], f"campaign log has {arm} {suite} out of {size}")
        arms[arm][suite] = int(passed)
    check(len(arms) == 7 and all(len(s) == 4 for s in arms.values()), "campaign log is not 7 arms x 4 suites")
    for arm, s in arms.items():
        row = (f"| `{arm}` | {s['OptBench-v5h']}/42 | {s['OptBench-v4']}/60 | {s['Canary-50']}/50 "
               f"| {s['General-5']}/5 | {sum(s.values())}/157 |")
        check(row in doc, f"write-up is missing the logged row: {row}")
        receipt(f"campaign log {row}")
    return arms


def check_shipped_file(doc):
    rows = [json.loads(line) for line in STEM.with_suffix(".q4-tasks.jsonl").read_text().splitlines()]
    check(len({r["task_id"] for r in rows}) == len(rows) == 42, "shipped-file rows are not 42 distinct tasks")
    families = collections.defaultdict(list)
    for r in rows:
        families[r["family"]].append(r["passed"])
    for family, passed in families.items():
        row = f"| `{family}` | {sum(passed)}/{len(passed)} |"
        check(row in doc, f"write-up is missing the family row: {row}")
    total = sum(r["passed"] for r in rows)
    cited = re.findall(r"(?:Q4_K_M file made from that merge|The Q4_K_M file) solved (\d+/\d+)", " ".join(doc.split()))
    check(cited == [f"{total}/42"] * 2, f"write-up cites {cited} for the Q4_K_M file, but its rows say {total}/42")
    receipt(f"shipped Q4_K_M task rows: {total}/42, failed {[r['task_id'] for r in rows if not r['passed']]}")
    return total, {r["task_id"]: r["family"] for r in rows}


def load_receipts():
    """Read the committed receipt copies; when online, require the published bytes to match."""
    out = []
    for name in ("eval_receipt.json", "soup_receipt.json"):
        raw = STEM.with_suffix(f".{name}").read_bytes()
        out.append(json.loads(raw))
        try:
            with urllib.request.urlopen(HF + name, timeout=30) as r:
                published = r.read()
        except urllib.error.HTTPError as exc:
            # Rate limits and server errors are outages; any other status means the receipt moved.
            check(exc.code == 429 or exc.code >= 500, f"published {name} is gone: HTTP {exc.code}")
            network_receipt(f"SKIP comparing {name} with Hugging Face (HTTP {exc.code})")
        except (OSError, http.client.HTTPException) as exc:  # the latter: a truncated download
            network_receipt(f"SKIP comparing {name} with Hugging Face (network: {exc})")
        else:
            check(published == raw, f"committed {name} differs from the published file")
            network_receipt(f"committed {name} is byte-identical to Hugging Face, sha256 {hashlib.sha256(raw).hexdigest()}")
    return out


def check_headline(doc, arms):
    """Check the headline sentences against the log; return their paired tests by receipt key."""
    text = " ".join(doc.split())
    winner, baseline = arms[WINNER], arms[BASELINE]
    claim = re.findall(r"solved \*\*(\d+)/42\*\* held-out GPU kernels in one run, against (\d+)/42", text)
    check(claim == [(str(winner["OptBench-v5h"]), str(baseline["OptBench-v5h"]))], f"Claim scores {claim} differ from the log")
    tests = [(int(b), int(c), float(p)) for b, c, p in re.findall(r"b=(\d+), c=(\d+), p=(0\.\d+)", text)]
    check(len(tests) == 2, "write-up should state two paired tests: v5h, then all 157 tasks")
    gaps = (winner["OptBench-v5h"] - baseline["OptBench-v5h"], sum(winner.values()) - sum(baseline.values()))
    for (b, c, p), gap in zip(tests, gaps):
        check(b - c == gap, f"write-up says b={b} c={c}, but the logged score gap is {gap}")
        check(round(mcnemar(b, c), 6) == p, f"write-up says p={p}, but b={b} c={c} gives {mcnemar(b, c):.6f}")
        receipt(f"write-up paired test: b={b} c={c} p={p} (p recomputed; b-c matches the logged gap)")
    merges = sum("_ties" in arm for arm in arms)
    corrected = f"{mcnemar(*tests[0][:2]) * merges:.4f}"
    check(f"over the four gives p={corrected}." in text, f"write-up does not cite the corrected p={corrected}")
    receipt(f"Bonferroni over {merges} merges: p={corrected}")
    return dict(zip(("mcnemar_vs_gen6_v5h", "mcnemar_vs_gen6_157"), tests))


def check_published(arms, q4_total, paired_tests):
    evaluation, soup = load_receipts()
    lora = evaluation["lora_eval_a100"]
    check(evaluation["winner"] == WINNER, "published winner changed")
    check(evaluation["winner_adapter_sha256"] == soup["weights_sha256"], "eval and merge receipts name different weights")
    check((soup["weights"], soup["density"]) == ([0.7, 0.3], 0.35), "published merge recipe changed")
    scores = {
        "optbench_v5h": arms[WINNER]["OptBench-v5h"], "optbench_v4": arms[WINNER]["OptBench-v4"],
        "coding_canary_50": arms[WINNER]["Canary-50"], "general_5": arms[WINNER]["General-5"],
        "combined_157": sum(arms[WINNER].values()),
    }
    sizes = {"optbench_v5h": 42, "optbench_v4": 60, "coding_canary_50": 50, "general_5": 5, "combined_157": 157}
    for key, passed in scores.items():
        # A score may carry a speedup suffix: "41/42 (329.694x)".
        check(lora[key].split()[0] == f"{passed}/{sizes[key]}", f"published {key}={lora[key]} but the log says {passed}/{sizes[key]}")
    q4 = evaluation["merged_q4_k_m_live_verify"]["optbench_v5h"]
    check(q4.split()[0] == f"{q4_total}/42", f"published Q4_K_M score is {q4}, but its rows say {q4_total}/42")
    for key, stated in paired_tests.items():
        found = tuple(lora[key][k] for k in ("b", "c", "p"))
        check(found == stated, f"published {key} is {found}, but the write-up says {stated}")
    receipt(f"receipt JSON scores and paired counts match the log and write-up; adapter sha256 {soup['weights_sha256']}")


def git(*args):
    # Short enough that a stalled fetch still skips inside the 5-minute limit CI gives this script.
    subprocess.run(["git", *args], check=True, capture_output=True, text=True, timeout=120, env=GIT_ENV)


def fetch_toolkit(dest):
    try:
        git("init", "-q", dest)
        git("-C", dest, "fetch", "-q", "--depth", "1", TOOLKIT, TOOLKIT_COMMIT)
        git("-C", dest, "checkout", "-q", "FETCH_HEAD")
    except (OSError, subprocess.SubprocessError) as exc:
        network_receipt(f"SKIP task manifest and task IDs (cannot fetch SelfForge-Toolkit: {type(exc).__name__})")
        return None
    return Path(dest) / "scripts"


def run_manifest_tool(scripts, flag):
    out = subprocess.run([sys.executable, "optbench_v5h.py", flag],
                         cwd=scripts, capture_output=True, text=True, check=False)
    check(out.returncode == 0, f"optbench_v5h.py {flag} failed: {out.stderr[-400:]}")
    return out.stdout


def check_manifest(scripts, shipped_tasks):
    manifest = json.loads(run_manifest_tool(scripts, "--verify-manifest"))
    check(manifest["heldout_manifest_sha256"] == MANIFEST_SHA256 and manifest["tasks"] == 42, "task manifest drifted")
    network_receipt(f"task manifest: 42 tasks, 7 families, none shared with the public split, sha256 {MANIFEST_SHA256}")
    # --list prints: task_id  tier  family  variant
    listed = {f[0]: f[2] for f in map(str.split, run_manifest_tool(scripts, "--list").splitlines())}
    check(shipped_tasks == listed, "shipped-file task IDs or families differ from the manifest")
    network_receipt("shipped Q4_K_M task rows match the manifest's 42 task IDs and families")


def check_toolkit_scripts(root):
    """Every benchmark script the fetched toolkit contains must match its committed hash."""
    pins = [line.split() for line in SCRIPT_PINS.read_text().splitlines() if line.strip()]
    check(all(len(p) == 2 for p in pins), "each pin line must be '<sha256>  <path>'")
    check(len({p[1] for p in pins}) == len(pins) == 7, "pin manifest must list 7 distinct scripts")
    drifted = [path for digest, path in pins
               if hashlib.sha256((root / path).read_bytes()).hexdigest() != digest]
    check(not drifted, f"benchmark scripts differ from the pinned hashes: {drifted}")
    network_receipt(f"benchmark scripts at {TOOLKIT_COMMIT[:7]}: {len(pins)} pinned, all sha256 match")


def run_live(scripts, endpoint, model, out_path):
    sys.path.insert(0, str(scripts))
    import optbench_v5 as v5
    import optbench_v5_eval as harness
    import optbench_v5h
    import torch

    check(torch.cuda.is_available(), "--endpoint needs CUDA on this host to verify kernels")

    def chat(messages, max_tokens):
        return harness.chat_with_usage(endpoint, model, messages, max_tokens)

    def verify(source, task):
        # Naive references in these two families are slow, so time them fewer times.
        iters = 3 if task.family in ("rotary_partial_apply", "int8_per_channel_gemv") else 10
        return v5.verify_v5_pair(source, task, device="cuda", timing_iters=iters,
                                 min_speedup=task.min_speedup, timeout_s=900)

    solved = 0
    with open(out_path, "x") as fh:
        for task in optbench_v5h.load_tasks_v5h():
            row = harness.run_task_eval(task, chat, verify, turns=1, max_tokens=1536)
            solved += row["solved"]
            fh.write(json.dumps(row) + "\n")
            fh.flush()
            receipt(f"live {row['task_id']} {row['family']}: {row['verdict']} {row['reason'] or ''}")
    receipt(f"live OptBench-v5h: {solved}/42 on {torch.cuda.get_device_name()}, rows in {out_path}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--endpoint", help="OpenAI-compatible base URL; runs the live CUDA benchmark")
    ap.add_argument("--model", default="selfforge-35b-gen8.1")
    ap.add_argument("--out", default="v5h-rows.jsonl", help="new file for the live task rows")
    args = ap.parse_args()

    receipt("teardown #2 repro start")
    checkout_receipt()
    doc = STEM.with_suffix(".md").read_text()
    check("\n## honest_negative_results\n" in doc, "honest_negative_results section missing")
    arms = check_campaign(doc)
    q4_total, shipped_tasks = check_shipped_file(doc)

    check_published(arms, q4_total, check_headline(doc, arms))
    with tempfile.TemporaryDirectory() as tmp:
        scripts = fetch_toolkit(tmp)
        if scripts:
            check_toolkit_scripts(scripts.parent)
            check_manifest(scripts, shipped_tasks)
        if args.endpoint:
            check(scripts is not None, "--endpoint needs SelfForge-Toolkit")
            run_live(scripts, args.endpoint, args.model, args.out)
        else:
            receipt("SKIP live benchmark (pass --endpoint on a CUDA host)")
    receipt("teardown #2 repro complete")


if __name__ == "__main__":
    main()
