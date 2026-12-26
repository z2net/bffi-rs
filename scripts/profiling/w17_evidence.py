#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Collect or check W16 evidence. Requires read-only gh api access for collection."""
import argparse
import base64
from datetime import datetime, timezone
import json
import os
import sys
import shutil
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

import w16
from w17_raw import S, TREE, SCRIPT, digest, exact, parse, require, unpack, verify_raw

ROOT = Path(__file__).resolve().parents[2]
REPO = "z2net/bffi-rs"
REPO_ID = 1354792814
URL = "https://github.com/" + REPO
WORKFLOW = ".github/workflows/bench.yml"
T = "bb762b615719b641f6e3be8972cfd934ace7c7b4"
T_TREE = "082f3d14cd98cd1635840ff12dff0da7de16a5a5"
T_BLOB = "d79ae8f03066b526c342e6ee0ef82ded4f496774"
T_HASH = "bee45d3cd6912144761b6d0d5fdbe10c834bfe70cc3ccd80de82cf3f744816f0"
S_HASH = "192fad9221d2c788ccf7e53d1cd0dabc2d368cbd588baec900cad0ff0e86fce4"
MERGE = "7a09e02b32f86bc05e6ac3ae80e6e37678068e0e"
CI = 51829618876
EXTERNAL = {"ordinary-pr-ci": 160239535293, "windows-native": 160235227408,
            "macos-native": 160235227428}
CI_JOBS = {*EXTERNAL.values(), 160235150177, 160235227392, 160235227400,
           160235227425, 160235227444, 160235227460, 160235227488}
ROUTES = {"push": ("review/w16-benchmark-evidence", T, T_TREE, T_HASH),
          "workflow_dispatch": ("dev/bun-1-5-review", S, TREE, S_HASH)}
PIN_DIR = ROOT / "scripts/profiling/w17-evidence"
ORIGIN_SHA256 = "99a2058a817ad9a5ce40152559ae62b68746930525e540dae73a24a86f605bb0"
DECISIONS_SHA256 = "7ef9a34ae44749e03c49f2efb2fb401b042a47e39cd327c13a1561d0f95f1fa3"
OWNER = "owner"
PUBLIC_OWNER_SHA256 = "8bf41e5e8b0b0563f8bac618eef9eb5d19f6bb1c141958d334f1f533ca201344"
C_SOURCE = "sha256:22d64d29f8391d6301f4f26159666ccc37a6b1e3b6ef9b92afbf42fa73350769"

C_AT = "2026-12-26T01:46:06Z"
G = "b39d1fb19270e2bbc8a397962f633f4746b09654"
G_TREE = "4d5d43e3a61d4d9ce74b0d348ddfccfde7452b66"
REF = "refs/heads/review/w17-rc1"
INPUTS = ("51867542963", "1", "682816aad7cc0fa98df93ff9085dd3ce6ce146bbdd458770d7292f70b46b8832")
PINS = {"scripts/profiling/w17-evidence/" + f + ".json" for f in ("origin", "owner", "decisions")}
CHANGED = {WORKFLOW, ".github/workflows/release-staging.yml"} | {
    "scripts/profiling/" + f for f in ("w17.py", "w17_evidence.py", "test_w17_evidence.py", "w17-worker.ts")}
REVIEW = {"W15/C", "B/BC", "registry/direct", "catalogReads", "ABD/ABCD", "regressions", "memory"}


def sha(path):
    return digest(path.read_bytes())


def utc(s):
    require(s.endswith("Z"), "UTC timestamp required")
    return datetime.fromisoformat(s[:-1] + "+00:00")


def fields(obj, **expected):
    exact({k: obj[k] for k in expected}, expected, "Unexpected " + ", ".join(expected))


def success(obj):
    fields(obj, status="completed", conclusion="success")


def run_check(run, rid, event, branch, head, workflow=357973732, path=WORKFLOW):
    success(run)
    fields(run, id=rid, run_attempt=1, event=event, workflow_id=workflow, path=path,
           head_branch=branch, head_sha=head, html_url=f"{URL}/actions/runs/{rid}")
    for repo in ("repository", "head_repository"):
        fields(run[repo], id=REPO_ID, full_name=REPO)


def job_check(job, rid, head):
    success(job)
    fields(job, run_attempt=1, run_id=rid, head_sha=head,
           html_url=f"{URL}/actions/runs/{rid}/job/{job['id']}")
    require(job["steps"] and len({s["number"] for s in job["steps"]}) == len(job["steps"]),
            "Missing or duplicate steps")


def measurement_job(jobs, route, rid, head):
    if route == "workflow_dispatch":
        inactive = {"bench", "owner-soak"}
        for job in jobs:
            if job["name"] in inactive:
                fields(job, conclusion="skipped", status="completed")
        require(len({j["name"] for j in jobs}) == len(jobs), "Duplicate manual jobs")
        jobs = [j for j in jobs if j["name"] not in inactive]
    job, = jobs
    job_check(job, rid, head)
    fields(job, name="w16-paired", labels=["ubuntu-24.04"])
    require(job["runner_id"] > 0 and job["runner_name"] and job["id"] > 0, "Runner identity")
    checkout = "Run actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09"
    bun = "Run oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6"
    steps = ["Set up job", "Initialize evidence", checkout, bun,
             "Run dtolnay/rust-toolchain@6b67682f6259948ffbad00982e0dcbec59609d61"]
    if route == "push":
        fields(job, id=160356687471, runner_id=1000001013, runner_name="GitHub Actions 1000001013")
        require(rid == 51867542963, "Unapproved push run")
        steps.append("Verify W16 checkout and trigger")
    steps += ["Run W16 gates and paired measurements", "Report evidence",
              "Run actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
              "Post " + bun, "Post " + checkout, "Complete job"]
    exact([s["name"] for s in job["steps"]], steps, "W16 steps")
    for step in job["steps"]:
        success(step)
    return job


def artifact_check(a, rid, branch, head, job):
    fields(a, name=f"w16-paired-{rid}-1", expired=False)
    fields(a["workflow_run"], id=rid, repository_id=REPO_ID, head_repository_id=REPO_ID,
           head_branch=branch, head_sha=head)
    require(type(a["id"]) is int and a["id"] > 0 and type(a["size_in_bytes"]) is int and
            0 < a["size_in_bytes"] <= 512 << 20 and re.fullmatch("sha256:[0-9a-f]{64}", a["digest"])
            and utc(a["expires_at"]) > datetime.now(timezone.utc), "Artifact metadata/expiry")
    upload = job["steps"][-4]
    require(utc(upload["started_at"]) <= utc(a["created_at"]) <= utc(upload["completed_at"]),
            "Artifact upload time")
    return {k: a[k] for k in ("id", "name", "size_in_bytes", "digest", "created_at", "expires_at")}


def checkout(log, commit):
    # Match the checkout action's command record and its entire output.
    commands = {f"[command]{exe} log -1 --format=%H" for exe in
                ("/usr/bin/git", "/opt/homebrew/bin/git", r'"C:\Program Files\Git\bin\git.exe"')}
    stamp = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]+Z ")
    lines = [stamp.sub("", line) for line in log.replace("\r\n", "\n").removesuffix("\n").split("\n")]
    hits = [i for i, line in enumerate(lines) if line in commands]
    require(len(hits) == 1, "Checkout command")
    i = hits[0] + 1
    require(i < len(lines) and lines[i] == commit and
            (i + 1 == len(lines) or lines[i + 1].startswith("##[group]")), "Checkout log")


def runner_image(lines):
    # Runner Image Provisioner has its own, unrelated Version field.
    marker = "##[group]Runner Image"
    require(lines.count(marker) == 1, "Runner image group")
    block = lines[lines.index(marker) + 1:]
    end = next((i for i, line in enumerate(block) if line.startswith("##[")), None)
    require(end is not None and block[end] == "##[endgroup]", "Runner image boundary")
    images = [s for s in block[:end] if s.startswith("Image:")]
    versions = [s for s in block[:end] if s.startswith("Version:")]
    require(images == ["Image: ubuntu-24.04"] and len(versions) == 1 and
            re.fullmatch(r"Version: [0-9]{8}\.[0-9]+\.[0-9]+", versions[0]), "Runner image")
    return versions[0].removeprefix("Version: ")


def job_log(log, job, route, artifact):
    checkout(log, S)
    branch, head, tree, workflow_hash = ROUTES[route]
    lines = [re.sub(r"^\S+Z ", "", line).strip() for line in log.splitlines()]
    version = runner_image(lines)
    require(job["runner_name"] in log, "Runner name")
    if route == "push":
        expected = [str(job["run_id"]), "1", f"{REPO}/{WORKFLOW}@refs/heads/{branch}", head,
                    job["runner_name"], "ubuntu24", version, S + " " + TREE, head + " " + tree,
                    S_HASH + "  " + WORKFLOW, SCRIPT + "  scripts/profiling/w16.py",
                    workflow_hash + "  -"]
        require("\n".join(expected) in "\n".join(lines), "Isolated trigger verification output")
    receipt = (f"Artifact {artifact['name']} has been successfully uploaded! "
               f"Final size is {artifact['size_in_bytes']} bytes. Artifact ID is {artifact['id']}")
    require(receipt in lines and
            "SHA256 digest of uploaded artifact zip is " + artifact["digest"][7:] in log and
            f"/actions/runs/{job['run_id']}/artifacts/{artifact['id']}" in log, "Upload receipt")
    with TemporaryDirectory() as tmp:
        plan = w16.Runner(None, Path(tmp), None, S)
        plan.register()
        expected = [name for name, gate in plan.plan.items() if gate[0] is not None]
    exact([line[8:] for line in lines if line.startswith("Running ") and line[8:] in plan.plan],
          expected, "Execution order")
    exact([line.split()[0] for line in lines if line.endswith(" PASS Completed")],
          expected, "Execution completion")
    return version


class Evidence:
    """Capture original API responses separately. Replay uses no credentials."""

    def __init__(self, folder, online):
        self.folder = folder
        self.online = online
        self.last = "initialization"
        self.snapshots = {}

    def fetch(self, name, endpoint):
        path = self.folder / name
        self.last = name
        if self.online:
            with path.open("xb") as out:
                # gh follows the GitHub redirect. Suppress diagnostics containing signed URLs.
                result = subprocess.run(["gh", "api", f"repos/{REPO}/{endpoint}"],
                                        stdout=out, stderr=subprocess.DEVNULL, timeout=180)
            require(result.returncode == 0, "Unavailable GitHub evidence: " + name)
        if name.endswith(".zip"):
            return path
        raw = path.read_bytes()
        self.snapshots[name] = digest(raw)
        if name.endswith(".log") and getattr(self, "expected", None):
            require(self.snapshots[name] == self.expected[name], "Log bytes " + name)
        return parse(raw) if name.endswith(".json") else raw.decode("utf-8-sig", errors="replace")

    def jobs(self, rid):
        obj = self.fetch(f"{rid}-jobs.json", f"actions/runs/{rid}/attempts/1/jobs")
        fields(obj, total_count=len(obj["jobs"]))
        return obj["jobs"]

    def commit(self, ref, tree, parents=None):
        obj = self.fetch(ref + ".json", "git/commits/" + ref)
        fields(obj, sha=ref)
        fields(obj["tree"], sha=tree)
        if parents:
            exact([p["sha"] for p in obj["parents"]], parents, "Commit parents")

    def ci(self):
        run = self.fetch("ci.json", f"actions/runs/{CI}/attempts/1")
        run_check(run, CI, "pull_request", "dev/bun-1-5-review", S, 350624319, ".github/workflows/ci.yml")
        self.commit(MERGE, TREE, ["acc31ae5d6800418c5b421813ec2c4feb60ef902", S])
        jobs = self.jobs(CI)
        require(len(jobs) == 10 and {j["id"] for j in jobs} == CI_JOBS, "CI jobs")
        for j in jobs:
            job_check(j, CI, S)
            jid = j["id"]
            for step in j["steps"]:
                if step["conclusion"] == "skipped" and (
                    (jid in (160235227408, 160235227428) and
                     step["name"] == "Best-effort Bun 1.4 compatibility (Linux x64)") or
                    (jid in (160235227444, 160235227460) and step["name"] in
                     ("cargo test (release)", "cargo test bffi-async (tokio feature)",
                      "cargo check bffi (feature slices)"))):
                    continue
                success(step)
            if jid in (160235227408, 160235227428):
                names = {s["name"] for s in j["steps"]}
                require({"Build, check generated API and run isolated v1 suites",
                         "Build and verify native v2 profiles",
                         "Verify sync, async, callback and pull stream delivery in two Workers",
                         "Smoke-test generated and generic loaders"} <= names, "Native steps")
            log = self.fetch(f"{jid}.log", f"actions/jobs/{jid}/logs")
            if jid != EXTERNAL["ordinary-pr-ci"]:
                require("Run actions/checkout@v5" in {s["name"] for s in j["steps"]}, "CI checkout")
                checkout(log, MERGE)
            else:
                fields(j, name="CI gate")
                require(log.strip() and "Check that every planned job succeeded" in
                        {s["name"] for s in j["steps"]}, "CI gate log")

    def collect(self, route, rid, pinned_origin=None):
        branch, head, tree, workflow_hash = ROUTES[route]
        require(type(rid) is int and rid > 0, "Run ID")
        self.expected = pinned_origin and pinned_origin["snapshots"]
        query = f"actions/workflows/357973732/runs?event={route}&branch={branch}&head_sha={head}"
        runs = self.fetch("runs.json", query)
        fields(runs, total_count=1)
        current, = runs["workflow_runs"]
        run = self.fetch("attempt.json", f"actions/runs/{rid}/attempts/1")
        for obj in (run, current):
            run_check(obj, rid, route, branch, head)
            for k in ("actor", "triggering_actor"):
                fields(obj[k], login="DotBlood", id=70614438)
        job = measurement_job(self.jobs(rid), route, rid, head)
        self.commit(S, TREE)
        if route == "push":
            self.commit(T, T_TREE, [S])
            delta = self.fetch("trigger.json", f"commits/{T}")
            change, = delta["files"]
            fields(change, filename=WORKFLOW, status="modified", sha=T_BLOB)
            fields(delta, sha=T)
        artifacts = self.fetch("artifacts.json", f"actions/runs/{rid}/artifacts")
        fields(artifacts, total_count=1)
        a, = artifacts["artifacts"]
        artifact = artifact_check(a, rid, branch, head, job)
        if pinned_origin is not None:
            exact(job["id"], pinned_origin["jobId"], "Pinned job")
            exact(artifact, pinned_origin["artifact"], "Pinned artifact")
        log = self.fetch("w16.log", f"actions/jobs/{job['id']}/logs")
        version = job_log(log, job, route, artifact)
        archive = self.fetch("original.zip", f"actions/artifacts/{a['id']}/zip")
        with TemporaryDirectory() as tmp:
            out = Path(tmp) / "raw"
            files = unpack(archive, out, a["size_in_bytes"], a["digest"][7:])
            host = verify_raw(out, files)
            comparisons = sha(out / "comparisons.json")
        self.ci()
        locks = [p for p in w16.git(ROOT, "ls-tree", "-r", "--name-only", S).decode().splitlines()
                 if Path(p).name in ("Cargo.lock", "bun.lock")]
        sources = {p: digest(w16.git(ROOT, "show", S + ":" + p))
                   for p in (*w16.RUNNER_FILES, *w16.HARNESS, *locks)}
        require(sources[WORKFLOW] == S_HASH and sources["scripts/profiling/w16.py"] == SCRIPT,
                "W16 checkout sources")
        return dict(schema=1, repository=REPO, repositoryId=REPO_ID, route=route,
                    ref="refs/heads/" + branch, trigger=head, triggerTree=tree,
                    triggerParent=S if head == T else None, workflow=WORKFLOW, workflowId=357973732,
                    workflowSha=head, workflowSha256=workflow_hash, checkout=S, checkoutTree=TREE,
                    w15=w16.BASE, w15Tree=w16.TREES["W15"], approvedCandidateTree=w16.TREES["ABCD"],
                    sourceHashes=sources, runId=rid, attempt=1, jobId=job["id"], runUrl=run["html_url"],
                    jobUrl=job["html_url"], actor=run["actor"]["login"], started=job["started_at"],
                    completed=job["completed_at"], runnerId=job["runner_id"], runnerName=job["runner_name"],
                    image="ubuntu-24.04", imageVersion=version, host=host, artifact=artifact,
                    snapshots=self.snapshots, files=files, comparisonsSha256=comparisons)


def decisions(folder, origin, origin_sha):
    manifest = parse((folder / "decisions.json").read_bytes())
    fields(manifest, schema=1, originSha256=origin_sha)
    records = manifest["records"]
    exact(sorted(r["name"] for r in records), sorted([*EXTERNAL, "C-acceptance"]), "External gates")
    for r in records:
        name = r["name"]
        fields(r, status="PASS", originSha256=origin_sha, tree=TREE)
        require(all(isinstance(r[k], str) and r[k].strip() for k in ("source", "responsible", "basis"))
                and utc(origin["completed"]) <= utc(r["at"]) <= datetime.now(timezone.utc),
                "External decision attribution")
        if name in EXTERNAL:
            jid = EXTERNAL[name]
            fields(r, sha=MERGE, source=f"{URL}/actions/runs/{CI}/job/{jid}",
                   sourceSha256=origin["snapshots"][f"{jid}.log"])
        else:
            receipt = folder / "owner.json"
            require(sha(receipt) == PUBLIC_OWNER_SHA256, "Public receipt digest")
            fields(r, sha=S, sourceSha256=PUBLIC_OWNER_SHA256, responsible=OWNER, source=C_SOURCE, at=C_AT)
            owner = parse(receipt.read_bytes())
            require(set(owner) == set("owner decision source at originSha256 comparisonsSha256 "
                                      "artifactDigest sha tree review runId artifactId".split()) and
                    isinstance(owner["review"], dict) and set(owner["review"]) == REVIEW, "Receipt schema")
            fields(owner, runId=origin["runId"], artifactId=origin["artifact"]["id"], owner=OWNER, decision="ACCEPT C", source=r["source"], at=r["at"],
                   originSha256=origin_sha, comparisonsSha256=origin["comparisonsSha256"],
                   artifactDigest=origin["artifact"]["digest"], sha=S, tree=TREE)
            for key in REVIEW:
                require(isinstance(owner["review"][key], str) and owner["review"][key].strip(),
                        "Missing owner review: " + key)
    return records


def pinned(run_id, attempt, comparison):
    origin_path = PIN_DIR / "origin.json"
    decision_path = PIN_DIR / "decisions.json"
    require(ORIGIN_SHA256 and DECISIONS_SHA256 and OWNER and
            sha(origin_path) == ORIGIN_SHA256 and sha(decision_path) == DECISIONS_SHA256,
            "Missing or altered approved candidate pins")
    origin = parse(origin_path.read_bytes())
    require((run_id, attempt, comparison) == INPUTS and origin["route"] == "push" and run_id == str(origin["runId"]) and attempt == "1" and
            comparison == origin["comparisonsSha256"], "W16 input differs from approved manifest")
    return origin, decisions(PIN_DIR, origin, ORIGIN_SHA256)


def verify(folder, run_id, attempt, comparison, *, download=False):
    origin, records = pinned(run_id, attempt, comparison)
    if download:
        folder.mkdir(mode=0o700)
    client = Evidence(folder, download)
    try:
        actual = client.collect(origin["route"], origin["runId"], origin)
    except Exception as error:
        raise ValueError("W16 verification failed at " + client.last + " (" + type(error).__name__ + ")") from error
    expected = {*origin["snapshots"], "original.zip"}
    if not download and (folder / "origin.json").exists():
        expected.add("origin.json")
    require({p.name for p in folder.iterdir()} == expected and
            all(p.is_file() and not p.is_symlink() for p in folder.iterdir()), "Evidence file set")
    # GitHub includes mutable repository statistics and URLs in API envelopes.
    # Keep hashes of the coordinator originals plus fresh copies. Compare all
    # verified fields and require byte-identical job logs and ZIP contents.
    snapshots = actual["snapshots"]
    if (folder / "origin.json").exists():
        require(sha(folder / "origin.json") == ORIGIN_SHA256, "Original inventory")
        exact(snapshots, origin["snapshots"], "Original API/log snapshots")
    exact(sorted(snapshots), sorted(origin["snapshots"]), "Snapshot set")
    for key, h in origin["snapshots"].items():
        require(re.fullmatch("[0-9a-f]{64}", h) and (not key.endswith(".log") or snapshots[key] == h),
                "Snapshot mismatch: " + key)
    exact(actual | {"snapshots": origin["snapshots"]}, origin, "Origin mismatch")
    return dict(runId=run_id, attempt=1, jobId=origin["jobId"], artifactId=origin["artifact"]["id"],
                archiveDigest=origin["artifact"]["digest"], trigger=origin["trigger"],
                triggerTree=origin["triggerTree"], sha=S, tree=TREE, originSha256=ORIGIN_SHA256,
                comparisonsSha256=comparison, ownerSha256=PUBLIC_OWNER_SHA256,
                originalSnapshots=origin["snapshots"], artifact=origin["artifact"],
                runner={k: origin[k] for k in ("runnerId", "runnerName", "image", "imageVersion", "started", "completed")},
                workflow={k: origin[k] for k in ("workflow", "workflowId", "workflowSha", "workflowSha256", "ref")},
                decisionsSha256=DECISIONS_SHA256, external=records, snapshots=snapshots,
                artifacts={f["path"]: f["sha256"] for f in origin["files"]})


def push(env, event):
    q = env["GITHUB_SHA"]
    require(re.fullmatch("[0-9a-f]{40}", q) and re.fullmatch("[1-9][0-9]*", env["GITHUB_RUN_ID"]), "Push SHA/run")
    fields(env, GITHUB_EVENT_NAME="push", GITHUB_REPOSITORY=REPO, GITHUB_REPOSITORY_ID=str(REPO_ID),
           GITHUB_REF_TYPE="branch", GITHUB_REF=REF, GITHUB_RUN_ATTEMPT="1", GITHUB_WORKFLOW_SHA=q,
           GITHUB_WORKFLOW_REF=f"{REPO}/{WORKFLOW}@{REF}", RUNNER_ENVIRONMENT="github-hosted",
           RUNNER_OS="Linux", RUNNER_ARCH="X64", ImageOS="ubuntu24")
    fields(event, ref=REF, deleted=False, created=False, forced=False, before=S, after=q)
    fields(event["repository"], full_name=REPO, id=REPO_ID)
    require(tuple(env[k] for k in ("W16_RUN_ID", "W16_ATTEMPT", "W16_SHA256")) == INPUTS, "W16 fixed inputs")
    return q


def commit_check(commit, q, tree):
    fields(commit, sha=q)
    fields(commit["tree"], sha=tree)
    exact([p["sha"] for p in commit["parents"]], [G], "GP parent")
    require(commit["message"].removesuffix("\n") == "ci: collect isolated W17 GP evidence\n\nGP-Tree: " + tree,
            "GP tree record")


def checkout_check():
    q = push(os.environ, parse(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()))

    def git(*args):
        return w16.git(ROOT, *args).decode().strip()

    require(git("rev-parse", "--is-shallow-repository") == "false" and
            not git("status", "--porcelain", "--untracked-files=all"), "Incomplete or dirty checkout")
    tree = git("rev-parse", "HEAD^{tree}")
    require(git("rev-parse", "HEAD") == q and git("show", "-s", "--format=%P", q) == G and
            git("rev-parse", G + "^{tree}") == G_TREE and git("rev-parse", S + "^{tree}") == TREE and
            git("merge-base", S, G) == S and git("rev-parse", w16.BASE + "^{tree}") == w16.TREES["W15"],
            "GP ancestry or tree")
    entries = git("diff", "--raw", "--no-renames", G, q).splitlines()
    expected = {p: ("000000", "100644", "A") if p in PINS else ("100644", "100644", "M")
                for p in PINS | CHANGED}
    for line in entries:
        meta, path = line.split("\t")
        old, new, _, _, status = meta[1:].split()
        require(expected.pop(path, None) == (old, new, status), "Unexpected GP change")
        require((ROOT / path).read_bytes() == w16.git(ROOT, "show", q + ":" + path), "Filtered checkout")
    require(not expected, "Incomplete overlay")
    return q, tree


def live(args):
    out = Path(os.environ["W17_EVIDENCE"])
    gate = out / "gate.json"
    record = parse(gate.read_bytes())
    stage = "runner prerequisites"
    try:
        require(sys.version_info >= (3, 11) and all(shutil.which(k) for k in ("git", "gh", "/usr/bin/time"))
                and b"GNU" in subprocess.check_output(["/usr/bin/time", "--version"]), "Runner tools")
        w16.ENV.pop("GH_TOKEN", None)
        stage = "push, checkout and inputs"
        w16.json_file(gate, record | dict(reason="Push preflight incomplete"))
        q, tree = checkout_check()
        record.update(tree=tree, parent=G, parentTree=G_TREE, before=S, beforeTree=TREE, attempt=1)
        stage = "commit and run API"
        with TemporaryDirectory() as tmp:
            client = Evidence(Path(tmp), True)
            fields(record, sha=q, runId=os.environ["GITHUB_RUN_ID"], status="NOT RUN")
            commit_check(client.fetch("commit.json", "git/commits/" + q), q, tree)
            run = client.fetch("run.json", "actions/runs/" + record["runId"])
            fields(run, id=int(record["runId"]), event="push", head_sha=q, run_attempt=1,
                   head_branch=REF.removeprefix("refs/heads/"), workflow_id=357973732, path=WORKFLOW)
            fields(run["repository"], id=REPO_ID, full_name=REPO)
            fields(run["head_repository"], id=REPO_ID, full_name=REPO)
            stage = "W16 trigger workflow bytes"
            blob = client.fetch("trigger-blob.json", "git/blobs/" + T_BLOB)
            fields(blob, sha=T_BLOB, encoding="base64")
            require(digest(base64.b64decode(blob["content"])) == T_HASH, "Trigger workflow digest")
            record["apiSha256"] = client.snapshots
        stage = "W16 live verification"
        w16.json_file(gate, record | dict(reason="Live W16 verification incomplete"))
        result = verify(args.folder, args.run_id, args.attempt, args.comparisons_sha256, download=True)
        w16.json_file(gate, record | dict(provenance="PASS", reason="Bun setup incomplete"))
        return result
    except Exception as error:
        detail = str(error) if type(error) is ValueError and str(error).startswith("W16 verification failed at ") else type(error).__name__
        w16.json_file(gate, record | dict(provenance="FAIL", reason=stage + " / " + detail))
        raise SystemExit("GP NOT RUN / " + stage + " / " + detail) from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("collect", "download", "verify"))
    parser.add_argument("folder", type=Path)
    parser.add_argument("--route", choices=ROUTES)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--attempt", required=True)
    parser.add_argument("--comparisons-sha256")
    args = parser.parse_args()
    if args.operation == "verify":
        require((args.folder / "origin.json").is_file(), "Missing coordinator inventory")
    if args.operation == "collect":
        require(args.attempt == "1" and args.route and re.fullmatch("[1-9][0-9]*", args.run_id), "Expected route and run ID")
        args.folder.mkdir()
        origin = Evidence(args.folder, True).collect(args.route, int(args.run_id))
        path = args.folder / "origin.json"
        w16.json_file(path, origin)
        print("Collection PASS. Acceptance and GP NOT RUN. Origin SHA256", sha(path))
    else:
        if args.operation == "download":
            result = live(args)
        else:
            result = verify(args.folder, args.run_id, args.attempt, args.comparisons_sha256)
        print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
