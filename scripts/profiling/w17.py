#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""One read-only Linux x64 GP route for W17. Importing this module never measures."""

import argparse
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
from statistics import median
import subprocess
import time
import signal
import sys
from datetime import datetime, timezone

import w17_evidence as origin
from w17_raw import parse

BASE = "446b2559dcec74885d673658358a56f740f2d788"
BASE_TREE = "34f77d7f265aaad5156661c57ce1da7c161e5d35"
BLOCKS = 8
BATCHES = 7
TIME_BUDGET = 1.05
RSS_BUDGET = 1.10
PROFILE = "scripts/profiling/fixture/Cargo.toml"
FULL_FIXTURE = "packages/bffi/test/testdata/runtime-v2/Cargo.toml"
DRIVER = "scripts/profiling/w17-worker.ts"
HEX = re.compile(r"^[0-9a-f]{40}$")


def ensure(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def save(path, value):
    tmp = path.with_name("." + path.name + ".tmp")
    tmp.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def interval(ratios):
    ensure(len(ratios) == BLOCKS and all(type(x) in (int, float) and math.isfinite(x) and x > 0 for x in ratios),
           "An interval requires eight positive finite paired observations")
    ordered = sorted(ratios)
    return {"lower": ordered[1], "median": median(ordered), "upper": ordered[6]}


def assess(bounds, budget, *, strict=False):
    upper, lower = bounds["upper"], bounds["lower"]
    if upper < budget or (upper == budget and not strict):
        return "PASS"
    if lower > budget or (lower == budget and strict):
        return "FAIL"
    return "INCONCLUSIVE"


def latency(series):
    if not isinstance(series, dict):
        return {"status": "N/A", "reason": "No individual operation series"}
    samples = series.get("samples", [])
    overhead = series.get("overheadNs", [])
    if (not isinstance(samples, list) or not isinstance(overhead, list) or len(samples) < 10000 or len(overhead) != len(samples)
            or series.get("unit") != "ns" or series.get("clock") != "process.hrtime.bigint"
            or any(type(x) not in (int, float) or not math.isfinite(x) or x < 0
                   for x in samples + overhead)):
        return {"status": "N/A", "reason": "Requires 10000 individual observations and clock overhead"}
    ordered = sorted(samples)
    return {"status": "MEASURED", "unit": "ns", "clock": series["clock"],
            "count": len(samples), "overheadMedianNs": median(overhead),
            "p95": ordered[math.ceil(.95 * len(samples)) - 1],
            "p99": ordered[math.ceil(.99 * len(samples)) - 1]}


def read_pair(blocks, noise, manifest_sha, left_sha, right_sha, *, advantage=False):
    def ratios(rows, candidate_sha):
        ensure(HEX.fullmatch(left_sha) and HEX.fullmatch(candidate_sha), "Missing checkout SHA")
        ensure(len(rows) == BLOCKS and re.fullmatch("[0-9a-f]{64}", manifest_sha),
               "Missing paired blocks or manifest")
        time_ratios, rss_ratios = [], []
        for i, row in enumerate(rows):
            order = ["A", "B"] if i % 2 == 0 else ["B", "A"]
            ensure(row["order"] == order and type(row["block"]) is int and row["block"] == i, "Block ordering mismatch")
            a, b = (row[k] for k in ("A", "B"))
            for sample, sha in ((a, left_sha), (b, candidate_sha)):
                ensure(sample["manifestSha256"] == manifest_sha and sample["sha"] == sha,
                       "Missing or mismatched sample provenance")
                ensure(len(sample["samples"]) == BATCHES and type(sample["peakRssKiB"]) is int and sample["peakRssKiB"] > 0,
                       "Missing batch or RSS")
                for batch in sample["samples"]:
                    ensure(all(type(batch[k]) is int and batch[k] > 0 for k in ("ns", "ops")), "Invalid wall time or operations")
            ensure(all(s["checksum"] == rows[0]["A"]["samples"][0]["checksum"] and
                       s["ops"] == rows[0]["A"]["samples"][0]["ops"] for s in a["samples"]),
                   "Batch drift")
            ensure([s["checksum"] for s in a["samples"]] == [s["checksum"] for s in b["samples"]],
                   "Compared outputs differ")
            ensure(len({s["ops"] for leaf in (a, b) for s in leaf["samples"]}) == 1,
                   "Compared operation counts differ")
            ns = lambda leaf: median(s["ns"] / s["ops"] for s in leaf["samples"])
            time_ratios.append(ns(b) / ns(a))
            rss_ratios.append(b["peakRssKiB"] / a["peakRssKiB"])
        return {"time": interval(time_ratios), "peakRss": interval(rss_ratios),
                "rawRatios": {"time": time_ratios, "peakRss": rss_ratios}}

    try:
        aa = ratios(noise, left_sha)
        pair = ratios(blocks, right_sha)
        ensure(noise[0]["A"]["samples"][0]["ops"] == blocks[0]["A"]["samples"][0]["ops"] and
               noise[0]["A"]["samples"][0]["checksum"] == blocks[0]["A"]["samples"][0]["checksum"],
               "A/A and A/B workload mismatch")
    except (KeyError, TypeError, ValueError, ZeroDivisionError, OverflowError, IndexError) as error:
        return {"status": "NOT RUN", "reason": str(error)}
    stable = all(low <= aa[key]["lower"] <= aa[key]["upper"] <= high
                 for key, low, high in (("time", .95, TIME_BUDGET), ("peakRss", .90, RSS_BUDGET)))
    time_result = assess(pair["time"], 1 if advantage else TIME_BUDGET, strict=advantage)
    rss_result = assess(pair["peakRss"], RSS_BUDGET)
    status = ("INCONCLUSIVE" if not stable else "FAIL" if "FAIL" in (time_result, rss_result)
              else "PASS" if time_result == rss_result == "PASS" else "INCONCLUSIVE")
    return {"status": status, "aa": aa, "pair": pair, "noiseWithinBudget": stable,
            "timeStatus": time_result, "peakRssStatus": rss_result}


def scenarios():
    def lane(profile, loader="generic", copy=False):
        return {"profile": profile, "loader": loader, "copyRelease": copy}

    def work(scenario, operations, **settings):
        return {"scenario": scenario, "operations": operations, **settings}

    full, v1, opt = lane("full-1"), lane("v1"), lane("v1", copy=True)
    rows = []

    def pair(name, workload, left=v1, right=full, control=None, advantage=False,
             left_checkout="W16", right_checkout="W17", reason=None):
        rows.append({"id": name, "base": {"checkout": left_checkout, "lane": left, "work": control or workload},
                     "candidate": {"checkout": right_checkout, "lane": right, "work": workload},
                     "advantage": advantage, "unavailable": reason})

    for loader in ("generic", "generated"):
        pair("add-" + loader, work("add", 50000), lane("v1", loader), lane("full-1", loader))
    legacy_scalar = {**v1, "fixture": "scalar"}
    pair("getter", work("getter", 16000), legacy_scalar)
    pair("bigint-echo", work("bigint", 16000), legacy_scalar)
    pair("w17-legacy-getter", work("getter", 16000), legacy_scalar, left_checkout="W17")
    pair("w17-legacy-bigint", work("bigint", 16000), legacy_scalar, left_checkout="W17")
    for size, ops in ((64, 4096), (4096, 1024), (1048576, 16)):
        for label, base in (("default", v1), ("copy-release", opt)):
            pair(f"bytes-{size}-{label}", work("bytes", ops, size=size), base)
    pair("js-callback", work("callback", 10000))
    pair("native-invoke", work("native-invoke", 10000))
    for workers in (1, 2, 4, 8):
        pair(f"workers-{workers}", work("mixed", 8000, workers=workers))
    pair("w17-legacy-add", work("add", 50000), v1, left_checkout="W17")
    for size, ops in ((64, 4096), (4096, 1024), (1048576, 16)):
        pair(f"w17-legacy-bytes-{size}", work("bytes", ops, size=size), v1, left_checkout="W17")
    pair("direct-frame", work("add", 50000), full, control=work("frame", 50000),
         advantage=True, left_checkout="W17")
    for width in (1, 8, 32):
        pair(f"batch-{width}-loop", work("batch", 16384, width=width), full,
             control=work("frame", 16384), advantage=width == 32, left_checkout="W17")
    pair("pool-fresh", work("pool", 16000), full, control=work("fresh", 16000),
         advantage=True, left_checkout="W17")
    return rows


def verify_w16(path, evidence_sha, run_id):
    from w17_evidence import verify

    return verify(path, run_id, os.environ.get("W16_ATTEMPT"), evidence_sha)


SCENARIOS = "2f55e04dea65f23db93a017e6238c2b937493fbc986c1e6f5c12f1f113d2a766"
TARGET = "x86_64-unknown-linux-gnu"


class InvalidResult(ValueError):
    """A positive observation contradicts the frozen workload."""


def frozen():
    rows = scenarios()
    encoded = (json.dumps(rows, indent=2, sort_keys=True, allow_nan=False) + "\n").encode()
    ensure(len(rows) == 27 and hashlib.sha256(encoded).hexdigest() == SCENARIOS, "Scenario drift")
    return rows


def expected(work):
    n = work["operations"] // work.get("workers", 1)
    total = n * (n + 1) // 2
    key = work["scenario"]
    value = {"add": total, "batch": total, "frame": total, "getter": 2*n, "bigint": n,
             "callback": 42*n, "native-invoke": 64*n, "mixed": total + 42*n,
             "bytes": 0, "pool": 0, "fresh": 0}[key]
    return [value, n * work.get("size", 64) if key in ("bytes", "mixed") else 0]


def validate_batch(row, work, timed):
    count = work.get("workers", 1)
    checksum = expected(work)
    if "workers" in work:
        workers = row["workers"]
        ensure(len(workers) == count, "Missing worker")
        for worker in workers:
            sample = worker.get("sample", worker)
            if sample["ops"] != work["operations"] // count or sample["checksum"] != checksum:
                raise InvalidResult("Worker operations or checksum")
            if timed:
                ensure(0 < sample["ns"] == int(sample["stopNs"]) - int(sample["startNs"]), "Worker clock")
        if timed:
            ensure(0 < row["ns"] == max(int(x["stopNs"]) for x in workers)
                   - min(int(x["startNs"]) for x in workers) <= row["endToEndNs"], "Aggregate wall")
        checksum = [checksum] * count
    if row["ops"] != work["operations"] or row["checksum"] != checksum:
        raise InvalidResult("Batch operations or checksum")
    if timed:
        ensure(type(row["ns"]) is int and 0 < row["ns"] == int(row["stopNs"]) - int(row["startNs"]),
               "Invalid wall time")
        row.update(nsPerOp=row["ns"] / row["ops"], opsPerSec=row["ops"] * 1e9 / row["ns"])


def versions(driver, path):
    result = {key: driver.run(path, args).strip() for key, args in {
        "rustc": ["rustc", "+stable", "-vV"], "cargo": ["cargo", "+stable", "-vV"],
        "bun": ["bun", "--version"], "bunRevision": ["bun", "--revision"]}.items()}
    ensure(result["bun"] == "1.5.0" and result["bunRevision"].startswith("1.5.0+"), "Bun version")
    for key in ("rustc", "cargo"):
        ensure(re.search(r"^commit-hash: [0-9a-f]{40}$", result[key], re.M) and
               re.search(r"^release: \d+\.\d+\.\d+$", result[key], re.M) and
               "host: " + TARGET in result[key], "GNU stable revision")
    return result


def summarize(statuses):
    return next((x for x in ("FAIL", "NOT RUN", "INCONCLUSIVE") if x in statuses), "PASS")


def write_gate(out, **data):
    path = out / "gate.json"
    save(path, parse(path.read_bytes()) | data)


def inventory(out):
    rows = []
    for path in sorted(out.rglob("*")):
        ensure(not path.is_symlink(), "Unsafe evidence")
        if path.is_file() and path != out / "inventory.json":
            rows.append(dict(path=str(path.relative_to(out)), size=path.stat().st_size, sha256=digest(path)))
    save(out / "inventory.json", rows)
    for item in parse((out / "inventory.json").read_bytes()):
        file = out / item["path"]
        ensure(file.stat().st_size == item["size"] and digest(file) == item["sha256"], "Evidence drift")


class Driver:
    def __init__(self, args):
        self.root = Path.cwd()
        self.out = args.out.resolve()
        self.work = args.work.resolve()
        self.work.mkdir()
        self.deadline = time.monotonic() + 130*60 - (time.time() - int(os.environ["GP_START"]))
        self.env = {k: os.environ[k] for k in ("PATH", "HOME", "USER", "LANG", "TMPDIR",
                                              "CARGO_HOME", "RUSTUP_HOME") if k in os.environ}
        self.env.update(CARGO_INCREMENTAL="0", NO_COLOR="1", RUSTUP_TOOLCHAIN="stable")
        self.affinity = sorted(os.sched_getaffinity(0))[:8]
        ensure(len(self.affinity) >= 2, "A multi-CPU Linux runner is required")
        os.sched_setaffinity(0, self.affinity)
        ensure(sorted(os.sched_getaffinity(0)) == self.affinity, "CPU pinning")
        self.versions = {}
        self.routes = {}

    def run(self, cwd, args, *, timeout=600, log=None):
        remaining = self.deadline - time.monotonic()
        ensure(remaining > 0, "GP budget exhausted")
        entry = dict(command=args, cwd=str(cwd), startNs=time.monotonic_ns(), exit=None,
                     versions=self.versions, timeout=min(remaining, timeout))
        stdout = stderr = ""
        try:
            with subprocess.Popen(args, cwd=cwd, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  start_new_session=True, text=True, errors="replace") as proc:
                try:
                    stdout, stderr = proc.communicate(timeout=entry["timeout"])
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    stdout, stderr = proc.communicate()
                    entry.update(exit=proc.returncode, timedOut=True)
                    raise
                entry["exit"] = proc.returncode
        finally:
            entry["stopNs"] = time.monotonic_ns()
            with (self.out / "commands.jsonl").open("a") as journal:
                journal.write(json.dumps(entry) + "\n")
            if not log and entry["exit"] != 0:
                log = self.out / ("failure-" + str(entry["startNs"]) + ".log")
            if log:
                # No API output or uncontrolled diagnostics in the artifact.
                safe = re.sub(r'https?://[^\s]+', '[url]', stderr)
                save(log, entry | dict(stderr=safe, stdout=stdout))
        if entry["exit"] and DRIVER in args and any(marker in stderr for marker in (
                "AssertionError", "ERR_ASSERTION", "Failed batch item", "Missing batch result", "Intermediate output copy")):
            raise InvalidResult("Worker assertion failed, see " + log.name)
        ensure(entry["exit"] == 0, Path(args[0]).name + " failed, see command journal")
        return stdout

    def rev(self, path, ref):
        return self.run(path, ["git", "rev-parse", ref]).strip()

    def build(self, checkout, kind, source, stable):
        target = self.work / (checkout + "-" + kind)
        target.mkdir()
        lock = FULL_FIXTURE if kind == "full-1" else PROFILE
        extra = (["--example", "full_resources", "--example", "full_resources_metadata"] if kind == "full-1"
                 else ["--features", "comparison"])
        build_manifest = source / lock
        if kind == "v1-scalar":
            adapter = target / "adapter"
            (adapter / "src").mkdir(parents=True)
            original = source / PROFILE
            external = original.read_text().replace('"../../../crates/bffi"', json.dumps(str(source / "crates/bffi")))
            ensure(external != original.read_text(), "Carry the exact W16 adapter dependency path")
            build_manifest = adapter / "Cargo.toml"
            build_manifest.write_text(external)
            (adapter / "Cargo.lock").write_bytes(original.with_name("Cargo.lock").read_bytes())
            (adapter / "src/lib.rs").write_bytes((self.root / "scripts/profiling/w17-legacy.rs").read_bytes())
            (adapter / "src/main.rs").write_bytes((original.parent / "src/main.rs").read_bytes())
        cmd = ["cargo", "+" + stable, "build", "--locked", "--release", "--target",
               "x86_64-unknown-linux-gnu", "--manifest-path", str(build_manifest), "--target-dir", str(target), *extra]
        self.run(source, cmd, log=self.out / f"{checkout}-{kind}-build.log")
        release = target / "x86_64-unknown-linux-gnu/release"
        descriptor = target / "module.json"
        if kind == "full-1":
            library = release / "examples/libfull_resources.so"
            emitter = release / "examples/full_resources_metadata"
            self.run(source, [str(emitter), str(descriptor)])
        else:
            library = release / "libprofile_fixture.so"
            emitter = release / "profile-fixture"
            descriptor.write_text(self.run(source, [str(emitter)]), encoding="utf-8")
        generated = target / "binding.ts"
        runtime = source / "packages/bffi/src/index.ts"
        options = ["--abi", "1"] if checkout == "W17" and kind.startswith("v1") else []
        self.run(source, ["bun", "--no-install", "packages/bffi-cli/bin/bffi.ts", "codegen",
                          str(descriptor), "-o", str(generated), "--runtime", str(runtime), *options],
                 log=self.out / f"{checkout}-{kind}-codegen.log")
        files = {"runtime": str(runtime), "descriptor": str(descriptor),
                 "library": str(library), "generated": str(generated)}
        if kind == "full-1":
            files["observer"] = str(source / "packages/bffi/test/full-resources.native.ts")
        deps = self.run(source, ["cargo", "+stable", "tree", "--locked", "--target", TARGET,
                                 "--manifest-path", str(build_manifest), "-e", "normal,build,features",
                                 "--prefix", "none", *(extra if kind != "full-1" else [])])
        return {"files": files, "flags": cmd, "dependencies": sorted(set(deps.splitlines())),
                "sources": {str(p.relative_to(build_manifest.parent)): digest(p)
                            for p in sorted((build_manifest.parent / "src").rglob("*.rs"))},
                "manifest": digest(build_manifest), "buildLock": digest(build_manifest.with_name("Cargo.lock")),
                "lockfiles": {str(p): digest(source / p) for p in (Path(lock).with_name("Cargo.lock"),
                                                                  "Cargo.lock", "bun.lock")},
                "sha256": {**{k: digest(Path(p)) for k, p in files.items()}, "emitter": digest(emitter)}}

    def sample(self, variant, artifact, phase, identity, manifest_sha, log):
        lane, work = variant["lane"], variant["work"]
        config = {**artifact["files"], **lane}
        timing = log.with_suffix(".rss")
        argv = ["bun", "--no-install", DRIVER, json.dumps(config), json.dumps({**work, "phase": phase})]
        if phase != "check":
            argv = ["/usr/bin/time", "-f", "%M", "-o", str(timing), *argv]
        evidence = parse(self.run(self.root, argv, timeout=180, log=log).encode())
        rss = None if phase == "check" else int(timing.read_text().strip())
        ensure(rss is None or rss > 0, "Missing fresh process peak RSS")
        ensure(type(evidence["pid"]) is int and evidence["pid"] > 0 and
               evidence["revision"].startswith(self.versions["bunRevision"].split("+")[1]), "Worker revision")
        route = evidence["route"]
        full = lane["profile"] == "full-1"
        key = json.dumps(variant, sort_keys=True)
        ensure(route["profile"] == lane["profile"] and route["loader"] == lane["loader"] and
               route["abi"] == (2 if full else 1) and route["copyRelease"] is (full or lane["copyRelease"])
               and route["scenario"] == work["scenario"], "Loader selection")
        if phase == "check":
            self.routes[key] = route
        else:
            ensure(self.routes[key] == route, "Control route mismatch")
        cleanup = evidence["cleanup"]
        if work.get("workers"):
            ensure(len(cleanup) == work["workers"] and all(x["cleanup"]["closed"] is True for x in cleanup),
                   "Worker cleanup")
        else:
            ensure(cleanup["closed"] is True, "Session cleanup")
        ensure(len(evidence["warmup"]) == (0 if phase == "check" else 2), "Warmup count")
        for row in evidence["warmup"]:
            validate_batch(row, work, phase in ("timing", "latency"))
        count = {"check": 1, "timing": 7, "accounting": int(bool(work.get("workers"))), "latency": 0}[phase]
        ensure(len(evidence["samples"]) == count, "Batch count")
        for row in evidence["samples"]:
            validate_batch(row, work, phase == "timing")
        if phase == "accounting" and not work.get("workers"):
            validate_batch(evidence["accounting"]["sample"], work, False)
        if phase == "latency":
            series = evidence["latency"]
            if series["checksum"] != expected(work) or series["ops"] != work["operations"]:
                raise InvalidResult("Latency series checksum")
            ensure(len(series["samples"]) == series["ops"], "Short latency series")
        return {**evidence, **identity, "manifestSha256": manifest_sha, "peakRssKiB": rss,
                "argv": argv, "phase": phase, "variant": variant,
                "medianNsPerOp": median(x["nsPerOp"] for x in evidence["samples"]) if phase == "timing" else None}

    def measure(self, args):
        head, tree = origin.checkout_check()
        gate = parse((self.out / "gate.json").read_bytes())
        ensure(head == args.candidate == gate["sha"] and tree == gate["tree"] and
               gate["provenance"] == "PASS" and gate["runId"] == os.environ["GITHUB_RUN_ID"] and
               not (args.w16 / "origin.json").exists(), "Missing live verification")
        provenance = verify_w16(args.w16, args.w16_sha256, args.w16_run_id)
        origin.exact(provenance, parse((self.out / "w16-verification.json").read_bytes()), "Live replay mismatch")
        ensure(os.getenv("ImageVersion") and not os.getenv("GH_TOKEN") and not os.getenv("GITHUB_TOKEN"), "Runner metadata or token scope")
        self.versions = versions(self, self.root)
        base_path = self.work / "w16"
        self.run(self.root, ["git", "worktree", "add", "--detach", str(base_path), BASE])
        sources = {"W16": base_path, "W17": self.root}
        ids = {key: {"sha": self.rev(path, "HEAD"), "tree": self.rev(path, "HEAD^{tree}")}
               for key, path in sources.items()}
        ensure(ids["W16"] == dict(sha=BASE, tree=BASE_TREE), "Frozen S")
        plan = frozen()
        planned_input = self.out / "planned-input.json"
        save(planned_input, {"schema": 1, "inputs": ids, "rows": plan, "rowsSha256": SCENARIOS,
                             "warmups": 2, "blocks": BLOCKS, "batches": BATCHES})
        builds, controls, hashes = {}, {}, {}
        for checkout, source in sources.items():
            ensure(versions(self, source) == self.versions, "Toolchain changed")
            self.run(source, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
                     log=self.out / (checkout + "-install.log"))
            paths = self.run(source, ["git", "ls-files", "-z"]).strip("\0").split("\0")
            hashes[checkout] = {p: digest(source / p) for p in paths if p.endswith((".ts", ".rs", ".lock", ".toml", ".json"))}
            for kind in (["v1", "v1-scalar"] if checkout == "W16" else ["v1", "v1-scalar", "full-1"]):
                builds[checkout, kind] = self.build(checkout, kind, source, "stable")
            # No measurement or calibration. Complete S before constructing any Q fixture.
            partial = self.out / (checkout + "-inputs.json")
            save(partial, dict(identity=ids[checkout], sources=hashes[checkout], rowsSha256=SCENARIOS,
                               builds={k: v for (c, k), v in builds.items() if c == checkout}))
            partial_sha = digest(partial)
            save(self.out / (checkout + "-freeze.json"), dict(input=partial.name, sha256=partial_sha))
            for row in plan:
                for side in ("base", "candidate"):
                    v = row[side]
                    if v["checkout"] != checkout:
                        continue
                    name = row["id"] + "-" + side
                    lane = v["lane"]
                    kind = "v1-scalar" if lane.get("fixture") else lane["profile"]
                    controls[name] = self.sample(v, builds[checkout, kind], "check", ids[checkout],
                                                 partial_sha, self.out / ("check-" + name + ".log"))
            ensure(not self.run(source, ["git", "status", "--porcelain"]), "Source checkout changed")
            save(self.out / (checkout + "-controls.json"), dict(inputsSha256=partial_sha, results=controls))
        for row in plan:
            a, b = [controls[row["id"] + "-" + k]["samples"][0] for k in ("base", "candidate")]
            if a["checksum"] != b["checksum"] or a["ops"] != b["ops"]:
                raise InvalidResult("Control mismatch " + row["id"])
        save(self.out / "source-hashes.json", hashes)
        governors = {}
        for cpu in self.affinity:
            file = Path(f"/sys/devices/system/cpu/cpu{cpu}/cpufreq/scaling_governor")
            try:
                governors[str(cpu)] = file.read_text().strip()
            except OSError as error:
                governors[str(cpu)] = "Unavailable / " + type(error).__name__
        manifest = {"schema": 1, "inputs": ids, "previousW16Evidence": provenance, "plannedInputSha256": digest(planned_input), "rows": plan,
                    "builds": {"/".join(key): value for key, value in builds.items()},
                    "host": {"cpuAffinity": self.affinity, "governors": governors, "kernel": platform.release(),
                             "image": os.getenv("ImageOS"), "imageVersion": os.getenv("ImageVersion"),
                             "cpuModel": next((line.split(":", 1)[1].strip() for line in
                                               Path("/proc/cpuinfo").read_text().splitlines()
                                               if line.startswith("model name")), None),
                             **self.versions, "cpuCount": len(self.affinity),
                             "oversubscribed": [n for n in (1, 2, 4, 8) if n > len(self.affinity)],
                             "incremental": self.env["CARGO_INCREMENTAL"],
                             "jit": "standard", "target": "x86_64-unknown-linux-gnu"},
                    "driverSha256": {p: digest(self.root / p) for p in origin.CHANGED | origin.PINS |
                                     {"scripts/profiling/" + f for f in ("w17-legacy.rs", "w16.py", "w17_raw.py",
                                      "fixture/src/lib.rs", "fixture/src/main.rs")}},
                    "repetitions": {"warmup": 2, "blocks": BLOCKS, "batches": BATCHES},
                    "seed": {"bytesMultiplier": 31, "bytesOffset": 1}, "runId": os.getenv("GITHUB_RUN_ID")}
        deps = {k: set(v["dependencies"]) for k, v in builds.items()}
        baseline = deps["W16", "v1"]
        manifest.update(rowsSha256=SCENARIOS, commitRecord=gate, target=TARGET,
                        artifacts={p.name: digest(p) for p in self.out.glob("*-*.json")},
                        dependencyChangesFromW16={"/".join(k): dict(added=sorted(v - baseline),
                            removed=sorted(baseline - v)) for k, v in deps.items()})
        manifest_path = self.out / "manifest.json"
        save(manifest_path, manifest)
        manifest_sha = digest(manifest_path)
        ensure(frozen() == plan and origin.utc(provenance["artifact"]["expires_at"]) > datetime.now(timezone.utc),
               "Expired evidence or scenario drift")
        write_gate(self.out, target=TARGET, versions=self.versions, inputs=ids, outputs=["manifest.json", "pairs.json"],
                   sha256=manifest_sha, reason="Measurement incomplete")
        reports = {}
        for row in plan:
            row_id = row["id"]
            reports[row_id] = {"status": "NOT RUN", "reason": "Pair not collected"}
        report_file = self.out / "pairs.json"
        save(report_file, reports)
        for row in plan:
            row_id = row["id"]
            if row["unavailable"]:
                reports[row_id] = {"status": "NOT RUN", "reason": row["unavailable"]}
                save(report_file, reports)
                continue
            folder = self.out / row_id
            folder.mkdir()
            left, right = row["base"], row["candidate"]
            def take(variant, phase, name):
                checkout = variant["checkout"]
                lane = variant["lane"]
                kind = "v1-scalar" if lane.get("fixture") == "scalar" else lane["profile"]
                return self.sample(variant, builds[checkout, kind],
                                   phase, ids[checkout], manifest_sha, folder / (name + ".log"))
            observations = {"AA": [], "AB": []}
            try:
                for pair, second in (("AA", left), ("AB", right)):
                    for i in range(BLOCKS):
                        order = ["A", "B"] if i % 2 == 0 else ["B", "A"]
                        block = {"order": order, "block": i}
                        observations[pair].append(block)
                        for position, key in enumerate(order):
                            block["pending"] = key
                            save(folder / "raw.json", observations)
                            block[key] = take(left if key == "A" else second, "timing", f"{pair}-{i}-{key}")
                            block[key]["position"] = position
                            del block["pending"]
                            save(folder / "raw.json", observations)
                answer = read_pair(observations["AB"], observations["AA"], manifest_sha,
                                   ids[left["checkout"]]["sha"], ids[right["checkout"]]["sha"],
                                   advantage=row["advantage"])
                reports[row_id] = answer
                answer["timePairStatus"] = answer["status"]
                answer["status"] = "NOT RUN"
                save(report_file, reports)
                accounting = {}
                answer["mechanisms"] = {}
                for key, v in (("A", left), ("B", right)):
                    accounting[key] = take(v, "accounting", "accounting-" + key)
                    save(folder / "accounting.json", accounting)
                    answer["mechanisms"][key] = assess_accounting(v, accounting[key])
                    save(report_file, reports)
                answer["latency"] = {}
                for key, variant in (("A", left), ("B", right)):
                    work = variant["work"]
                    leaf = (take(variant, "latency", "latency-" + key)
                              if work["operations"] >= 10000 and not work.get("workers") and work["scenario"] != "batch"
                              else None)
                    series = leaf["latency"] if leaf else None
                    answer["latency"][key] = latency(series)
                    if series:
                        save(folder / ("latency-" + key + ".json"), leaf)
                answer["status"] = summarize([answer["timePairStatus"]] +
                                             [m["status"] for m in answer["mechanisms"].values()])
                if answer["status"] != "PASS":
                    answer["reason"] = "See noise, time/RSS intervals and both mechanism checks"
            except Exception as error:
                report = reports[row_id]
                prior = [report.get("timePairStatus")] + [v["status"] for v in report.get("mechanisms", {}).values()]
                report.update(status="FAIL" if isinstance(error, InvalidResult) or "FAIL" in prior else "NOT RUN",
                              reason=reason(error))
                save(report_file, reports)
                if time.monotonic() >= self.deadline:
                    for pending in reports.values():
                        if pending.get("reason") == "Pair not collected":
                            pending["reason"] = "GP budget exhausted"
                    break
            save(report_file, reports)
        save(report_file, reports)
        for source in sources.values():
            ensure(not self.run(source, ["git", "status", "--porcelain"]) and
                   versions(self, source) == self.versions, "Toolchain or source drift")
        ensure(digest(manifest_path) == manifest_sha and digest(planned_input) == manifest["plannedInputSha256"],
               "Manifest drift")
        return summarize([r["status"] for r in reports.values()])


COUNTERS = """entries frames frameBytes copies copyBytes releases liveCredits peakCredits reservations
published reserveBytes storageAllocations bufferHeaders bufferCacheHits factory reset drop frameEvents
frameGrowth canonicalKeyEvents canonicalKeyGrowth errorFrameEvents errorFrameGrowth errorPayloadEvents
errorPayloadGrowth errorTextEvents errorTextGrowth decodedValueEvents decodedValueGrowth nativeEvents
nativeGrowth""".split()
STORAGE = """slots slotBytes frameEntries frameBytes scratchHits scratchNew scratchCapacityObserved
resultCopies resultCopyBytes""".split()


def check_delta(row, name, before, after, keys):
    values = row[name]
    ensure(keys and set(keys) == set(values) == set(row[before]) == set(row[after]), "Incomplete " + name)
    for k in keys:
        ensure(type(values[k]) is int and values[k] >= 0 and
               int(row[after][k]) - int(row[before][k]) == values[k], "Inconsistent " + name)
    return values


def assess_accounting(variant, evidence):
    checks = {}
    try:
        work, lane = variant["work"], variant["lane"]
        n, scenario = work["operations"], work["scenario"]
        count = work.get("workers")
        full = lane["profile"] == "full-1"
        aggregate = evidence["samples"][0] if count else evidence["accounting"]
        participants = aggregate["workers"] if count else [aggregate]
        ensure(len(participants) == (count or 1) and evidence["peakRssKiB"] > 0, "Process or worker evidence")
        ensure(len(evidence["warmup"]) == 2, "Accounting warmups")
        validate_batch(aggregate if count else aggregate["sample"], work, False)
        for row in participants:
            for k in ("heapUsed", "heapTotal", "external", "arrayBuffers", "rss"):
                ensure(row["heapAfter"][k] - row["heapBefore"][k] == row["heapDelta"][k], "Heap accounting")
        if not full:
            ensure(all(row["unavailable"] for row in participants), "Missing legacy accounting limits")
            if scenario == "bytes":
                calls = aggregate["ffi"]
                checks["length"] = calls["bffi_buffer_length"] == n
                checks["copyRelease"] = calls.get("bffi_buffer_copy_release_v1", 0) == (n if lane["copyRelease"] else 0)
                checks["pointer"] = calls.get("bffi_buffer", 0) == (0 if lane["copyRelease"] else n)
                checks["free"] = calls.get("bffi_types_free", 0) == (0 if lane["copyRelease"] else n)
            return dict(status="PASS" if all(checks.values()) else "FAIL", checks=checks,
                        scope="Legacy observable results", unavailable=participants[0]["unavailable"])
        native = check_delta(aggregate, "counters", "before", "after", COUNTERS)
        final = evidence["final"] if count else evidence["cleanup"]["after"]
        checks["creditCleanup"] = int(final["liveCredits"]) == 0 and native["liveCredits"] == 0
        checks["owners"] = len({int(x["owner"]) for x in participants if int(x["owner"]) > 0}) == len(participants)
        calls, storage, entries = Counter(), Counter(), Counter()
        for row in participants:
            entries.update(check_delta(row, "entries", "entriesBefore", "entriesAfter", row["entriesBefore"].keys()))
            storage.update(check_delta(row, "jsRuntimeStorage", "jsBefore", "jsAfter", STORAGE))
            calls.update(check_delta(row, "ffi", "ffiBefore", "ffiAfter", row["ffiBefore"].keys()))
        diagnostics = evidence["diagnostics"] if count else [aggregate["diagnostics"]]
        cleanups = [x["cleanup"] for x in evidence["cleanup"]] if count else [evidence["cleanup"]]
        ensure(len(diagnostics) == len(cleanups) == len(participants), "Worker reports")
        for i, (row, diag, cleanup) in enumerate(zip(participants, diagnostics, cleanups)):
            idle = int(scenario == "pool")
            last = cleanup["final"]
            checks[f"owner-{i}"] = (diag["registry"]["owner"] == diag["activity"]["owner"] == row["owner"]
                                    and int(diag["snapshot"]["lost"]) == 0 and cleanup["closed"] is True
                                    and int(last["snapshot"]["lost"]) == 0
                                    and int(last["snapshot"]["outstanding"]) == idle
                                    and int(last["registry"]["poolIdle"]) == idle
                                    and all(int(last["registry"][k]) == 0 for k in (
                                        "classInstances", "taskHandles", "streamHandles", "pushWakeSlots",
                                        "callbackHandles", "transientBuffers", "weakTickets", "pendingExports",
                                        "pendingImports", "poolLeased")))
        ensure(set(calls) >= {"call", "batch", "buffer_length", "buffer_copy_release", "buffer_free"} and
               any(k.startswith("direct_") for k in calls), "Missing projected controls")
        free = {row["name"]: entries[str(row["index"])] for row in evidence["route"]["rows"]}
        invoked = {"add": "add", "frame": "add_frame", "batch": "add_frame", "bytes": "echo",
                   "bigint": "echo_bigint", "callback": "bounce"}.get(scenario)
        if invoked:
            checks["projectedEntry"] = free[invoked] == n // work.get("width", 1)
        if scenario == "mixed":
            checks["projectedEntries"] = free["echo"] == free["add"] == free["bounce"] == n
        checks["entries"] = native["entries"] == sum(calls.values()) > 0
        checks["scratch"] = storage["scratchHits"] + storage["scratchNew"] == storage["frameEntries"]
        checks["copies"] = (native["copies"] == native["releases"] == storage["resultCopies"] ==
                            calls["buffer_copy_release"] == calls["buffer_length"] and
                            native["copyBytes"] == storage["resultCopyBytes"] and not calls["buffer_free"])
        # sync.rs and owner.rs count each successful header reservation/publication and
        # each successful length/take. This is not a denominator for general Registry lookups.
        lookups = native["bufferHeaders"] + calls["buffer_length"] + calls["buffer_copy_release"]
        checks["bufferCache"] = native["bufferCacheHits"] == lookups
        direct = sum(v for k, v in calls.items() if k.startswith("direct_"))
        if scenario == "add":
            checks.update(direct=direct == native["entries"] == n, slots=storage["slots"] == 0,
                          frames=native["frames"] == storage["frameEntries"] == 0, tickets=native["published"] == 0)
        if scenario in ("frame", "batch"):
            dispatch = n // work.get("width", 1)
            checks.update(dispatch=calls["batch" if scenario == "batch" else "call"] == dispatch,
                          bufferControls=native["copies"] == dispatch and native["entries"] == 3*dispatch)
        if scenario in ("bytes", "mixed"):
            size = work.get("size", 64)
            checks.update(payload=calls["call"] == (2*n if count else n),
                          bufferCount=native["copies"] == (2*n if count else n),
                          finalBytes=native["copyBytes"] >= (size+5)*n if count else native["copyBytes"] == (size+5)*n)
            if count:
                checks["workerDirect"] = direct == n
        if scenario == "pool":
            checks.update(factory=int(final["factory"]) == 1 and native["factory"] == 0,
                          resets=native["reset"] == n, drops=int(final["drop"]) == 1 and native["drop"] == 0,
                          reuse=calls["pool_acquire"] == calls["pool_return"] == n,
                          idle=int(diagnostics[0]["registry"]["poolIdle"]) == 1 and
                               int(diagnostics[0]["registry"]["poolBytes"]) > 0)
        if scenario == "fresh":
            checks.update(fresh=calls["release"] == n and not calls["pool_acquire"])
        if scenario == "native-invoke":
            checks["nativeCallback"] = calls["callback_invoke"] == n
        if scenario == "callback":
            checks["bounce"] = calls["call"] == n
        if scenario == "getter":
            checks["getter"] = calls["call"] + direct == n
        if scenario == "bigint":
            checks["echo"] = calls["call"] + direct == n
        payload = n*work.get("size", 64) if scenario in ("bytes", "mixed", "native-invoke") else 0
        return dict(status="PASS" if all(checks.values()) else "FAIL", checks=checks,
                    storage=dict(storage), ffi=dict(calls), native=native, bufferAccesses=lookups,
                    projectedEntries=free, bufferMisses=lookups-native["bufferCacheHits"] if checks["bufferCache"] else None,
                    copyBytes=dict(inputPayload=payload, inputFrames=storage["frameBytes"],
                                   finalBuffers=native["copyBytes"]),
                    scope="Scoped storage only. Compare component growth and copies in independent artifact review")
    except (ValueError, KeyError, TypeError, IndexError) as error:
        return dict(status="FAIL" if isinstance(error, InvalidResult) or False in checks.values() else "NOT RUN",
                    reason="Incomplete or inconsistent accounting / " + reason(error), checks=checks)


def reason(error):
    if isinstance(error, subprocess.TimeoutExpired):
        return "Process timeout, see command journal"
    if type(error) in (ValueError, InvalidResult, KeyError):
        return str(error)[:200]
    return type(error).__name__


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--stage":
        out = Path(os.environ["W17_EVIDENCE"])
        if sys.argv[2] == "inventory":
            gate = parse((out / "gate.json").read_bytes())
            if not (out / "pairs.json").exists():
                save(out / "pairs.json", {row["id"]: dict(status="NOT RUN", reason=gate["reason"])
                                          for row in frozen()})
            inventory(out)
        else:
            write_gate(out, reason={"rust": "Stable setup incomplete", "driver": "Driver incomplete"}[sys.argv[2]])
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--w16", type=Path, required=True)
    parser.add_argument("--w16-sha256", required=True)
    parser.add_argument("--w16-run-id", required=True)
    args = parser.parse_args()
    try:
        ensure(platform.system() == "Linux" and platform.machine() == "x86_64", "GP requires Linux x64")
        ensure(args.out == Path(os.environ["W17_EVIDENCE"]) and args.work == Path(os.environ["W17_WORK"])
               and args.w16 == Path(os.environ["RUNNER_TEMP"]) / "w16-archived", "Runner paths")
        driver = Driver(args)
        status = driver.measure(args)
    except Exception as error:
        write_gate(args.out, status="FAIL" if isinstance(error, InvalidResult) else "NOT RUN", reason=reason(error))
        raise SystemExit("GP incomplete, see gate.json") from None
    write_gate(args.out, status=status, reason="See pairs.json. Independent archive and growth review required",
               acceptance="NOT RUN")
    if status != "PASS":
        raise SystemExit("GP remains unproven")


if __name__ == "__main__":
    main()
