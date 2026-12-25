#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Prepare exact W16 source lanes and run the ADR's Linux evidence series."""

import argparse
from functools import partial
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
from statistics import median
import subprocess
import tempfile
import time

BASE = "fdf9f0e72dbd093419175793a5f02a4345dd07d1"
TREES = {
    "W15": "092b68e1b0dce5d53cc21e45708bc86b255a6dd1",
    "W15-repeat": "092b68e1b0dce5d53cc21e45708bc86b255a6dd1",
    "W15-probe": "5f581f7fe9d790996d73b673cc3776bc98c14ff0",
    "A": "90a61fa60174eb404d9a61cbbb31160ad32d8fdd",
    "B": "6adaff66ebff26e3cedb9cfc7a1a082fb4c26257",
    "C": "bb68afdb8786b4b0b56a35453c7a12c56bca9276",
    "D": "b8c5bf4002bf0b9bbe9cc5a8fb8aed7fa0da3662",
    "BC": "36c5be2f10730bce3a1d74bc8e5511695279ae1e",
    "ABCD": "587866e2dcab6516ccd5734e2038e06b2a71cbcf",
    "ABD": "425b403a797fabdbc230969690d60701cef2ef19",
}
# Trees after applying the common measurement files. W15-repeat uses the W15 tree.
MEASUREMENT_TREES = {
    "W15": "a20828a730ef62147d8f1a05c4cced908b2adcd8",
    "A": "a749348331d0586378d9594bba8300e11ab32ada",
    "B": "539b744b5f99cfaa20a9193918e18efca9ffc432",
    "C": "022787585c403b34d1babbf993df71b3667a080c",
    "D": "58138673821c1ae257a733215da61d57a00abb82",
    "BC": "4b9368da2009cefa8838f12e45a4769da4bc66ae",
}
PATHS = {
    "A": ("packages/bffi/src/loader/api.ts", "packages/bffi/test/loader.test.ts"),
    "B": (
        "crates/bffi-native/.bffi/api.gen.ts", "crates/bffi/src/build/abi.rs",
        "crates/bffi/src/build/mod.rs", "crates/bffi/src/build/runtime.rs",
        "crates/bffi/tests/build-abi.rs", "packages/bffi/src/codegen/generate.ts",
        "packages/bffi/src/loader/loader.ts", "packages/bffi/src/runtime/buffer.ts",
        "packages/bffi/test/buffer-copy-release.test.ts", "packages/bffi/test/generate.test.ts",
        "packages/native/src/api.gen.ts",
    ),
    "C": (
        "crates/bffi/benches/handles_bench.rs", "crates/bffi/src/core/catalog.rs",
        "crates/bffi/tests/registry-hot-tables.rs",
    ),
    "D": (
        "crates/bffi/benches/wire_bench.rs", "crates/bffi/src/types/wire.rs",
        "packages/bffi/src/runtime/callbacks.ts", "packages/bffi/src/runtime/wire-pool.ts",
        "packages/bffi/src/runtime/wire.ts", "packages/bffi/test/callbacks.test.ts",
        "packages/bffi/test/wire-pool.test.ts",
    ),
}
PROFILE_LANES = ("W15", "A", "B", "C", "D", "BC", "ABCD", "ABD", "W15-repeat")
HANDLES_LANES = ("W15", "C", "B", "BC", "W15-repeat")
WIRE_LANES = ("W15", "D", "ABCD", "W15-repeat")
OWNER_LANES = ("W15", "ABCD", "ABD", "W15-repeat")
B_LANES = ("B", "BC", "ABCD", "ABD")
WORKERS = (1, 2, 4, 8)
ROUNDS = range(1, 5)
TEST = "packages/bffi/test/"
PROFILE = "scripts/profiling/"
FIXTURES = PROFILE + "w16-fixtures/"
RUNNER_FILES = (
    ".github/workflows/bench.yml", PROFILE + "w16.py", PROFILE + "w16.md",
    FIXTURES + "w15-c-counters.patch", FIXTURES + "b-independent-test.patch",
)
HARNESS = (
    PROFILE + "baseline/compare.ts", PROFILE + "baseline/worker.ts",
    PROFILE + "baseline/workloads.ts", PROFILE + "fixture/src/lib.rs",
)
FIXTURE = PROFILE + "fixture/Cargo.toml"
OWNER = TEST + "testdata/runtime-v2/Cargo.toml"
CRITERION = ("--noplot", "--sample-size", "10", "--warm-up-time", "1", "--measurement-time", "2")
ENV = dict(os.environ, CARGO_TERM_COLOR="never", CARGO_INCREMENTAL="0", NO_COLOR="1")
for name in ("CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR", "CARGO_BUILD_TARGET",
             "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "BFFI_CODEGEN_OVERWRITE"):
    ENV.pop(name, None)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(cwd, *args, data=None, env=ENV):
    return subprocess.run(
        ["git", "-C", cwd, *args], input=data, stdout=subprocess.PIPE,
        check=True, timeout=60, env=env,
    ).stdout


def tree(cwd):
    return git(cwd, "write-tree").decode().strip()


def patch(cwd, *args, env=ENV):
    return git(cwd, "diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff",
               "--no-textconv", *args, env=env)


def apply(cwd, data, *options):
    if data:
        git(cwd, "apply", "--index", *options, "-", data=data)


def json_file(path, data):
    path.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n")


def ordered(lanes, round_number):
    return lanes if round_number % 2 else lanes[::-1]


class Runner:
    def __init__(self, repo, out, work, candidate):
        self.repo, self.out, self.work, self.candidate = repo, out, work, candidate
        self.deadline = time.monotonic() + 117 * 60
        self.plan = {}
        self.current = ""
        self.logdir = out / "logs"
        self.logdir.mkdir(parents=True, exist_ok=True)

    def add(self, name, action, needs=()):
        if name in self.plan:
            raise RuntimeError(f"duplicate gate {name}")
        self.plan[name] = [action, needs, "NOT RUN", "pending"]

    def save_gates(self):
        path = self.out / "gates.tsv"
        temporary = path.with_suffix(".tmp")
        with temporary.open("w") as stream:
            stream.write("Gate\tStatus\tDetail\n")
            for name, (_, _, status, detail) in self.plan.items():
                stream.write(f"{name}\t{status}\t{' '.join(detail.split())}\n")
        temporary.replace(path)

    def execute(self):
        self.save_gates()
        for name, gate in self.plan.items():
            action, needs, _, _ = gate
            blocked = [dep for dep in needs if self.plan[dep][2] != "PASS"]
            if blocked:
                gate[3] = "Requires " + ", ".join(blocked)
            elif time.monotonic() >= self.deadline:
                gate[3] = "Runner time budget exhausted"
            elif action is None:
                gate[3] = ("Requires human review of under-load evidence" if name == "C-acceptance"
                           else "Ordinary PR CI or separate platform evidence")
            else:
                self.current = name
                print(f"Running {name}", flush=True)
                gate[3] = "Started; evidence pending"
                self.save_gates()
                try:
                    action()
                except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                    gate[2:] = ["FAIL", str(error)]
                else:
                    gate[2:] = ["PASS", "Completed"]
                print(f"{name} {gate[2]} {gate[3]}", flush=True)
            self.save_gates()
        return any(status == "FAIL" or (action is not None and status == "NOT RUN")
                   for action, _, status, _ in self.plan.values())

    def run(self, lane, args, *, seconds=300, output=None, overrides=None):
        cwd = self.repo if lane is None else self.work / lane
        stderr = self.logdir / (self.current + ".log")
        limit = min(seconds, self.deadline - time.monotonic())
        require(limit > 0, "Runner time budget exhausted")
        env = ENV | (overrides or {})
        with stderr.open("ab") as log:
            log.write((f"\n[{lane or 'checkout'}] {args!r}\n").encode())
            log.flush()
            with output.open("wb") if output else stderr.open("ab") as stdout:
                process = subprocess.Popen(
                    args, cwd=cwd, env=env, stdout=stdout, stderr=log, start_new_session=True,
                )
                try:
                    status = process.wait(timeout=limit)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
                    raise ValueError(f"Timed out after {limit:.0f}s; see {stderr.name}") from None
        require(status == 0, f"Exit {status}; see {stderr.name}")
        return stderr

    def prepare(self):
        head = git(self.repo, "rev-parse", "HEAD").decode().strip()
        source = git(self.repo, "rev-parse", "HEAD^{tree}").decode().strip()
        require(head == self.candidate, "Checkout HEAD differs from the dispatch SHA")
        require(git(self.repo, "rev-parse", BASE + "^{tree}").decode().strip() == TREES["W15"],
                "Pinned W15 tree mismatch")
        git(self.repo, "merge-base", "--is-ancestor", BASE, head)
        self.work.mkdir()
        # Verify the approved candidate separately from the runner files.
        with tempfile.TemporaryDirectory(dir=self.work) as tmp:
            env = ENV | {"GIT_INDEX_FILE": str(Path(tmp) / "index")}
            git(self.repo, "read-tree", head, env=env)
            runner_delta = patch(self.repo, BASE, head, "--", *RUNNER_FILES, env=env)
            git(self.repo, "apply", "--cached", "--reverse", "-", data=runner_delta, env=env)
            approved = git(self.repo, "write-tree", env=env).decode().strip()
        require(approved == TREES["ABCD"], f"Approved W16 source tree mismatch: {approved}")
        meta = {
            "candidateCommit": head, "candidateTree": source, "w15Commit": BASE,
            "approvedCandidateTree": approved, "lanes": {},
            "fixtures": {name: digest((self.repo / name).read_bytes())
                         for name in RUNNER_FILES if name.endswith(".patch")},
        }
        for lane, expected in TREES.items():
            cwd = self.work / lane
            git(self.repo, "worktree", "add", "--quiet", "--detach", str(cwd), BASE)
            if lane in ("ABCD", "ABD"):
                exclude = tuple(":(exclude)" + name for name in PATHS["C"]) if lane == "ABD" else ()
                apply(cwd, patch(self.repo, BASE, approved, "--", ".", *exclude))
            elif lane == "W15-probe":
                apply(cwd, (self.repo / (FIXTURES + "w15-c-counters.patch")).read_bytes(), "--unidiff-zero")
            elif lane not in ("W15", "W15-repeat"):
                paths = tuple(itertools.chain.from_iterable(PATHS[letter] for letter in lane))
                apply(cwd, patch(self.repo, BASE, approved, "--", *paths))
                if lane in ("B", "BC"):
                    apply(cwd, (self.repo / (FIXTURES + "b-independent-test.patch")).read_bytes(), "--unidiff-zero")
            actual = tree(cwd)
            require(actual == expected, f"{lane} source tree {actual} differs from {expected}")
            source_patch = patch(cwd, BASE, actual)
            git(cwd, "diff", "--cached", "--check")
            # Apply only measurement changes. Rust wire/handles controls use the
            # exact same workload files before and after the optimization.
            overlays = []
            if lane in PROFILE_LANES and lane not in ("ABCD", "ABD"):
                overlays.extend(HARNESS)
            if lane in ("W15", "W15-repeat", "B"):
                overlays.append(PATHS["C"][0])
            if lane in ("W15", "W15-repeat"):
                overlays.append(PATHS["D"][0])
            overlay = patch(self.repo, BASE, approved, "--", *overlays) if overlays else b""
            apply(cwd, overlay)
            git(cwd, "diff", "--cached", "--check")
            measurement = tree(cwd)
            measurement_lane = "W15" if lane == "W15-repeat" else lane
            expected_measurement = MEASUREMENT_TREES.get(measurement_lane, expected)
            require(measurement == expected_measurement,
                    f"{lane} measurement tree {measurement} differs from {expected_measurement}")
            meta["lanes"][lane] = {
                "sourceTree": actual, "sourcePatchSha256": digest(source_patch),
                "measurementTree": measurement, "overlaySha256": digest(overlay),
                "overlayPaths": overlays,
            }
            json_file(self.out / "sources.json", meta)

    def host(self):
        require(platform.system() == "Linux" and platform.machine() == "x86_64", "Expected Linux x64")
        for args in (("uname", "-a"), ("lscpu",), ("bun", "--version"), ("bun", "--revision"),
                     ("rustc", "-vV"), ("cargo", "-V"), ("df", "-h", str(self.work))):
            self.run(None, args, seconds=15)
        for args, prefix in ((("bun", "--version"), "1.5.0"), (("rustc", "--version"), "rustc 1.98.0 ")):
            version = subprocess.check_output(args, text=True, timeout=15, env=ENV).strip()
            require(version == prefix or version.startswith(prefix) and prefix.endswith(" "),
                    f"Unexpected version: {version}")
        json_file(self.out / "parameters.json", {
            "rustFlags": ENV.get("RUSTFLAGS"), "cargoEncodedRustFlags": ENV.get("CARGO_ENCODED_RUSTFLAGS"),
            "criterion": CRITERION, "jitWarmup": 2, "jitSamples": 7, "rounds": 4,
            "ownerMode": "owned", "ownerOperationsPerWorker": 100, "workerCounts": WORKERS,
        })

    def build_fixture(self, lane, manifest, target, executable, library, emit):
        self.run(lane, ["cargo", "build", "--locked", "--release", "--manifest-path", manifest,
                        "--target-dir", target, *(("--features", "comparison") if emit else ())],
                 seconds=600)
        root = self.work / lane / target
        metadata = root / "module.json"
        if emit:
            self.run(lane, [str(root / "release" / executable)], seconds=30, output=metadata)
            shutil.copyfile(metadata, self.out / f"{lane}-profile-module.json")
        files = [root / "release" / name for name in (executable, library)]
        if emit:
            files.append(metadata)
        json_file(self.out / (self.current + "-sha256.json"),
                  {file.name: digest(file.read_bytes()) for file in files})

    def bun_tests(self, lane, *paths, env=None):
        log = self.run(lane, ["bun", "test", *(TEST + p for p in paths)], overrides=env)
        text = log.read_text(errors="replace")
        require(re.search(r"(?m)^\s*[1-9]\d*\s+pass\b", text), "Bun ran zero passing tests")
        require(not re.search(r"(?m)^\s*[1-9]\d*\s+skip\b|\(skip\)", text),
                "Bun skipped a required test")

    def rust_test(self, lane, *args):
        log = self.run(lane, ["cargo", "test", "--locked", "-p", "bffi", *args], seconds=600)
        text = log.read_text(errors="replace")
        require(re.search(r"test result: ok\. [1-9]\d* passed", text), "Cargo ran zero passing tests")
        require(not re.search(r"; [1-9]\d* ignored", text), "Cargo ignored a required test")

    def b_compat(self, lane):
        old = self.work / "W15" / "target/release/libbffi_native.so"
        new = self.work / lane / "target/release/libbffi_native.so"
        json_file(self.out / (self.current + "-sha256.json"),
                  {"old": digest(old.read_bytes()), "new": digest(new.read_bytes())})
        self.bun_tests(lane, "buffer-copy-release.test.ts", env={
            "BFFI_W16_B_OLD_BINARY": str(old), "BFFI_W16_B_NEW_BINARY": str(new),
        })

    def generate(self, lane):
        self.run(lane, ["bun", "run", "build:api"], seconds=480)
        self.run(lane, ["bun", "run", "check:generated"])

    def profile(self, lane, mode, counters):
        output = self.out / (self.current + ".json")
        self.run(lane, ["bun", PROFILE + "baseline/compare.ts"], output=output, seconds=200, overrides={
            "BFFI_BUFFER_COPY_RELEASE": str(mode), "BFFI_COMPARE_JIT_ONLY": "1",
            "BFFI_COMPARE_CALLBACK": str(int(not counters)), "BFFI_COMPARE_COUNTERS": str(int(counters)),
        })
        data = json.loads(output.read_text())
        require(data["jitOnly"] and "aotSha256" not in data, "Expected JIT-only evidence")
        runs = data["runs"]
        transport = "copy-release-v1" if mode else "pointer-free"
        require(all(run["bufferTransport"] == transport for run in runs), "Transport mismatch")
        if counters:
            require(len(runs) == 1 and data["series"] == "mechanisms", "Missing counter process")
            mechanism = runs[0]["mechanisms"]
            require(mechanism["genericAdd"] == {
                "calls": 16, "distinctOutSlots": 1 if lane in ("A", "ABCD", "ABD") else 16,
            }, "Unexpected generic out-slot count")
            scratch = mechanism["callbackScratch"]
            require(len(scratch) == 3, "Missing callback sizes")
            for row in scratch:
                before, after = row["before"], row["after"]
                if lane in ("D", "ABCD", "ABD"):
                    if row["payloadBytesPerCall"] <= 4096:
                        require(after["hits"] - before["hits"] >= 3, "Expected callback scratch reuse")
                    require(after["freeBytes"] == sum(after["freeCapacities"]), "Invalid pool accounting")
                else:
                    require(before is None and after is None, "Unexpected callback scratch observer")
        else:
            expected = {(n, loader) for n in range(4) for loader in ("direct", "generated", "generic")}
            require(len(runs) == 12 and {(r["round"], r["loader"]) for r in runs} == expected,
                    "Incomplete JIT timing matrix")
            require((data["warmup"], data["repeats"]) == (2, 7), "Unexpected JIT batch parameters")

    def criterion(self, lane, bench, round_number):
        group = "buffers/" if bench == "handles" else "wire/"
        baseline = f"w16-{bench}-{round_number}"
        target = self.work / lane / "target" / "criterion"
        destination = self.out / self.current
        try:
            self.run(lane, ["cargo", "bench", "--locked", "-p", "bffi", "--bench", bench + "_bench",
                            "--", group, *CRITERION, "--save-baseline", baseline], seconds=420)
        finally:
            if target.exists():
                for estimates in target.rglob(f"{baseline}/estimates.json"):
                    path = estimates.parent.relative_to(target)
                    shutil.copytree(estimates.parent, destination / path, dirs_exist_ok=True)
        require(destination.exists(), "Criterion produced no raw baseline")
        rows = criterion_rows(destination)
        if bench == "handles":
            expected = {f"buffers/{lifecycle}/{method}/{n}" for lifecycle in
                        ("length_pointer_remove", "length_remove") for method in ("registry", "direct")
                        for n in WORKERS}
        else:
            expected = {"wire/encode_value_set", "wire/decode_value_set"} | {
                f"wire/encode_payload/{kind}/{size}" for kind in ("bytes", "str")
                for size in (64, 4096, 1_048_576)
            }
        require(rows.keys() == expected, f"Incomplete {bench} Criterion rows")

    def owner(self, lane, workers):
        output = self.out / (self.current + ".json")
        self.run(lane, ["bun", TEST + "testdata/owner-scale.ts", "owned", str(workers), "100"],
                 output=output, seconds=45)
        data = json.loads(output.read_text())
        require(data["owned"] and data["count"] == workers and data["rounds"] == 100
                and len(data["workers"]) == workers and data["throughput"] > 0
                and math.isfinite(data["throughput"]), "Wrong Worker workload")
        require(len({w["stats"]["generation"] for w in data["workers"]}) == workers
                and all(w["closeMs"] >= 0 for w in data["workers"]),
                "Incomplete close or duplicate generations")

    def register(self):
        add = self.add
        add("source-trees", self.prepare)
        add("host-and-toolchains", self.host, ("source-trees",))
        for lane in PROFILE_LANES:
            add(f"{lane}-dependencies",
                partial(self.run, lane, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]),
                ("host-and-toolchains",))
        for lane in ("W15", "B", "ABCD", "ABD"):
            add(f"{lane}-reference-build",
                partial(self.run, lane, ["cargo", "build", "--locked", "--release", "-p", "bffi-native"],
                        seconds=600), ("host-and-toolchains",))
        for lane in ("A", "ABCD"):
            add(f"{lane}-slot-tests", partial(self.bun_tests, lane, "loader.test.ts"),
                (f"{lane}-dependencies",))
        for lane in ("B", "ABCD", "ABD"):
            add(f"{lane}-old-new-abi", partial(self.b_compat, lane),
                ("W15-reference-build", f"{lane}-reference-build", f"{lane}-dependencies"))
            add(f"{lane}-generation", partial(self.generate, lane),
                (f"{lane}-reference-build", f"{lane}-dependencies"))
            add(f"{lane}-generator-golden", partial(self.bun_tests, lane, "generate.test.ts"),
                (f"{lane}-dependencies",))
        for release in ((), ("--release",)):
            add(f"B-macro-abi-{'release' if release else 'debug'}",
                partial(self.rust_test, "B", *release, "--test", "build-abi"), ("host-and-toolchains",))
        for lane in ("W15-probe", "C", "BC", "ABCD"):
            add(f"{lane}-catalog-reads", partial(
                self.rust_test, lane, "--lib", "registry_buffer_lifecycles_count_catalog_reads"),
                ("host-and-toolchains",))
        add("C-registry-hot-tables", partial(self.rust_test, "C", "--test", "registry-hot-tables"),
            ("host-and-toolchains",))
        for lane in ("D", "ABCD", "ABD"):
            add(f"{lane}-wire-tests", partial(self.bun_tests, lane, "wire-pool.test.ts",
                                             "callbacks.test.ts", "wire.test.ts"),
                (f"{lane}-dependencies",))
        add("D-rust-wire-tests", partial(self.rust_test, "D", "--lib", "wire"), ("host-and-toolchains",))
        for name in ("ordinary-pr-ci", "windows-native", "macos-native", "C-acceptance"):
            add(name, None)

        # Build outside timed rounds. Targets are rooted in their own worktrees.
        for lane in PROFILE_LANES:
            add(f"{lane}-profile-fixture", partial(self.build_fixture, lane, FIXTURE, "target/profile",
                "profile-fixture", "libprofile_fixture.so", True), ("host-and-toolchains",))
        for lane in OWNER_LANES:
            add(f"{lane}-owner-fixture", partial(self.build_fixture, lane, OWNER, "target/runtime-v2",
                "runtime-v2", "libruntime_v2.so", False), ("host-and-toolchains",))
        for bench, lanes in (("handles", HANDLES_LANES), ("wire", WIRE_LANES)):
            for lane in lanes:
                add(f"{lane}-{bench}-build", partial(self.run, lane, [
                    "cargo", "bench", "--locked", "-p", "bffi", "--bench", bench + "_bench", "--no-run",
                ], seconds=600), ("host-and-toolchains",))

        for lane in PROFILE_LANES:
            for mode in (range(2) if lane in B_LANES else (0,)):
                add(f"{lane}-{mode}-mechanisms", partial(self.profile, lane, mode, True),
                    (f"{lane}-profile-fixture", f"{lane}-dependencies"))
        for lane in PROFILE_LANES:
            for mode in (range(2) if lane in B_LANES else (0,)):
                add(f"{lane}-{mode}-timing", partial(self.profile, lane, mode, False),
                    (f"{lane}-profile-fixture", f"{lane}-dependencies"))
        for round_number in ROUNDS:
            for bench, lanes in (("handles", HANDLES_LANES), ("wire", WIRE_LANES)):
                for lane in ordered(lanes, round_number):
                    add(f"{lane}-{bench}-{round_number}", partial(self.criterion, lane, bench, round_number),
                        (f"{lane}-{bench}-build",))
            for lane in ordered(OWNER_LANES, round_number):
                for workers in WORKERS:
                    add(f"{lane}-owner-{round_number}-{workers}",
                        partial(self.owner, lane, workers),
                        (f"{lane}-owner-fixture", f"{lane}-dependencies"))
        add("paired-summary", self.summarize, ("source-trees",))

    def summarize(self):
        # Work from passed gates only; a truncated file cannot become a result.
        def read(gate):
            return json.loads((self.out / (gate + ".json")).read_text())

        profiles, benches, owners = {}, {}, {}
        for name, (_, _, status, _) in self.plan.items():
            if status != "PASS":
                continue
            parts = name.split("-")
            if name.endswith("-timing"):
                lane = name.removesuffix("-timing")
                profiles[lane] = profile_rows(read(name))
            elif len(parts) >= 3 and parts[-1].isdigit() and parts[-2] in ("handles", "wire"):
                lane = "-".join(parts[:-2])
                by_row = benches.setdefault((parts[-2], lane), {})
                for row, value in criterion_rows(self.out / name).items():
                    by_row.setdefault(row, {})[int(parts[-1])] = value
            elif len(parts) >= 4 and parts[-3] == "owner":
                lane = "-".join(parts[:-3])
                owners.setdefault(lane, {}).setdefault(int(parts[-1]), {})[int(parts[-2])] = read(name)
        series = {}
        reference = profiles.get("W15-0", {})
        repeat = profiles.get("W15-repeat-0", {})
        for left, right in (("W15-0", "A-0"), ("W15-0", "B-0"), ("W15-0", "C-0"),
                            ("W15-0", "D-0"), ("W15-0", "ABCD-0"), ("W15-0", "ABD-0"),
                            ("B-0", "BC-0"), ("B-1", "BC-1"), ("ABD-0", "ABCD-0"),
                            *((f"{lane}-0", f"{lane}-1") for lane in B_LANES)):
            series[f"jit/{left}/{right}"] = compare_rows(
                profiles.get(left, {}), profiles.get(right, {}), reference, repeat)
        for bench, pairs in (("handles", (("W15", "C"), ("B", "BC"))),
                             ("wire", (("W15", "D"), ("W15", "ABCD")))):
            for left, right in pairs:
                series[f"{bench}/{left}/{right}"] = compare_rows(
                    *(benches.get((bench, lane), {}) for lane in (left, right, "W15", "W15-repeat")))
        scaling = {}
        for lane, rows in owners.items():
            for workers, by_round in rows.items():
                for r, row in by_round.items():
                    row["scaling"] = (row["throughput"] / rows[1][r]["throughput"]
                                      if r in rows.get(1, {}) else None)
            scaling[lane] = rows
        def owner_rows(lane):
            return {f"workers/{workers}/ops-per-sec": {r: row["throughput"] for r, row in data.items()}
                    for workers, data in owners.get(lane, {}).items()}
        for left, right in (("W15", "ABCD"), ("W15", "ABD"), ("ABD", "ABCD")):
            series[f"owner/{left}/{right}"] = compare_rows(
                *(owner_rows(lane) for lane in (left, right, "W15", "W15-repeat")), higher_is_better=True)
        json_file(self.out / "comparisons.json", {"pairs": series, "ownerScaling": scaling})
        require(all(rows and all(row["status"] == "PASS" for row in rows.values())
                    for rows in series.values()), "Paired observations are incomplete")

    def summary_markdown(self):
        counts = {status: sum(gate[2] == status for gate in self.plan.values())
                  for status in ("PASS", "FAIL", "NOT RUN")}
        text = [
            "# W16 paired evidence", "",
            f"Candidate commit: `{self.candidate}`.",
            f"Execution gates: {counts['PASS']} PASS, {counts['FAIL']} FAIL, {counts['NOT RUN']} NOT RUN.",
            "",
            "C acceptance remains pending review of the isolated Registry and direct HandleTable "
            "load results for W15/C and B/BC. A passing execution gate records completed evidence.",
            "",
            "See gates.tsv, sources.json, and comparisons.json for gate details, provenance, "
            "per-row direction, and individual owner scaling observations.",
            "",
            "JIT percentiles describe seven batches. RSS measures the process. "
            "Capacity observations and ABI counters do not measure allocator movement or Bun-internal copies. "
            "Owner wait times describe ticket delivery. Direct JIT uses the selected buffer transport.",
        ]
        (self.out / "summary.md").write_text("\n".join(text) + "\n")


def criterion_rows(path):
    rows = {}
    for estimates in path.rglob("estimates.json"):
        with (estimates.parent / "benchmark.json").open() as stream:
            row = json.load(stream)["full_id"]
        rows[row] = json.loads(estimates.read_text())["median"]["point_estimate"]
    return rows


def profile_rows(data):
    rows = {}
    for run in data["runs"]:
        loader, round_number = run["loader"], run["round"] + 1
        for name, value in (("factory-ns", run["coldMs"] * 1e6),
                            ("peak-rss-bytes", run["peakRssBytes"])):
            if isinstance(value, (float, int)) and math.isfinite(value) and value > 0:
                rows.setdefault(f"{loader}/{name}", {})[round_number] = value
        for row in run["rows"]:
            samples = row["samples"]
            shape = tuple(samples[0].get(name) for name in ("operations", "bytes", "elements"))
            key = f"{loader}/{row['name']}/{shape}"
            rows.setdefault(key, {})[round_number] = median(
                p["durationMs"] * 1e6 / p["operations"] for p in samples)
    return rows


def compare_rows(left, right, base, repeat, *, higher_is_better=False):
    result = {}
    rounds = set(ROUNDS)
    for key in sorted(left.keys() | right.keys() | base.keys() | repeat.keys()):
        values_by_run = [rows.get(key, {}) for rows in (left, right, base, repeat)]
        if any(values.keys() != rounds or
               not all(math.isfinite(v) and v > 0 for v in values.values()) for values in values_by_run):
            result[key] = {"status": "NOT RUN", "reason": "Missing or invalid paired observations"}
            continue
        a, b, w15, again = [[values[n] for n in ROUNDS] for values in values_by_run]
        paired = [new / old - 1 for old, new in zip(a, b)]
        # Use the largest relative difference between the repeat baselines
        # as a conservative noise threshold for this row and workload.
        noise = max(abs(new / old - 1) for old, new in zip(w15, again))
        change = median(paired)
        consistent = sum(v * change > 0 for v in paired)
        direction = "inconclusive"
        if consistent >= 3 and abs(change) > noise:
            direction = "improvement" if (change > 0) == higher_is_better else "regression"
        result[key] = {"status": "PASS", "direction": direction, "pairedRelativeChanges": paired,
                       "medianRelativeChange": change, "w15RelativeSpread": noise,
                       "left": a, "right": b, "baseline": w15, "baselineRepeat": again}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("worktrees", type=Path)
    parser.add_argument("candidate", help="Exact Git checkout SHA from the dispatch")
    parser.add_argument("--prepare-only", action="store_true", help="Verify source reconstruction without tools")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[2]
    out, work = args.evidence.resolve(), args.worktrees.resolve()
    require(re.fullmatch(r"[a-f0-9]{40}", args.candidate), "Expected a full SHA")
    require(not out.is_relative_to(repo) and not work.is_relative_to(repo)
            and not out.is_relative_to(work) and not work.is_relative_to(out),
            "Use independent evidence and worktree locations outside the checkout")
    runner = Runner(repo, out, work, args.candidate)
    if args.prepare_only:
        runner.add("source-trees", runner.prepare)
    else:
        runner.register()
    try:
        return runner.execute()
    finally:
        runner.summary_markdown()


if __name__ == "__main__":
    raise SystemExit(main())
