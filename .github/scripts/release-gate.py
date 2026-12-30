"""Release-only policy. Both gates read evidence from the current attempt."""
import json
import os
import re
import subprocess
import sys
import time

REPO = "z2net/bffi-rs"
API = f"https://api.github.com/repos/{REPO}"
PREFIX = "gate / ci / "
MAC = PREFIX + "macOS ARM64"
MSRV = PREFIX + "MSRV source and packaged consumer"
GATE = PREFIX + "CI gate"
HOSTS = ["ubuntu-latest", "windows-latest"]
CHILDREN = {"gate / verify", MAC, MSRV, GATE, PREFIX + "plan", PREFIX + "js",
            PREFIX + "supply-chain"} | {
    f"{PREFIX}{job} ({host})" for host in HOSTS for job in ("rust", "native E2E")
}
NO_HOST = "The job was not acquired by Runner of type hosted even after multiple attempts"
CAPACITY = "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times."
INTERNAL = re.compile(
    r"Internal server error\. Correlation ID: [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def match(record, **expected):
    for key, value in expected.items():
        require(key in record and type(record[key]) is type(value) and record[key] == value,
                f"missing or inconsistent {key}")


def api(path):
    # All endpoints are constructed here. Never follow an annotation URL from a job.
    raw = subprocess.check_output(["gh", "api", "--paginate", f"repos/{REPO}/{path}"],
                                  timeout=20, stderr=subprocess.DEVNULL)
    # Multiple JSON pages fail decoding. Also check the API counts below.
    return json.loads(raw)


def plan(needs):
    for key in ("plan", "rust", "native-e2e", "js", "supply-chain", "msrv"):
        match(needs[key], result="success")
    match(needs["msrv"]["outputs"], proof="PASS")
    flags = needs["plan"]["outputs"]
    match(flags, **dict.fromkeys("rust msrv js native full macos v2 profile supply".split(), "true"))
    require(json.loads(flags["rust-os"]) == HOSTS, "wrong Rust matrix")
    rows = json.loads(flags["native-matrix"])["include"]
    require(len(rows) == len(HOSTS), "wrong native matrix")
    for row, host in zip(rows, HOSTS):
        match(row, os=host, v1=True, v2=True)
        require(len(row) == 3, "unexpected native option")
    return needs["macos"]["result"]


def capacity(job, read):
    # GitHub populates started_at even when no runner was assigned.
    match(job, labels=["macos-latest"], steps=[], runner_id=0, runner_name="",
          runner_group_id=0, runner_group_name="", conclusion="cancelled")
    path = f"check-runs/{job['id']}"
    match(job, check_run_url=f"{API}/{path}")
    check = read(path)
    match(check, id=job["id"], name=MAC, head_sha=job["head_sha"], status="completed",
          conclusion="cancelled", details_url=job["html_url"])
    match(check["app"], id=15368, slug="github-actions")
    match(check["output"], annotations_url=f"{API}/{path}/annotations")
    annotations = read(path + "/annotations?per_page=100")
    match(check["output"], annotations_count=len(annotations))
    required = {("failure", NO_HOST), ("notice", CAPACITY)}
    extra = False
    for entry in annotations:
        match(entry, path=".github", title="", raw_details="")
        pair = entry["annotation_level"], entry["message"]
        if pair in required:
            required.remove(pair)
        else:
            require(not extra and pair[0] == "failure" and INTERNAL.fullmatch(pair[1]),
                    "unexpected annotation")
            extra = True
    require(not required, "missing hosted capacity evidence")


def successful_step(job, name):
    steps = [s for s in job["steps"] if s["name"] == name]
    require(len(steps) == 1, "missing or duplicate proof step")
    match(steps[0], status="completed", conclusion="success")


def evaluate(env, outer, read=api):
    match(env, GITHUB_REPOSITORY=REPO, GITHUB_REF_TYPE="tag")
    event, tag, sha = env["GITHUB_EVENT_NAME"], env["GITHUB_REF_NAME"], env["GITHUB_SHA"]
    require(event in ("release", "workflow_dispatch") and re.fullmatch(r"v\d+\.\d+\.\d+", tag),
            "not a release tag")
    run, attempt = int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_ATTEMPT"])
    path = f"actions/runs/{run}/attempts/{attempt}"
    page = read(path + "/jobs?per_page=100")
    jobs = page["jobs"]
    match(page, total_count=len(jobs))
    by_name = {j["name"]: j for j in jobs}
    require(len(by_name) == len(jobs) == len({j["id"] for j in jobs}), "duplicate job")
    expected = CHILDREN | {"eligibility"} if outer else CHILDREN
    require(by_name.keys() == expected, "unexpected attempt jobs")
    for name, job in by_name.items():
        require(type(job["id"]) is int and job["id"] > 0, "bad job ID")
        match(job, run_id=run, run_attempt=attempt, head_sha=sha, head_branch=tag,
              html_url=f"https://github.com/{REPO}/actions/runs/{run}/job/{job['id']}")
        if name == ("eligibility" if outer else GATE):
            match(job, status="in_progress", conclusion=None)
        else:
            match(job, status="completed")
            if name != MAC:
                match(job, conclusion="success")
    successful_step(by_name[MSRV], "Compile source and prove both fresh packaged consumers")
    mac = by_name[MAC]
    if outer:
        successful_step(by_name[GATE], "Verify full release plan and MSRV proof")
        aggregate = env["AGGREGATE"]
        require(aggregate == "success" or (aggregate == "cancelled" and mac["conclusion"] == "cancelled"),
                "unexpected reusable workflow result")
    else:
        match(mac, conclusion=plan(json.loads(env["NEEDS"])))
    if mac["conclusion"] == "cancelled":
        capacity(mac, read)
        verdict = "SKIP_INFRA"
    else:
        match(mac, conclusion="success")
        verdict = "PASS"
    current = read(path)
    match(current["repository"], full_name=REPO)
    match(current, id=run, run_attempt=attempt, event=event, head_sha=sha, head_branch=tag,
          path=".github/workflows/release.yml", status="in_progress", conclusion=None)
    return verdict


if __name__ == "__main__":
    outer = sys.argv[1] == "eligibility"
    for retry in range(3):
        try:
            result = evaluate(os.environ, outer)
            break
        except (KeyError, ValueError, TypeError, subprocess.SubprocessError) as error:
            if retry == 2:
                raise SystemExit(f"BLOCK: {error}") from None
            time.sleep(5)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        print(f"macOS ARM64: {result}. All mandatory non-Mac jobs and MSRV proof passed.", file=summary)
    if outer:
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"eligible=true\nmacos={result}\nattempt={os.environ['GITHUB_RUN_ATTEMPT']}", file=output)
