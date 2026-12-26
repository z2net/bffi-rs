# SPDX-License-Identifier: MIT
"""SYNTHETIC NONMEASUREMENT. No network, dispatch, build or acceptance."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import w16
import w17
import w17_evidence as e
import w17_raw as raw

FAKE = "a" * 64
AT = "2001-01-01T00:00:00Z"
OK = dict(status="completed", conclusion="success")
RID = 51867542963


def put(path, data):
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(json.dumps(data))


def fake_row(name, n, units):
    stats = dict(minMs=1, maxMs=1, medianMs=1, p90Ms=1, p95Ms=1,
                 nsPerOperation=1e6 / n, operationsPerSecond=n / .001, sampleUnit="batch",
                 sampleCount=7, percentileMethod="nearest-rank")
    for unit, count in units.items():
        stats[unit + "PerSecond"] = count / .001
        if unit == "elements":
            stats["nsPerElement"] = 1e6 / count
    memory = {k + when + "Bytes": int(when != "Delta")
              for k in ("rss", "heap") for when in ("Before", "After", "Delta")}
    return dict(name=name, samples=[dict(durationMs=1, operations=n, **units)] * 7,
                verificationMs=[1] * 7, memory=memory, statistics=stats,
                **({"pumpCalls": [1] * 7} if name.startswith("async.") else {}))


def fake_jit(out, name):
    lane, mode, phase = name.rsplit("-", 2)
    timing = phase == "timing"
    mod = out / (lane + "-profile-module.json")
    put(mod, dict(module="profile_fixture", functions=[dict(name="reflect")],
                  abiVersion=1, exportsHash="synthetic"))
    put(out / (lane + "-profile-fixture-sha256.json"),
        {"module.json": e.sha(mod), "profile-fixture": FAKE, "libprofile_fixture.so": FAKE})
    env = dict(cpu="Synthetic", logicalCpus=1, revision="abcdef1234", release="synthetic",
               bun="1.5.0", arch="x64", os="linux", artifactSha256=FAKE, abiVersion=1,
               exportsHash="synthetic", provenance={"synthetic": True})
    transport = "pointer-free" if mode == "0" else "copy-release-v1"
    runs = []
    loaders = ["direct", "generated", "generic"] if timing else ["direct"]
    for i in range(4 if timing else 1):
        for loader in (loaders if i % 2 == 0 else loaders[::-1]):
            run = dict(environment=env, loader=loader, mode="jit", round=i, entryMs=1, coldMs=1,
                       bufferTransport=transport, rows=[])
            if timing:
                run.update(peakRssBytes=1, endToEndMs=1)
                for args in raw.shapes(loader == "direct"):
                    run["rows"].append(dict(bufferTransport=transport, **fake_row(*args)))
            else:
                symbols = ["bffi_buffer_length"] + (["bffi_buffer", "bffi_types_free"] if mode == "0"
                                                   else ["bffi_buffer_copy_release_v1"])
                scratch = []
                for size in (64, 4096, 1048576):
                    a = b = None
                    if lane in ("D", "ABCD", "ABD"):
                        a = dict(hits=0, misses=0, growths=0, freeCapacities=[], freeBytes=0, closed=False)
                        b = dict(a, hits=3)
                    scratch.append(dict(payloadBytesPerCall=size, calls=4, before=a, after=b))
                slots = 1 if lane in ("A", "ABCD", "ABD") else 16
                run["mechanisms"] = dict(genericAdd=dict(calls=16, distinctOutSlots=slots),
                                         genericEcho=dict(transport=symbols, resultPayloadBytes=3),
                                         callbackScratch=scratch)
            runs.append(run)
    put(out / (name + ".json"), dict(runs=runs, jitOnly=True, comparisonSchema=1, series=phase,
                                     manifestSha256=e.sha(mod), generatedSha256=FAKE,
                                     **(dict(warmup=2, repeats=7) if timing else {})))


def fake_criterion(out, name):
    lane, bench, rnd = name.rsplit("-", 2)
    handles = bench == "handles"
    rows = ([f"buffers/{a}/{b}/{n}" for a in ("length_pointer_remove", "length_remove")
             for b in ("direct", "registry") for n in (1, 2, 4, 8)] if handles else
            ["wire/encode_value_set", "wire/decode_value_set"] +
            [f"wire/encode_payload/{k}/{n}" for n in (64, 4096, 1048576) for k in ("str", "bytes")])
    for row in rows:
        path = out / name / row / f"w16-{bench}-{rnd}"
        put(path / "benchmark.json", dict(full_id=row, directory_name=row))
        put(path / "sample.json", dict(iters=[1] * 10, times=[1] * 10, sampling_mode="Flat"))
        put(path / "tukey.json", [1] * 4)
        estimate = dict(point_estimate=1, standard_error=0,
                        confidence_interval=dict(lower_bound=1, upper_bound=1, confidence_level=.95))
        put(path / "estimates.json", dict(mean=estimate, median=estimate, std_dev=estimate,
                                          median_abs_dev=estimate, slope=None))
    args = ["cargo", "bench", "--locked", "-p", "bffi", "--bench", bench + "_bench", "--",
            "buffers/" if handles else "wire/", *w16.CRITERION, "--save-baseline", f"w16-{bench}-{rnd}"]
    return f"\n[{lane}] {args!r}\n"


def synthetic(out):
    runner = w16.Runner(None, out, None, raw.S)
    runner.register()
    for name, gate in runner.plan.items():
        if gate[0] is None:
            gate[3] = ("Requires human review of under-load evidence" if name == "C-acceptance"
                       else "Ordinary PR CI or separate platform evidence")
            continue
        gate[2:] = ["PASS", "Completed"]
        if name in ("source-trees", "paired-summary"):
            continue
        log = "\n[synthetic] nonmeasurement\n"
        if name == "host-and-toolchains":
            log += ("Linux x86_64 Synthetic synthetic\nCPU(s): 1\n1.5.0\n1.5.0+abcdef1234\n"
                    "rustc 1.98.0 synthetic\ncargo 1.98.0 synthetic\nhost: x86_64-unknown-linux-gnu\n")
        elif name.endswith("-old-new-abi"):
            put(out / (name + "-sha256.json"), dict(old=FAKE, new="b" * 64))
        elif name.endswith("-owner-fixture"):
            put(out / (name + "-sha256.json"), {"runtime-v2": FAKE, "libruntime_v2.so": FAKE})
        elif name.endswith(("-mechanisms", "-timing")):
            fake_jit(out, name)
        elif "-owner-" in name:
            n = int(name[-1])
            stats = dict(state="closed", outstanding="0", undelivered="0", delivered="1680",
                         pending=0, retiring=0, peak="16", limit="32")
            workers = [dict(durationMs=1, closeMs=0, stats=dict(stats, generation=str(i + 1)))
                       for i in range(n)]
            put(out / (name + ".json"), dict(count=n, workers=workers, rounds=100, owned=True,
                                            bun="1.5.0", slow=False, wallMs=1, rssStart=1, maxRSS=1,
                                            p50=1, p95=1, p99=1, throughput=1600000 * n))
        elif name[-1].isdigit() and ("-wire-" in name or "-handles-" in name):
            log = fake_criterion(out, name)
        (out / "logs" / (name + ".log")).write_text(log)
    put(out / "parameters.json", raw.PARAMETERS)
    put(out / "sources.json", {"synthetic": True})
    runner.save_gates()
    runner.summary_markdown()
    runner.summarize()
    return [dict(path=str(p.relative_to(out))) for p in out.rglob("*") if p.is_file()]


class Verification(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)

    def test_complete_and_corrupt(self):
        out = self.path / "synthetic"
        files = synthetic(out)
        with self.assertRaises(ValueError):
            raw.verify_raw(out, files)
        with patch.object(raw, "SOURCES", e.sha(out / "sources.json")):
            raw.verify_raw(out, files)
            for name, change in [
                ("comparisons", lambda d: d["pairs"].pop("owner/W15/ABD")),
                ("comparisons", lambda d: d["ownerScaling"]["ABD"]["1"]["1"].update(scaling=2)),
                ("comparisons", lambda d: next(iter(d["pairs"]["handles/W15/C"].values()))
                 ["pairedRelativeChanges"].pop()),
                ("W15-0-timing", lambda d: d["runs"].pop()),
                ("A-0-timing", lambda d: d["runs"][0]["rows"][0]["samples"].pop()),
                ("B-1-mechanisms", lambda d: d["runs"][0]["mechanisms"]["callbackScratch"].pop()),
                ("ABD-owner-1-2", lambda d: d["workers"][1]["stats"].update(generation="1")),
                ("W15-wire-1/wire/encode_value_set/w16-wire-1/sample", lambda d: d["iters"].pop()),
                ("C-profile-fixture-sha256", lambda d: d.update({"module.json": FAKE})),
            ]:
                path = out / (name + ".json")
                original = path.read_bytes()
                data = raw.parse(original)
                change(data)
                put(path, data)
                with self.subTest(name=name), self.assertRaises(ValueError):
                    raw.verify_raw(out, files)
                path.write_bytes(original)
            with self.assertRaises(ValueError):
                raw.verify_raw(out, files + [dict(path="extra")])
        path = out / "gates.tsv"
        lines = path.read_text().splitlines(keepends=True)
        for change in (lines[:-1], lines + lines[1:2],
                       [s.replace("NOT RUN", "PASS") for s in lines],
                       [s.replace("human review", "approval") for s in lines]):
            path.write_text("".join(change))
            with self.assertRaises(ValueError):
                raw.gates(out, self.path)

    def test_zip(self):
        z = self.path / "original.zip"
        for i, names in enumerate([["../escape"], ["/absolute"], ["x", "X"], ["a\\b"], ["file"]]):
            with ZipFile(z, "w") as f:
                for name in names:
                    f.writestr(name, b"synthetic")
            with self.assertRaises(ValueError):
                raw.unpack(z, self.path / "never", z.stat().st_size, FAKE)
            args = z, self.path / str(i), z.stat().st_size, e.sha(z)
            if i == 4:
                self.assertEqual(raw.unpack(*args)[0]["path"], "file")
            else:
                with self.assertRaises(ValueError):
                    raw.unpack(*args)

    def test_json(self):
        for bad in (b'{"x":1,"x":2}', b'NaN', b'1e900'):
            with self.assertRaises(ValueError):
                raw.parse(bad)

    def test_routes(self):
        for route, (branch, head, _, _) in e.ROUTES.items():
            repo = dict(id=e.REPO_ID, full_name=e.REPO)
            run = dict(**OK, id=RID, run_attempt=1, event=route, head_sha=head, head_branch=branch,
                       workflow_id=357973732, path=e.WORKFLOW, html_url=f"{e.URL}/actions/runs/{RID}",
                       repository=repo, head_repository=repo)
            e.run_check(run, RID, route, branch, head)
            for bad in (dict(id=1), dict(run_attempt=2), dict(head_sha=e.MERGE), dict(conclusion="skipped")):
                with self.assertRaises(ValueError):
                    e.run_check(run | bad, RID, route, branch, head)
        with self.assertRaises(ValueError):
            e.pinned(str(RID), "1", FAKE)

    def test_decisions(self):
        origin = dict(runId=RID, completed=AT, snapshots={f"{j}.log": FAKE for j in e.EXTERNAL.values()},
                      comparisonsSha256=FAKE, artifact=dict(id=17, digest="sha256:" + FAKE))
        receipt = dict(runId=RID, artifactId=17, owner="synthetic", decision="ACCEPT C", source="synthetic", at=AT,
                       originSha256=FAKE, comparisonsSha256=FAKE, artifactDigest="sha256:" + FAKE,
                       sha=e.S, tree=e.TREE, review={k: "synthetic" for k in (
                           "W15/C", "B/BC", "registry/direct", "catalogReads", "ABD/ABCD",
                           "regressions", "memory")})
        put(self.path / "owner.json", receipt)
        common = dict(status="PASS", responsible="synthetic", basis="synthetic", at=AT,
                      originSha256=FAKE, tree=e.TREE)
        records = [dict(common, name=k, sha=e.MERGE, sourceSha256=FAKE,
                        source=f"{e.URL}/actions/runs/{e.CI}/job/{j}") for k, j in e.EXTERNAL.items()]
        records.append(dict(common, name="C-acceptance", sha=e.S, source="synthetic",
                            sourceSha256=e.sha(self.path / "owner.json")))
        def save(rows):
            put(self.path / "decisions.json", dict(schema=1, originSha256=FAKE, records=rows))

        with patch.multiple(e, OWNER="synthetic", C_SOURCE="synthetic", C_AT=AT,
                            PUBLIC_OWNER_SHA256=e.sha(self.path / "owner.json")):
            save(records)
            e.decisions(self.path, origin, FAKE)
            for bad in (records[:-1], records + records[:1], records[1:] + records[1:2],
                        records[:-1] + [records[-1] | dict(status="NOT RUN")],
                        [records[0] | dict(sha=e.T)] + records[1:]):
                save(bad)
                with self.assertRaises(ValueError):
                    e.decisions(self.path, origin, FAKE)
            for change in (dict(decision="pending"), dict(at="2002-01-01T00:00:00Z"),
                           dict(extra=True), dict(runId=2), dict(artifactId=1), dict(source="other"),
                           dict(review=receipt["review"] | dict(extra="extra")), dict(review={}),
                           dict(comparisonsSha256=receipt["artifactDigest"])):
                put(self.path / "owner.json", receipt | change)
                new_hash = e.sha(self.path / "owner.json")
                save(records[:-1] + [records[-1] | dict(sourceSha256=new_hash,
                     source=change.get("source", "synthetic"), at=change.get("at", AT))])
                with patch.object(e, "PUBLIC_OWNER_SHA256", new_hash), self.assertRaises(ValueError):
                    e.decisions(self.path, origin, FAKE)
            put(self.path / "owner.json", receipt)
            save(records)
            with patch.object(e, "PUBLIC_OWNER_SHA256", FAKE), self.assertRaises(ValueError):
                e.decisions(self.path, origin, FAKE)

    def test_gp_push(self):
        q = "1" * 40
        env = dict(GITHUB_EVENT_NAME="push", GITHUB_REPOSITORY=e.REPO, GITHUB_REPOSITORY_ID=str(e.REPO_ID),
                   GITHUB_REF_TYPE="branch", GITHUB_REF=e.REF, GITHUB_RUN_ATTEMPT="1", GITHUB_WORKFLOW_SHA=q,
                   GITHUB_WORKFLOW_REF=f"{e.REPO}/{e.WORKFLOW}@{e.REF}", RUNNER_ENVIRONMENT="github-hosted",
                   RUNNER_OS="Linux", RUNNER_ARCH="X64", ImageOS="ubuntu24", GITHUB_SHA=q, GITHUB_RUN_ID="2",
                   W16_RUN_ID=e.INPUTS[0], W16_ATTEMPT="1", W16_SHA256=e.INPUTS[2])
        event = dict(ref=e.REF, deleted=False, created=False, forced=False, before=e.S, after=q,
                     repository=dict(id=e.REPO_ID, full_name=e.REPO))
        self.assertEqual(e.push(env, event), q)
        for key in event:
            with self.subTest(key=key), self.assertRaises((ValueError, KeyError)):
                e.push(env, {k: v for k, v in event.items() if k != key})
        for key in env:
            with self.subTest(key=key), self.assertRaises((ValueError, KeyError)):
                e.push(env | {key: ""}, event)
        for key in ("created", "forced", "deleted"):
            for value in (True, 0, "false", None):
                with self.assertRaises(ValueError):
                    e.push(env, event | {key: value})
        for change in (dict(before=e.G), dict(after=e.S), dict(ref=e.REF.upper()),
                       dict(repository=dict(id=e.REPO_ID, full_name=e.REPO.upper()))):
            with self.assertRaises(ValueError):
                e.push(env, event | change)
        for change in (dict(GITHUB_WORKFLOW_SHA=e.G), dict(GITHUB_RUN_ATTEMPT="2"),
                       dict(GITHUB_WORKFLOW_REF=e.REF), dict(W16_ATTEMPT="01")):
            with self.assertRaises(ValueError):
                e.push(env | change, event)
        tree = "2" * 40
        commit = dict(sha=q, parents=[dict(sha=e.G)], tree=dict(sha=tree),
                      message="ci: collect isolated W17 GP evidence\n\nGP-Tree: " + tree)
        e.commit_check(commit, q, tree)
        for change in (dict(sha=e.G), dict(tree=dict(sha=q)), dict(parents=[dict(sha=e.S)]),
                       dict(message=commit["message"] + "\nGP-Tree: " + tree)):
            with self.assertRaises(ValueError):
                e.commit_check(commit | change, q, tree)

    def test_gp_pairs(self):
        plan = w17.frozen()
        self.assertEqual(len({x["id"] for x in plan}), 27)
        self.assertEqual([x["id"] for x in plan if x["advantage"]], ["direct-frame", "batch-32-loop", "pool-fresh"])
        self.assertEqual(sum(v["work"]["operations"] >= 10000 and v["work"]["scenario"] != "batch"
                             for row in plan for v in (row["base"], row["candidate"])), 25)
        def leaf(ns, rss):
            return dict(sha=e.S, manifestSha256=FAKE, peakRssKiB=rss,
                        samples=[dict(ops=10, ns=ns, checksum=[55, 0]) for _ in range(7)])

        def blocks(ns=100, rss=100):
            return [dict(block=i, order=list("BA" if i % 2 else "AB"),
                         A=leaf(100, 100), B=leaf(ns, rss)) for i in range(8)]

        def assess(rows, aa=None, strict=False):
            return w17.read_pair(rows, aa if aa is not None else blocks(), FAKE, e.S, e.S,
                                 advantage=strict)["status"]

        self.assertEqual(assess(blocks(105, 110), blocks(95, 90)), "PASS")
        self.assertEqual(assess(blocks(105, 110), blocks(105, 110)), "PASS")
        self.assertEqual(assess(blocks(106), blocks(94)), "INCONCLUSIVE")
        self.assertEqual(assess(blocks(100), blocks(100, 111)), "INCONCLUSIVE")
        self.assertEqual(assess(blocks(106)), "FAIL")
        self.assertEqual(assess(blocks(100, 111)), "FAIL")
        self.assertEqual(assess(blocks(), strict=True), "FAIL")
        self.assertEqual(assess(blocks(99), strict=True), "PASS")
        self.assertEqual(assess(blocks(103)[:4] + blocks(106)[4:]), "INCONCLUSIVE")
        self.assertEqual(assess(blocks()[:-1]), "NOT RUN")
        self.assertEqual(assess(blocks(), blocks()[:-1]), "NOT RUN")
        rows = blocks()
        rows[1]["order"] = list("AB")
        self.assertEqual(assess(rows), "NOT RUN")
        for change in (dict(ops=11), dict(checksum=[54, 0]), dict(ns=None), dict(ns=True), dict(ns=float("nan"))):
            rows = blocks()
            rows[2]["B"]["samples"][0].update(change)
            self.assertEqual(assess(rows), "NOT RUN")
        self.assertEqual(w17.assess_accounting(plan[0]["candidate"], {})["status"], "NOT RUN")
        self.assertEqual(w17.latency(dict(samples=[1]*10000, clock="process.hrtime.bigint", unit="ns"))["status"], "N/A")
        with self.assertRaises(w17.InvalidResult):
            w17.validate_batch(dict(ops=50000, checksum=[0, 0]), plan[0]["base"]["work"], False)

    def test_no_driver_on_unverified_input(self):
        gate = self.path / "gate.json"
        put(gate, dict(status="NOT RUN"))
        with patch.dict(e.os.environ, W17_EVIDENCE=str(self.path)), patch.object(e, "checkout_check",
                 side_effect=ValueError("invalid push")), patch.object(e, "verify") as verify, patch.object(
                     w17.Driver, "measure") as measure, self.assertRaises(SystemExit):
            e.live(None)
        verify.assert_not_called()
        measure.assert_not_called()
        self.assertEqual(json.loads(gate.read_text())["status"], "NOT RUN")

    def test_gp_boundaries(self):
        for budget in (1.05, 1.10):
            self.assertEqual(w17.assess(w17.interval([budget] * 8), budget), "PASS")
            self.assertEqual(w17.assess(w17.interval([budget + .001] * 8), budget), "FAIL")
            self.assertEqual(w17.assess(w17.interval([1] * 4 + [2] * 4), budget), "INCONCLUSIVE")
        self.assertEqual(w17.assess(w17.interval([1] * 8), 1, strict=True), "FAIL")
        series = dict(samples=list(range(10000)), overheadNs=[1] * 10000,
                      clock="process.hrtime.bigint", unit="ns")
        self.assertEqual(w17.latency(series)["p99"], 9899)
        series["samples"].pop()
        self.assertEqual(w17.latency(series)["status"], "N/A")




class SyntheticProvenance(unittest.TestCase):
    def test_checkout_records(self):
        stamp = "2026-12-25T18:31:31.7236100Z "
        for exe in ("/usr/bin/git", "/opt/homebrew/bin/git", r'"C:\Program Files\Git\bin\git.exe"'):
            cmd = stamp + "[command]" + exe + " log -1 --format=%H"
            result = stamp + e.MERGE
            log = cmd + "\r\n" + result + "\r\n"
            e.checkout(log, e.MERGE)
            for bad in (result, "echo " + log, log.replace(exe, "$(echo git)"),
                        log.replace("%H", "%H HEAD"), log.replace("%H", "%h"),
                        log.replace(e.MERGE, e.S), log.replace(e.MERGE, "prefix " + e.MERGE),
                        log.replace(e.MERGE, e.MERGE + "0"), log.replace(result, "\n" + result),
                        log + result, log + stamp + e.S, log + log, cmd + "\n" + log):
                with self.subTest(log=bad), self.assertRaises(ValueError):
                    e.checkout(bad, e.MERGE)

    def test_job_and_upload(self):
        for route, (branch, head, tree, workflow_hash) in e.ROUTES.items():
            checkout = "Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09"
            bun = "Run oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6"
            steps = ["Set up job", "Initialize evidence", checkout, bun,
                     "Run dtolnay/rust-toolchain@6b67682f6259948ffbad00982e0dcbec59609d61"]
            if route == "push":
                steps.append("Verify W16 checkout and trigger")
            steps += ["Run W16 gates and paired measurements", "Report evidence",
                      "Run actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
                      "Post " + bun, "Post " + checkout, "Complete job"]
            job = dict(**OK, id=160356687471, run_id=RID, head_sha=head, run_attempt=1,
                       html_url=f"{e.URL}/actions/runs/{RID}/job/160356687471",
                       runner_id=1000001013, runner_name="GitHub Actions 1000001013",
                       labels=["ubuntu-24.04"], name="w16-paired",
                       steps=[dict(**OK, number=i, name=s, started_at=AT, completed_at=AT)
                              for i, s in enumerate(steps)])
            jobs = [job]
            if route == "workflow_dispatch":
                jobs.extend(dict(name=name, status="completed", conclusion="skipped")
                            for name in ("bench", "owner-soak"))
            e.measurement_job(jobs, route, RID, head)
            bad = copy.deepcopy(job)
            bad["steps"][2]["conclusion"] = "skipped"
            for obj in (bad, job | dict(id=1), job | dict(run_attempt=2)):
                with self.assertRaises(ValueError):
                    e.measurement_job([obj], route, RID, head)
            a = dict(id=123, name=f"w16-paired-{RID}-1", expired=False, size_in_bytes=1234,
                     digest="sha256:" + FAKE, created_at=AT, expires_at="2999-01-01T00:00:00Z",
                     workflow_run=dict(id=RID, repository_id=e.REPO_ID, head_repository_id=e.REPO_ID,
                                       head_branch=branch, head_sha=head))
            artifact = e.artifact_check(a, RID, branch, head, job)
            for delta in (dict(expired=True), dict(expires_at=AT), dict(digest=FAKE)):
                with self.assertRaises(ValueError):
                    e.artifact_check(a | delta, RID, branch, head, job)
            lines = ["##[group]Runner Image Provisioner", "Version: 20261111.635", "##[endgroup]",
                     "##[group]Runner Image", "Image: ubuntu-24.04", "Version: 20261129.29.1",
                     "##[endgroup]", "[command]/usr/bin/git log -1 --format=%H", e.S,
                     "##[group]Removing auth", "##[endgroup]", job["runner_name"]]
            if route == "push":
                lines += [str(RID), "1", f"{e.REPO}/{e.WORKFLOW}@refs/heads/{branch}", head,
                          job["runner_name"], "ubuntu24", "20261129.29.1", e.S + " " + e.TREE,
                          head + " " + tree, e.S_HASH + "  " + e.WORKFLOW,
                          raw.SCRIPT + "  scripts/profiling/w16.py", workflow_hash + "  -"]
            with tempfile.TemporaryDirectory() as tmp:
                runner = w16.Runner(None, Path(tmp), None, e.S)
                runner.register()
                for name, gate in runner.plan.items():
                    if gate[0] is not None:
                        lines += ["Running " + name, name + " PASS Completed"]
            lines += [f"Artifact {a['name']} has been successfully uploaded! Final size is 1234 bytes. Artifact ID is 123",
                      "SHA256 digest of uploaded artifact zip is " + FAKE,
                      f"{e.URL}/actions/runs/{RID}/artifacts/123"]
            log = "\n".join(lines)
            self.assertEqual(e.job_log(log, job, route, artifact), "20261129.29.1")
            version = "Version: 20261129.29.1"
            invalid = ["", "Version: 20261111.635", version + "\n" + version,
                       "##[endgroup]\n" + version, "##[group]Other\n" + version,
                       "Image: ubuntu-24.04\n" + version, "##[group]Runner Image\n" + version]
            if route == "push":
                invalid.append("Version: 20261129.29.2")
            for replacement in invalid:
                with self.subTest(replacement=replacement), self.assertRaises(ValueError):
                    e.job_log(log.replace(version, replacement), job, route, artifact)
            with self.assertRaises(ValueError):
                e.job_log(log.replace("Image: ubuntu-24.04", "Image: ubuntu-22.04"), job, route, artifact)
            for delta in (dict(id=124), dict(size_in_bytes=1235), dict(digest="sha256:" + "b" * 64)):
                with self.assertRaises(ValueError):
                    e.job_log(log, job, route, artifact | delta)
            with self.assertRaises(ValueError):
                e.job_log(log.replace(e.S, e.MERGE), job, route, artifact)


if __name__ == "__main__":
    unittest.main()
