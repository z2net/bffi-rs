#!/usr/bin/env python3
"""Check release bookkeeping and, for publish jobs, the exact guarded Git tag."""
import argparse
import json
import re
import subprocess
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def load_json(path):
    return json.loads((ROOT / path).read_text(encoding="utf-8"))


def load_toml(path):
    return tomllib.loads((ROOT / path).read_text(encoding="utf-8"))


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


parser = argparse.ArgumentParser()
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--tag", help="Require this exact annotated release tag on main")
mode.add_argument("--candidate-sha", help="Require this exact clean nonpublishing candidate")
args = parser.parse_args()
tag = args.tag
if args.candidate_sha is not None:
    require(re.fullmatch(r"[0-9a-f]{40}", args.candidate_sha), "Expected a full candidate commit SHA")
    require(git("rev-parse", "HEAD") == args.candidate_sha, "Checked-out commit differs from the RC candidate")
    require(not git("status", "--porcelain"), "RC staging requires a clean checkout")
version = load_json("package.json")["version"]
require(re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)", version), f"Invalid stable release version: {version}")
if tag is not None:
    require(tag == f"v{version}", f"Tag {tag} does not match package version {version}")
    ref = f"refs/tags/{tag}"
    require(git("cat-file", "-t", ref) == "tag", "Release tag must be annotated")
    require(git("rev-parse", f"{ref}^{{commit}}") == git("rev-parse", "HEAD"), "Checked-out commit differs from release tag")
    require(subprocess.run(["git", "merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main"], cwd=ROOT).returncode == 0,
            "Release tag must point to a commit on main")

cargo = load_toml("Cargo.toml")
require(cargo["workspace"]["package"]["version"] == version, "Cargo workspace version mismatch")
members = ("bffi", "bffi-macros", "bffi-native")
lock = load_toml("Cargo.lock")
for crate in members:
    manifest = load_toml(f"crates/{crate}/Cargo.toml")["package"]
    crate_version = manifest["version"]
    if isinstance(crate_version, dict) and crate_version.get("workspace"):
        crate_version = cargo["workspace"]["package"]["version"]
    require(crate_version == version, f"{crate} Cargo version mismatch")
    require(any(p["name"] == crate and p["version"] == version and "source" not in p for p in lock["package"]),
            f"{crate} Cargo.lock version mismatch")

packages = {name: load_json(f"packages/{name}/package.json") for name in ("bffi", "bffi-cli", "native")}
for name, manifest in packages.items():
    require(manifest["version"] == version, f"{name} npm version mismatch")
for name in ("bffi-cli", "native"):
    require(packages[name]["dependencies"]["@z2net/bffi"] == version, f"{name} dependency version mismatch")
triples = ("win32-x64-msvc", "win32-arm64-msvc", "linux-x64-gnu", "linux-x64-musl",
           "linux-arm64-gnu", "linux-arm64-musl", "darwin-aarch64", "darwin-x64")
expected = {f"@z2net/bffi-native-{triple}": version for triple in triples}
require(packages["native"]["optionalDependencies"] == expected, "Native optionalDependencies must match all eight platform versions")
changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
require(re.search(rf"^## \[{re.escape(version)}\](?:\s|$)", changelog, re.MULTILINE), f"Missing CHANGELOG.md entry for {version}")
for filename in ("README.md", "docs/DESIGN.md", "crates/bffi/CALLING-CONVENTION.md",
                 "crates/bffi/README.md", "crates/bffi-macros/README.md",
                 "packages/bffi/README.md", "packages/bffi-cli/README.md", "packages/native/README.md"):
    require((ROOT / filename).is_file() and (ROOT / filename).stat().st_size > 0, f"Missing release documentation: {filename}")
print(f"Release version bookkeeping valid: {version}")
