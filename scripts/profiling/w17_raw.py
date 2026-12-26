# SPDX-License-Identifier: MIT
"""Read-only checks for the frozen W16 producer. Never run a benchmark."""
import json
import math
from pathlib import Path
import re
import stat
from statistics import median
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import w16
from w16 import digest, require

S = "446b2559dcec74885d673658358a56f740f2d788"
TREE = "34f77d7f265aaad5156661c57ce1da7c161e5d35"
SCRIPT = "3b5d0d6ae24fa2dd99b077d8e7916f8a2032e4e60b099df917d731aa9cf10bba"
# Independently reconstructed with S --prepare-only, including patch/overlay digests.
SOURCES = "ad9ab0be90e506e5ce8d13234256c9c4510ab81f98f3cad535272a2503e81635"
PARAMETERS = dict(rustFlags=None, cargoEncodedRustFlags=None, criterion=list(w16.CRITERION),
                  jitWarmup=2, jitSamples=7, rounds=4, ownerMode="owned",
                  ownerOperationsPerWorker=100, workerCounts=list(w16.WORKERS))
PAYLOADS = [(64, 1024), (4096, 256), (1048576, 4)]


def parse(raw):
    def unique(items):
        require(len(dict(items)) == len(items), "Duplicate JSON key")
        return dict(items)

    def finite(s):
        x = float(s)
        require(math.isfinite(x), "Nonfinite JSON number")
        return x

    return json.loads(raw.decode("utf8"), object_pairs_hook=unique,
                      parse_float=finite, parse_constant=finite)


def exact(actual, expected, label):
    require(json.dumps(actual, sort_keys=True, allow_nan=False) ==
            json.dumps(expected, sort_keys=True, allow_nan=False), label)


def positive(*values, zero=False):
    require(all(type(x) in (int, float) and math.isfinite(x) and
                (x >= 0 if zero else x > 0) for x in values), "Invalid measurement")


def unpack(archive, out, size, sha):
    require(0 < size == archive.stat().st_size <= 512 << 20 and
            digest(archive.read_bytes()) == sha, "Original ZIP size/digest")
    out.mkdir()
    inventory = []
    seen = set()
    with ZipFile(archive) as z:
        require(len(z.filelist) <= 4096 and sum(i.file_size for i in z.filelist) <= 1 << 30,
                "Archive limits")
        for item in z.filelist:
            name = item.orig_filename
            require(re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", name, re.ASCII) and
                    all(not p.endswith(".") for p in name.split("/")) and
                    name == item.filename and name.casefold() not in seen and
                    stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG) and
                    not item.external_attr & 16 and 0 < item.file_size <= 64 << 20,
                    "Unsafe, empty or repeated ZIP member")
            seen.add(name.casefold())
        for item in sorted(z.filelist, key=lambda i: i.filename):
            data = z.read(item)
            path = out / item.filename
            path.parent.mkdir(exist_ok=True, parents=True)
            with path.open("xb") as f:
                f.write(data)
            inventory.append(dict(path=item.filename, size=len(data), sha256=digest(data)))
    return inventory


def gates(out, tmp):
    runner = w16.Runner(None, tmp, None, S)
    runner.register()
    external = set()
    for name, gate in runner.plan.items():
        if gate[0] is None:
            external.add(name)
            gate[3] = ("Requires human review of under-load evidence" if name == "C-acceptance"
                       else "Ordinary PR CI or separate platform evidence")
        else:
            gate[2:] = ["PASS", "Completed"]
    require(len(runner.plan) == 190 and external == {
        "C-acceptance", "ordinary-pr-ci", "macos-native", "windows-native"}, "Gate registry")
    runner.save_gates()
    runner.summary_markdown()
    for name in ("gates.tsv", "summary.md"):
        require((tmp / name).read_bytes() == (out / name).read_bytes(), name)
    return runner


def shapes(direct):
    yield "add", 50000, {}
    for size, count in PAYLOADS:
        yield f"echo.{size}", count, {"bytes": size * count}
    if not direct:
        for size in (64, 4096):
            yield f"reflect.{size}", 128, {"bytes": size * 128}
        yield "callback", 1024, {}
        yield "async.1", 16, {}
        yield "async.8", 16, {}
        yield "stream", 32, {"elements": 2048}
        return
    yield "rust.add", 50000, {}
    yield "generic.args.add", 50000, {}
    for size in (64, 4096):
        for key in ("record.map", "wire.push", "wire.pack", "wire.encode", "wire.decode"):
            yield f"{key}.{size}", 128, {}
        yield f"js.copy.{size}", 128, {"bytes": size * 128}
    yield "wire.i32", 4096, {}
    yield "wire.sequence.4096", 128, {}
    yield "wire.args.i32", 4096, {}
    for size, count in PAYLOADS:
        yield f"invokeCallback.{size}", count, {"bytes": size * count}


def batch(row, transport, name, ops, units):
    require(row["name"] == name and row["bufferTransport"] == transport and
            len(row["samples"]) == len(row["verificationMs"]) == 7, name)
    positive(*row["verificationMs"], zero=True)
    times = []
    for sample in row["samples"]:
        t = sample["durationMs"]
        positive(t)
        exact(sample, dict(durationMs=t, operations=ops, **units), name)
        times.append(t)
    mid = median(times)
    stats = dict(minMs=min(times), maxMs=max(times), medianMs=mid, p90Ms=max(times),
                 p95Ms=max(times), nsPerOperation=mid * 1e6 / ops,
                 operationsPerSecond=ops / (mid / 1000), sampleUnit="batch",
                 sampleCount=7, percentileMethod="nearest-rank")
    for unit, count in units.items():
        stats[unit + "PerSecond"] = count / (mid / 1000)
        if unit == "elements":
            stats["nsPerElement"] = mid * 1e6 / count
    require(stats == row["statistics"], name + " statistics")
    if name.startswith("async."):
        require(len(row["pumpCalls"]) == 7, "Pump counts")
        positive(*row["pumpCalls"], zero=True)
    m = row["memory"]
    for key in ("rss", "heap"):
        a, b = m[key + "BeforeBytes"], m[key + "AfterBytes"]
        positive(a, b)
        require(b - a == m[key + "DeltaBytes"], "Memory delta")


def counters(m, lane, mode):
    exact(m["genericAdd"], dict(calls=16, distinctOutSlots=1 if lane in ("A", "ABCD", "ABD")
                                else 16), "Slots")
    symbols = ["bffi_buffer_length"] + (["bffi_buffer_copy_release_v1"] if mode else
                                        ["bffi_buffer", "bffi_types_free"])
    exact(m["genericEcho"], dict(transport=symbols, resultPayloadBytes=3), "Echo")
    for item, (size, _) in zip(m["callbackScratch"], PAYLOADS, strict=True):
        require(item["payloadBytesPerCall"] == size and item["calls"] == 4, "Callback")
        a, b = item["before"], item["after"]
        if lane in ("D", "ABCD", "ABD"):
            for snap in (a, b):
                positive(snap["hits"], snap["misses"], snap["growths"], *snap["freeCapacities"], zero=True)
                require(snap["closed"] is False and snap["freeBytes"] == sum(snap["freeCapacities"]),
                        "Scratch accounting")
            require(b["hits"] - a["hits"] >= (3 if size <= 4096 else 0), "Scratch reuse")
        else:
            require(a is b is None, "Unexpected scratch")


def profile(data, lane, mode, kind, module, hashes, host):
    timing = kind == "timing"
    require(data["jitOnly"] is True and data["series"] == kind and "aotSha256" not in data and
            type(data["comparisonSchema"]) is int and data["comparisonSchema"] == 1 and
            data["manifestSha256"] == hashes["module.json"] and
            re.fullmatch("[a-f0-9]{64}", data["generatedSha256"]), "Profile header")
    loaders = ["direct", "generated", "generic"]
    order = [(0, "direct")]
    if timing:
        require((data["warmup"], data["repeats"]) == (2, 7), "JIT parameters")
        order = [(i, loader) for i in range(4) for loader in (loaders[::-1] if i % 2 else loaders)]
    transport = "copy-release-v1" if mode else "pointer-free"
    for run, (i, loader) in zip(data["runs"], order, strict=True):
        env = run["environment"]
        exact([run["mode"], run["round"], run["loader"], run["bufferTransport"]],
              ["jit", i, loader, transport], "JIT order")
        require(env["artifactSha256"] == hashes["libprofile_fixture.so"] and
                env["abiVersion"] == module["abiVersion"] and env["exportsHash"] == module["exportsHash"]
                and env["provenance"] and (env["bun"], env["os"], env["arch"]) == ("1.5.0", "linux", "x64"),
                "JIT environment")
        identity = {k: env[k] for k in ("cpu", "logicalCpus", "revision", "release")}
        require(type(identity["logicalCpus"]) is int and identity["logicalCpus"] > 0 and
                all(identity.values()) and host.setdefault("identity", identity) == identity, "Host changed")
        positive(run["coldMs"])
        positive(run["entryMs"], zero=True)
        if timing:
            positive(run["endToEndMs"], run["peakRssBytes"])
            require("mechanisms" not in run, "Mixed phases")
            for row, shape in zip(run["rows"], shapes(loader == "direct"), strict=True):
                batch(row, transport, *shape)
        else:
            require(run["rows"] == [], "Mixed phases")
            counters(run["mechanisms"], lane, mode)
    return data["generatedSha256"]


def owner(data, count):
    require(data["owned"] is True and data["slow"] is False and data["bun"] == "1.5.0" and
            type(data["count"]) is int and data["count"] == len(data["workers"]) == count and
            data["rounds"] == 100 and len({w["stats"]["generation"] for w in data["workers"]}) == count,
            "Owner shape")
    positive(data["wallMs"], data["throughput"], data["rssStart"], data["maxRSS"])
    positive(data["p50"], data["p95"], data["p99"], zero=True)
    require(data["throughput"] == 1600000 * count / data["wallMs"] and
            0 <= data["p50"] <= data["p95"] <= data["p99"], "Owner throughput or waits")
    for w in data["workers"]:
        positive(w["durationMs"])
        positive(w["closeMs"], zero=True)
        s = w["stats"]
        require(re.fullmatch("[1-9][0-9]*", s["generation"]) and s["state"] == "closed"
                and s["outstanding"] == s["undelivered"] == "0" and s["delivered"] == "1680"
                and s["pending"] == s["retiring"] == 0 and int(s["peak"]) <= int(s["limit"]) == 32,
                "Owner close")


def criterion(root, bench, rnd, read):
    expected = ({f"buffers/{life}/{method}/{n}" for life in ("length_pointer_remove", "length_remove")
                 for method in ("registry", "direct") for n in w16.WORKERS} if bench == "handles" else
                {"wire/encode_value_set", "wire/decode_value_set"} |
                {f"wire/encode_payload/{k}/{s}" for k in ("bytes", "str") for s, _ in PAYLOADS})
    for path in root.rglob("benchmark.json"):
        meta = read(path)
        row = meta["full_id"]
        require(row in expected and path.parent.name == f"w16-{bench}-{rnd}" and
                str(path.parent.parent.relative_to(root)) == meta["directory_name"], "Criterion identity")
        expected.remove(row)
        sample = read(path.with_name("sample.json"))
        estimates = read(path.with_name("estimates.json"))
        fences = read(path.with_name("tukey.json"))
        require(len(fences) == 4 and sorted(fences) == fences and
                len(sample["iters"]) == len(sample["times"]) == 10 and
                sample["sampling_mode"] in ("Linear", "Flat"), "Criterion samples")
        positive(*sample["iters"], *sample["times"])
        stride = sample["iters"][0]
        require(int(stride) == stride and sample["iters"] == [
            stride * (n if sample["sampling_mode"] == "Linear" else 1) for n in range(1, 11)
        ], "Criterion iteration schedule")
        values = [t / n for t, n in zip(sample["times"], sample["iters"])]
        for key in ("mean", "median", "std_dev", "median_abs_dev", "slope"):
            est = estimates[key]
            if key == "slope" and sample["sampling_mode"] == "Flat":
                require(est is None, "Flat slope")
                continue
            ci = est["confidence_interval"]
            positive(est["point_estimate"], est["standard_error"], ci["confidence_level"], zero=True)
            require(ci["lower_bound"] <= ci["upper_bound"], "Criterion interval")
        require(math.isclose(median(values), estimates["median"]["point_estimate"], rel_tol=1e-12)
                and math.isclose(sum(values) / 10, estimates["mean"]["point_estimate"], rel_tol=1e-12),
                "Criterion estimates")
    require(not expected, "Missing Criterion rows")


def verify_raw(out, inventory):
    require(digest(Path(w16.__file__).read_bytes()) == SCRIPT and
            digest((out / "sources.json").read_bytes()) == SOURCES, "W16 source reconstruction")
    files = {"sources.json", "summary.md", "gates.tsv"}
    host = {}

    def read(path):
        files.add(path.relative_to(out).as_posix())
        return parse(path.read_bytes())

    def hashes(name, keys):
        data = read(out / (name + "-sha256.json"))
        require(data.keys() == set(keys) and all(re.fullmatch("[a-f0-9]{64}", h)
                                                for h in data.values()), name)
        return data

    exact(read(out / "parameters.json"), PARAMETERS, "Parameters")
    with TemporaryDirectory() as folder:
        tmp = Path(folder)
        runner = gates(out, tmp)
        old = set()
        generated = {}
        for name, (_, _, status, _) in runner.plan.items():
            if status != "PASS" or name in ("source-trees", "paired-summary"):
                continue
            log = f"logs/{name}.log"
            files.add(log)
            commands = (out / log).read_text(errors="replace")
            require(commands.startswith("\n[") and "] " in commands, log)
            if name.endswith("-old-new-abi"):
                abi = hashes(name, ["old", "new"])
                old.add(abi["old"])
                require(abi["old"] != abi["new"], name)
            elif name.endswith("-owner-fixture"):
                hashes(name, ["runtime-v2", "libruntime_v2.so"])
            elif name.endswith(("-timing", "-mechanisms")):
                lane, mode, kind = name.rsplit("-", 2)
                module_path = out / (lane + "-profile-module.json")
                module = read(module_path)
                binary = hashes(lane + "-profile-fixture",
                                ["module.json", "profile-fixture", "libprofile_fixture.so"])
                require(digest(module_path.read_bytes()) == binary["module.json"] and
                        module["module"] == "profile_fixture" and type(module["abiVersion"]) is int
                        and module["abiVersion"] == 1 and
                        module["exportsHash"] and any(f["name"] == "reflect" for f in module["functions"]),
                        "Fixture metadata")
                gen = profile(read(out / (name + ".json")), lane, int(mode), kind, module, binary, host)
                require(generated.setdefault(lane, gen) == gen, "Generated code changed")
            elif "-owner-" in name:
                owner(read(out / (name + ".json")), int(name[-1]))
            elif re.search(r"-(handles|wire)-[1-4]$", name):
                lane, bench, rnd = name.rsplit("-", 2)
                args = ["cargo", "bench", "--locked", "-p", "bffi", "--bench", bench + "_bench",
                        "--", "buffers/" if bench == "handles" else "wire/", *w16.CRITERION,
                        "--save-baseline", f"w16-{bench}-{rnd}"]
                require(commands.startswith(f"\n[{lane}] {args!r}\n"), name)
                criterion(out / name, bench, rnd, read)
        require(len(old) == 1, "W15 ABI binary changed")
        comparisons = read(out / "comparisons.json")
        require(files == {f["path"] for f in inventory}, "Unexpected archive member")
        # Redirect only inputs to the original files. Regenerate results outside the archive.
        for path in out.iterdir():
            if path.name != "comparisons.json" and path.name not in ("gates.tsv", "summary.md", "logs"):
                (tmp / path.name).symlink_to(path.resolve())
        runner.summarize()
        computed = parse((tmp / "comparisons.json").read_bytes())
        require(len(computed["pairs"]) == 20, "Pair registry")
        exact(comparisons, computed, "Recalculated W16 comparisons and owner scaling")
    log = (out / "logs/host-and-toolchains.log").read_text()
    identity = host["identity"]
    require(re.search(r"(?m)^CPU\(s\):\s+" + str(identity["logicalCpus"]) + r"\s*$", log),
            "CPU count")
    for token in ("Linux", "x86_64", "\n1.5.0\n", "rustc 1.98.0 ", "cargo 1.98.0 ",
                  "host: x86_64-unknown-linux-gnu", identity["release"],
                  identity["cpu"].strip()):
        require(token in log, "Host/toolchain mismatch")
    revision = re.search(r"(?m)^1\.5\.0\+([a-f0-9]{7,40})$", log)
    require(revision and identity["revision"].startswith(revision[1]), "Bun revision")
    return identity | {"versions": [line for line in log.splitlines()
                                    if line.startswith(("1.5.0", "rustc ", "cargo ", "commit-hash:"))]}
