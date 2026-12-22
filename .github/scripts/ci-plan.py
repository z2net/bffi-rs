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

FULL = {"rust": True, "js": True, "native": True, "supply": True, "profile": True}
EMPTY = {k: False for k in FULL}


def classify(paths):
    if not paths:
        return FULL.copy()
    result = EMPTY.copy()
    for path in paths:
        p = PurePosixPath(path)
        # Check workflow scripts, generated contract files and dependency
        # manifests before the docs exemption.
        if (path.startswith(".github/workflows/") or path.startswith(".github/scripts/")
            or path in {"Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "package.json",
                        "bun.lock", "tsconfig.json", "deny.toml", ".oxlintrc.json"}):
            return FULL.copy()
        if path.startswith("docs/") and p.suffix.lower() in {".md", ".png", ".svg", ".jpg", ".jpeg"}:
            continue
        if p.suffix.lower() == ".md" and ("/" not in path or path.startswith(("crates/", "packages/", "scripts/", "fuzz/"))):
            continue
        if path.startswith("scripts/profiling/"):
            if not (path.startswith("scripts/profiling/fixture/") or p.suffix == ".ts"):
                return FULL.copy()
            # One short host run in JS, independent of the native OS matrix.
            result["js"] = result["profile"] = True
            continue
        if path.startswith("packages/bffi/src/inspect/") or path in {
            "packages/bffi-cli/src/commands/inspect.ts", "packages/bffi/test/inspect.test.ts",
            "packages/bffi-cli/test/inspect.test.ts",
        }:
            result["js"] = True
            continue
        if path in {"scripts/check-features.ts", "scripts/test-native.ts", "scripts/bench/bench.ts"}:
            result["js"] = True
            result["rust" if path == "scripts/check-features.ts" else "native"] = True
            continue
        if path in {"scripts/check-library.ts", "scripts/fuzz-smoke.ts"}:
            result["js"] = True
            continue
        if path.startswith("crates/"):
            if len(p.parts) < 3 or p.parts[1] not in {"bffi", "bffi-macros", "bffi-native"} or p.parts[2] not in {"src", "tests", "benches", ".bffi", "Cargo.toml"}:
                return FULL.copy()
            result["rust"] = True
            if p.name == "Cargo.toml":
                return FULL.copy()
            # Runtime and macros feed the exported ABI/descriptors.
            # Test/bench-only changes need Rust checks, not JS consumers.
            if len(p.parts) < 3 or p.parts[2] not in {"tests", "benches"}:
                result["native"] = result["js"] = result["profile"] = True
            continue
        if path.startswith("packages/"):
            if len(p.parts) < 3 or p.parts[1] not in {"bffi", "bffi-cli", "native"} or p.parts[2] not in {"src", "test", "bin", "package.json"}:
                return FULL.copy()
            result["js"] = True
            if p.name == "package.json":
                return FULL.copy()
            if path.startswith(("packages/bffi/src/loader/", "packages/bffi/src/runtime/",
                                "packages/bffi/src/codegen/")) or path == "packages/bffi/src/index.ts":
                result["profile"] = True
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


if __name__ == "__main__":
    with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as file:
        event = json.load(file)
    result, full_matrix = plan(os.environ["GITHUB_EVENT_NAME"], event, os.environ.get("FORCE_FULL") == "true")
    outputs = {**{k: str(v).lower() for k, v in result.items()},
               "rust-os": json.dumps(["ubuntu-latest", "windows-latest", "macos-latest"] if full_matrix else ["ubuntu-latest"]),
               "native-os": json.dumps(["ubuntu-latest", "windows-latest", "macos-latest"] if full_matrix else ["ubuntu-latest", "windows-latest"])}
    print(json.dumps(outputs, indent=2))
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as file:
        for key, value in outputs.items():
            file.write(f"{key}={value}\n")
