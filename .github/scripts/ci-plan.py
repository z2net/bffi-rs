#!/usr/bin/env python3
"""Conservative path-based CI planner: changed components + their consumers.

PRs inspect merge-base(PR base, head)..head, mainline pushes use before..after.
Reusable invocations (release checks), missing refs, changed workflows, and
unknown files take the full plan. All ordinary pushes to integration/production
run the full OS matrix, except confirmed documentation-only diffs.
"""
import json
import os
import subprocess
from pathlib import PurePosixPath

FULL = {"rust": True, "msrv": True, "js": True, "native": True, "v2": True, "supply": True, "profile": True}
EMPTY = {k: False for k in FULL}


def classify(paths):
    if not paths:
        return FULL.copy()
    result = EMPTY.copy()
    for path in paths:
        p = PurePosixPath(path)
        if path == ".github/scripts/msrv.py" or path.startswith(".github/scripts/msrv-consumer/"):
            result["msrv"] = True
            continue
        # Check workflow scripts, generated contract files and dependency
        # manifests before the docs exemption.
        if (path.startswith(".github/workflows/") or path.startswith(".github/scripts/")
            or path in {"Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "package.json",
                        "bun.lock", "tsconfig.json", "deny.toml", ".oxlintrc.json"}):
            return FULL.copy()
        if path == "llm.txt":
            continue
        if path.startswith("docs/") and p.suffix.lower() in {".md", ".png", ".svg", ".jpg", ".jpeg"}:
            continue
        if p.suffix.lower() == ".md" and ("/" not in path or path.startswith(("crates/", "packages/", "scripts/", "fuzz/"))):
            continue
        if path.startswith("scripts/profiling/"):
            if not (path.startswith("scripts/profiling/fixture/") or p.suffix == ".ts"):
                return FULL.copy()
            # One short host run in JS, independent of the native OS matrix.
            result["js"] = result["profile"] = True
            if path.startswith("scripts/profiling/fixture/"):
                result["rust"] = True  # Pinned formatting lives in the Linux Rust job.
            continue
        # These tests share the native emitter and cdylib profiles. In
        # particular registry-v1 and CLI comparisons need several at once.
        if path in {"packages/bffi-cli/bin/bffi.ts", "packages/bffi-cli/src/args.ts",
                    "packages/bffi-cli/src/output.ts", "packages/bffi-cli/src/commands/inspect.ts"}:
            result["js"] = result["native"] = result["v2"] = True
            continue
        if path.startswith("packages/bffi/test/testdata/runtime-v2/") or path in {
            "scripts/test-native-v2.ts", "packages/bffi/src/diagnostics.ts",
            "packages/bffi/src/inspect/runtime-v2.ts", "packages/bffi/src/inspect/evidence.ts",
            "packages/bffi-cli/src/commands/inspect-v2.ts",
            "packages/bffi/test/testdata/owner-scale.ts", "packages/bffi/test/testdata/owner-worker.ts",
            "packages/bffi/test/testdata/owner-churn.ts", "packages/bffi/test/testdata/session-worker.ts",
            "packages/bffi-cli/test/inspect-v2.test.ts",
            "packages/bffi-cli/test/testdata/classes-v2.json",
            "packages/bffi/test/runtime-v2.test.ts", "packages/bffi/test/typed-v2.test.ts",
            "packages/bffi/test/mixed-v2.test.ts", "packages/bffi/test/streams-v2.test.ts",
            "packages/bffi/test/classes-v2.test.ts", "packages/bffi/test/diagnostics.test.ts",
            "packages/bffi/test/registry-v1.test.ts",
        }:
            result["js"] = result["v2"] = True
            continue
        if path.startswith("packages/bffi/src/inspect/") or path in {
            "packages/bffi/test/inspect.test.ts",
            "packages/bffi-cli/test/inspect.test.ts",
        }:
            result["js"] = True
            continue
        if path in {"scripts/check-features.ts", "scripts/test-native.ts", "scripts/bench/bench.ts"}:
            result["js"] = True
            if path == "scripts/check-features.ts":
                result["rust"] = result["msrv"] = True
            else:
                result["native"] = True
                if path == "scripts/test-native.ts":
                    result["v2"] = True
            continue
        if path in {"scripts/check-library.ts", "scripts/fuzz-smoke.ts", "scripts/distribution/accept.ts"}:
            result["js"] = True
            continue
        if path.startswith("crates/"):
            if len(p.parts) < 3 or p.parts[1] not in {"bffi", "bffi-macros", "bffi-native"} or p.parts[2] not in {"src", "tests", "benches", ".bffi", "Cargo.toml"}:
                return FULL.copy()
            result["rust"] = result["msrv"] = True
            if p.name == "Cargo.toml":
                return FULL.copy()
            # Runtime and macros feed the exported ABI/descriptors.
            # Test/bench-only changes need Rust checks, not JS consumers.
            if len(p.parts) < 3 or p.parts[2] not in {"tests", "benches"}:
                result["native"] = result["js"] = result["profile"] = True
                if p.parts[1] != "bffi-native":
                    result["v2"] = True
            continue
        if path.startswith("packages/"):
            if len(p.parts) < 3 or p.parts[1] not in {"bffi", "bffi-cli", "native"} or p.parts[2] not in {"src", "test", "bin", "package.json"}:
                return FULL.copy()
            result["js"] = True
            if p.name == "package.json":
                return FULL.copy()
            if path.startswith(("packages/bffi/src/loader/", "packages/bffi/src/runtime/",
                                "packages/bffi/src/codegen/")) or path == "packages/bffi/src/index.ts":
                result["v2"] = result["profile"] = True
            # Loader/codegen/runtime and native wrapper all consume the ABI.
            # Any direct native E2E test edit must execute the real test.
            if path.startswith("packages/native/") or (
                path.startswith("packages/bffi/") and (
                    p.parts[2] == "src" or p.name.startswith("e2e-") or path.startswith("packages/bffi/test/testdata/")
                )
            ) or path in {"packages/bffi-cli/src/commands/init.ts", "packages/bffi-cli/src/commands/build.ts"} or (
                path.startswith("packages/bffi-cli/test/") and (
                    p.name.startswith("e2e-") or p.name.endswith("-e2e.test.ts") or path.startswith("packages/bffi-cli/test/testdata/")
                )
            ):
                result["native"] = True
            continue
        # Unknown files may affect builds, release tools or configuration.
        return FULL.copy()
    return result


def changed_paths(event_name, event):
    if event_name == "pull_request":
        pr = event["pull_request"]
        base, head = pr["base"]["sha"], pr["head"]["sha"]
        args = [f"{base}...{head}"]
    elif event_name == "push":
        base, head = event["before"], event["after"]
        args = [base, head]
    else:
        return None
    # Git refs are event-provided SHAs, not untrusted command expressions.
    if any(len(sha) != 40 or not set(sha) <= set("0123456789abcdef") or sha == "0" * 40 for sha in (base, head)):
        return None
    proc = subprocess.run(["git", "diff", "--name-only", "-z", "--no-renames", *args, "--"], check=True, stdout=subprocess.PIPE)
    return [p.decode("utf-8") for p in proc.stdout.split(b"\0") if p]


def plan(event_name, event, force_full=False):
    if force_full:
        return FULL.copy(), True
    try:
        paths = changed_paths(event_name, event)
        result = classify(paths)
        # Mainline and any non-PR invocation must keep broad regression
        # coverage. Confirmed docs-only pushes don't spend runner minutes.
        if event_name != "pull_request" and any(result.values()):
            return FULL.copy(), True
        return result, result == FULL
    except (KeyError, OSError, UnicodeError, subprocess.SubprocessError) as err:
        print(f"Could not classify diff ({type(err).__name__}); running full checks")
        return FULL.copy(), True


def workflow_outputs(result, full_matrix):
    # The single gate expects native-e2e whenever either suite is selected.
    rust_os = ["ubuntu-latest"]
    if full_matrix:
        rust_os += ["windows-latest", "macos-latest"]
    native_matrix = []
    for os in ("ubuntu-latest", "windows-latest", "macos-latest"):
        v1 = result["native"] and (full_matrix or os != "macos-latest")
        v2 = result["v2"]
        if v1 or v2:
            native_matrix.append({"os": os, "v1": v1, "v2": v2})
    jobs = {**result, "native": bool(native_matrix)}
    return {**{k: str(v).lower() for k, v in jobs.items()},
            "rust-os": json.dumps(rust_os), "native-matrix": json.dumps({"include": native_matrix})}


if __name__ == "__main__":
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as file:
        event = json.load(file)
    result, full_matrix = plan(os.environ["GITHUB_EVENT_NAME"], event, os.environ.get("FORCE_FULL") == "true")
    outputs = workflow_outputs(result, full_matrix)
    print(json.dumps(outputs, indent=2))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as file:
        for key, value in outputs.items():
            file.write(f"{key}={value}\n")
