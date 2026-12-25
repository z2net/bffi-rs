#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""One read-only Linux x64 GP route for W17. Importing this module never measures."""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
from statistics import median
import subprocess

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
    path.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def interval(ratios):
    ensure(len(ratios) == BLOCKS and all(math.isfinite(x) and x > 0 for x in ratios),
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
    if (len(samples) < 10000 or len(overhead) != len(samples)
            or series.get("unit") != "ns" or series.get("clock") != "process.hrtime.bigint"
            or any(not isinstance(x, (int, float)) or not math.isfinite(x) or x < 0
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
        ensure(len(rows) == BLOCKS, "Missing paired blocks")
        time_ratios, rss_ratios = [], []
        for i, row in enumerate(rows):
            order = ["A", "B"] if i % 2 == 0 else ["B", "A"]
            ensure(row["order"] == order and row["block"] == i, "Block ordering mismatch")
            a, b = (row[k] for k in ("A", "B"))
            for sample, sha in ((a, left_sha), (b, candidate_sha)):
                ensure(sample["manifestSha256"] == manifest_sha and sample["sha"] == sha,
                       "Missing or mismatched sample provenance")
                ensure(len(sample["samples"]) == BATCHES and sample["peakRssKiB"] > 0,
                       "Missing batch or RSS")
                for batch in sample["samples"]:
                    ensure(batch["ns"] > 0 and batch["ops"] > 0, "Invalid wall time or operations")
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
    except (KeyError, TypeError, ValueError, ZeroDivisionError) as error:
        return {"status": "NOT RUN", "reason": str(error)}
    stable = all(2 - limit <= aa[key]["lower"] <= aa[key]["upper"] <= limit
                 for key, limit in (("time", TIME_BUDGET), ("peakRss", RSS_BUDGET)))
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
    sources = path / "sources.json"
    compare = path / "comparisons.json"
    gates = path / "gates.tsv"
    ensure(run_id.isdecimal() and int(run_id) > 0 and all(p.is_file() for p in (sources, compare, gates)),
           "Archived W16 paired evidence is missing")
    ensure(digest(compare) == evidence_sha, "W16 comparisons checksum differs")
    metadata = json.loads(sources.read_text())
    ensure((metadata["candidateCommit"], metadata["candidateTree"]) == (BASE, BASE_TREE),
           "W16 archive was collected from another source")
    results = json.loads(compare.read_text())["pairs"]
    ensure(results and all(rows and all(o["status"] == "PASS" for o in rows.values())
                           for rows in results.values()), "W16 paired observations are incomplete")
    entries = [line.split("\t") for line in gates.read_text().splitlines()[1:] if line.strip()]
    ensure(entries and all(len(row) >= 2 and row[1] == "PASS" for row in entries),
           "W16 execution gates are incomplete")
    return {"runId": run_id, "sha": BASE, "tree": BASE_TREE,
            "artifacts": {p.name: digest(p) for p in (sources, compare, gates)}}


class Driver:
    def __init__(self, args):
        self.root = Path.cwd()
        self.out = args.out.resolve()
        self.work = args.work.resolve()
        self.out.mkdir(parents=True, exist_ok=True)
        self.work.mkdir(parents=True, exist_ok=True)
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("CARGO_TARGET_", "CARGO_BUILD_", "BFFI_"))
                    and key not in ("RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS")}
        self.env.update(CARGO_INCREMENTAL="0", NO_COLOR="1")
        self.affinity = sorted(os.sched_getaffinity(0))[:8]
        ensure(len(self.affinity) >= 2, "A multi-CPU Linux runner is required")
        os.sched_setaffinity(0, self.affinity)

    def run(self, cwd, args, *, timeout=600, log=None):
        result = subprocess.run(args, cwd=cwd, env=self.env, capture_output=True, text=True,
                                timeout=timeout, check=False)
        if log:
            log.write_text(json.dumps({"command": args, "cwd": str(cwd), "exit": result.returncode,
                                       "stderr": result.stderr}) + "\n" + result.stdout)
        ensure(result.returncode == 0, f"{args[0]} returned {result.returncode}: {result.stderr[-4000:]}")
        return result.stdout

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
                          str(descriptor), "-o", str(generated), "--runtime", str(runtime), *options])
        files = {"runtime": str(runtime), "descriptor": str(descriptor),
                 "library": str(library), "generated": str(generated)}
        if kind == "full-1":
            files["observer"] = str(source / "packages/bffi/test/full-resources.native.ts")
        return {"files": files, "flags": cmd,
                "lockfiles": {str(p): digest(source / p) for p in (Path(lock).with_name("Cargo.lock"),
                                                                  "Cargo.lock", "bun.lock")},
                "sha256": {**{k: digest(Path(p)) for k, p in files.items()}, "emitter": digest(emitter)}}

    def sample(self, variant, artifact, phase, identity, manifest_sha, log):
        lane, work = variant["lane"], variant["work"]
        timing = log.with_suffix(".rss")
        config = {**artifact["files"], **lane}
        output = self.run(self.root, [
            "/usr/bin/time", "-f", "%M", "-o", str(timing), "bun", "--no-install",
            DRIVER, json.dumps(config), json.dumps({**work, "phase": phase}),
        ], timeout=180, log=log)
        evidence = json.loads(output)
        rss = int(timing.read_text().strip())
        ensure(rss > 0, "Missing fresh process peak RSS")
        for row in evidence["samples"]:
            ensure(row["ops"] == work["operations"] and row["ns"] > 0, "Invalid measured batch")
            row["nsPerOp"] = row["ns"] / row["ops"]
            row["opsPerSec"] = row["ops"] * 1e9 / row["ns"]
        return {**evidence, **identity, "manifestSha256": manifest_sha, "peakRssKiB": rss}

    def measure(self, args):
        head = self.rev(self.root, "HEAD")
        ensure(HEX.fullmatch(head) and head == args.candidate and head != BASE, "Unexpected candidate SHA")
        ensure(self.rev(self.root, BASE + "^{tree}") == BASE_TREE, "W16 tree mismatch")
        ensure(not self.run(self.root, ["git", "status", "--porcelain"]), "Candidate checkout is dirty")
        provenance = verify_w16(args.w16, args.w16_sha256, args.w16_run_id)
        toolchain = self.run(self.root, ["rustc", "+stable", "-vV"]).strip()
        stable = re.search(r"^release: (\d+\.\d+\.\d+)$", toolchain, re.MULTILINE)
        ensure(stable and "host: x86_64-unknown-linux-gnu" in toolchain, "Expected common exact GNU Rust stable")
        # Use the resolved stable toolchain through its installed alias for both
        # builds and record the exact version and commit as part of the input.
        ensure(self.run(self.root, ["bun", "--version"]).strip() == "1.5.0", "Unexpected Bun version")
        base_path = self.work / "w16"
        self.run(self.root, ["git", "worktree", "add", "--detach", str(base_path), BASE])
        self.env["RUSTUP_TOOLCHAIN"] = "stable"
        sources = {"W16": base_path, "W17": self.root}
        ids = {key: {"sha": self.rev(path, "HEAD"), "tree": self.rev(path, "HEAD^{tree}")}
               for key, path in sources.items()}
        plan = scenarios()
        planned_input = self.out / "planned-input.json"
        save(planned_input, {"schema": 1, "inputs": ids, "rows": plan,
                             "warmups": 2, "blocks": BLOCKS, "batches": BATCHES})
        for source in sources.values():
            self.run(source, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"])
        builds = {(checkout, kind): self.build(checkout, kind, sources[checkout], "stable")
                  for checkout, kind in (("W16", "v1"), ("W16", "v1-scalar"), ("W17", "v1"), ("W17", "v1-scalar"), ("W17", "full-1"))}
        governors = {}
        for cpu in self.affinity:
            file = Path(f"/sys/devices/system/cpu/cpu{cpu}/cpufreq/scaling_governor")
            governors[str(cpu)] = file.read_text().strip() if file.exists() else None
        manifest = {"schema": 1, "inputs": ids, "previousW16Evidence": provenance, "plannedInputSha256": digest(planned_input), "rows": plan,
                    "builds": {"/".join(key): value for key, value in builds.items()},
                    "host": {"cpuAffinity": self.affinity, "governors": governors, "kernel": platform.release(),
                             "image": os.getenv("ImageOS"), "imageVersion": os.getenv("ImageVersion"),
                             "cpuModel": next((line.split(":", 1)[1].strip() for line in
                                               Path("/proc/cpuinfo").read_text().splitlines()
                                               if line.startswith("model name")), None),
                             "rustc": toolchain, "cargo": self.run(self.root, ["cargo", "+stable", "-V"]).strip(),
                             "bun": "1.5.0", "bunRevision": self.run(self.root, ["bun", "--revision"]).strip(),
                             "jit": "standard", "target": "x86_64-unknown-linux-gnu"},
                    "driverSha256": {p: digest(self.root / p) for p in (DRIVER, "scripts/profiling/w17.py", "scripts/profiling/w17-legacy.rs")},
                    "repetitions": {"warmup": 2, "blocks": BLOCKS, "batches": BATCHES},
                    "seed": {"bytesMultiplier": 31, "bytesOffset": 1}, "runId": os.getenv("GITHUB_RUN_ID")}
        manifest_path = self.out / "manifest.json"
        save(manifest_path, manifest)
        manifest_sha = digest(manifest_path)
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
                        for key in order:
                            block[key] = take(left if key == "A" else second, "timing", f"{pair}-{i}-{key}")
                        observations[pair].append(block)
                        save(folder / "raw.json", observations)
                answer = read_pair(observations["AB"], observations["AA"], manifest_sha,
                                   ids[left["checkout"]]["sha"], ids[right["checkout"]]["sha"],
                                   advantage=row["advantage"])
                accounting = {key: take(v, "accounting", "accounting-" + key)
                              for key, v in (("A", left), ("B", right))}
                save(folder / "accounting.json", accounting)
                answer["latency"] = {}
                for key, variant in (("A", left), ("B", right)):
                    work = variant["work"]
                    series = (take(variant, "latency", "latency-" + key)["latency"]
                              if work["operations"] >= 10000 and not work.get("workers") and work["scenario"] != "batch"
                              else None)
                    answer["latency"][key] = latency(series)
                    if series:
                        save(folder / ("latency-" + key + ".json"), series)
                answer["accounting"] = assess_accounting(right, accounting["B"])
                answer["timePairStatus"] = answer["status"]
                if answer["accounting"]["status"] != "PASS" and answer["status"] != "FAIL":
                    answer["status"] = answer["accounting"]["status"]
                reports[row_id] = answer
            except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired) as error:
                reports[row_id] = {"status": "NOT RUN", "reason": str(error)}
            save(report_file, reports)
        return ("FAIL" if any(row["status"] == "FAIL" for row in reports.values()) else
                "PASS" if all(row["status"] == "PASS" for row in reports.values()) else "NOT RUN")


def assess_accounting(variant, evidence):
    work = variant["work"]
    if work.get("workers"):
        samples = evidence.get("samples", [])
        if (len(samples) != 1 or "counters" not in samples[0] or evidence.get("credits") is None
                or any(not worker.get("jsRuntimeStorage") for worker in samples[0]["workers"])):
            return {"status": "NOT RUN", "reason": "Missing aggregate native or per-Worker JS accounting"}
        checks = {"creditCleanup": evidence["credits"] == 0,
                  "allWorkers": len(samples[0]["workers"]) == work["workers"]}
        return {"status": "PASS" if all(checks.values()) else "FAIL", "checks": checks}
    counters = evidence.get("accounting", {}).get("counters")
    cleanup = evidence.get("cleanup")
    if not counters or not cleanup:
        return {"status": "NOT RUN", "reason": "Missing scoped runtime accounting or close evidence"}
    scenario, ops = work["scenario"], work["operations"]
    storage = evidence["accounting"].get("jsRuntimeStorage")
    if storage is None:
        return {"status": "NOT RUN", "reason": "Missing JS FFI transport observations"}
    checks = {"creditCleanup": cleanup["credits"] == 0}
    if scenario == "add":
        checks.update(directEntries=counters["entries"] == ops, newFrames=counters["frames"] == 0,
                      transientTickets=counters["published"] == 0, newJsSlots=storage["slots"] == 0)
    if scenario == "batch":
        checks.update(batchDispatch=counters["entries"] == ops // work["width"])
    if scenario == "pool":
        checks.update(factory=cleanup["factory"] == 1 and counters["factory"] == 0,
                      resets=counters["reset"] == ops, drops=cleanup["drops"] == 1)
    if scenario == "bytes":
        checks.update(copyOnce=counters["copies"] == counters["releases"] == storage["resultCopies"] == ops)
    if not all(checks.values()):
        return {"status": "FAIL", "checks": checks}
    return {"status": "PASS", "checks": checks}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--w16", type=Path, required=True)
    parser.add_argument("--w16-sha256", required=True)
    parser.add_argument("--w16-run-id", required=True)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    try:
        ensure(platform.system() == "Linux" and platform.machine() == "x86_64", "GP requires Linux x64")
        ensure(os.getenv("GITHUB_EVENT_NAME") == "push" and os.getenv("GITHUB_REPOSITORY") == "z2net/bffi-rs"
               and os.getenv("GITHUB_REF") == "refs/heads/review/w17-rc1"
               and os.getenv("GITHUB_SHA") == args.candidate, "Expected approved isolated W17 workflow push")
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        ensure(event.get("deleted") is False and event.get("after") == args.candidate, "Invalid push candidate")
        status = Driver(args).measure(args)
    except (ValueError, KeyError, OSError, subprocess.TimeoutExpired) as error:
        save(args.out / "gate.json", {"status": "NOT RUN", "reason": str(error), "sha": args.candidate})
        raise SystemExit(str(error)) from error
    save(args.out / "gate.json", {"status": status, "sha": args.candidate,
                                "reason": None if status == "PASS" else "See pairs.json"})
    if status != "PASS":
        raise SystemExit("GP remains unproven")
