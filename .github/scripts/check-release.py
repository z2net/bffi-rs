#!/usr/bin/env python3
"""Check release bookkeeping and, for publish jobs, the exact guarded Git tag."""
import argparse
import json
import re
import subprocess
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RC_VERSION = "0.3.0-rc.1"
STABLE_VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"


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
parser.add_argument("--rc", action="store_true", help="Allow the literal W17 RC in candidate mode")
args = parser.parse_args()
tag = args.tag
require(not args.rc or args.candidate_sha is not None, "--rc requires --candidate-sha and cannot be used with --tag")
if args.candidate_sha is not None:
    require(re.fullmatch(r"[0-9a-f]{40}", args.candidate_sha), "Expected a full candidate commit SHA")
    require(git("rev-parse", "HEAD") == args.candidate_sha, "Checked-out commit differs from the RC candidate")
    require(not git("status", "--porcelain"), "RC staging requires a clean checkout")
version = load_json("package.json")["version"]
if args.rc:
    require(version == RC_VERSION, f"Expected the literal staging version {RC_VERSION}, got {version}")
else:
    require(re.fullmatch(STABLE_VERSION, version), f"Invalid stable release version: {version}")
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
if args.rc:
    facade = load_toml("crates/bffi/Cargo.toml")["dependencies"]["bffi-macros"]
    require(facade.get("path") == "../bffi-macros" and facade.get("version") == f"={version}",
            "The RC facade must pin the local macros crate exactly")
    require(all("source" not in p for p in lock["package"] if p["name"] in members),
            "Cargo.lock must resolve the release stack locally")
    for manifest_dir in ("packages/bffi/test/testdata/async-fixture", "packages/bffi/test/testdata/plugin-fixture",
                         "packages/bffi/test/testdata/runtime-v2", "scripts/profiling/fixture"):
        fixture = load_toml(f"{manifest_dir}/Cargo.lock")
        for package in fixture["package"]:
            if package["name"] in members and "source" not in package:
                require(package["version"] == version, f"{manifest_dir} has an old local {package['name']} lock entry")
    # Bun's lock is JSONC with trailing commas. Preserve commas inside strings.
    bun_text = (ROOT / "bun.lock").read_text(encoding="utf-8")
    bun_lock = json.loads(re.sub(r'"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])',
                                 lambda m: "" if m[0] == "," else m[0], bun_text))
    for name, manifest in packages.items():
        workspace = bun_lock["workspaces"][f"packages/{name}"]
        for field in ("name", "version", "dependencies", "optionalDependencies"):
            require(workspace.get(field) == manifest.get(field), f"bun.lock {name} {field} mismatch")
    config = load_json("crates/bffi-native/.bffi/bffi.json")
    require(config["version"] == version, "Native bffi config version mismatch")
    init = (ROOT / "packages/bffi-cli/src/commands/init.ts").read_text(encoding="utf-8")
    require('const STACK_VERSION = packageJson.dependencies["@z2net/bffi"]' in init and
            'bffi = "=${STACK_VERSION}"' in init, "CLI scaffold must use the exact release stack pin")
    installed_generated = ROOT / "packages/native/src/api.gen.ts"
    if args.rc:
        descriptor = ROOT / "packages/native/src/bffi.api.json"
        require(descriptor.is_file() and installed_generated.is_file(),
                "Full-1 npm descriptor and binding must be generated and committed")
        installed_contract = load_json("packages/native/src/bffi.api.json")
        require(installed_contract.get("profile") == "full-1" and installed_contract.get("abiVersion") == 2,
                "The npm reference must ship the full-1 descriptor")
        installed_source = installed_generated.read_text(encoding="utf-8")
        literal = re.search(r"^const descriptor = (\{[\s\S]*?^\}) as const;$", installed_source, re.MULTILINE)
        require(literal is not None and json.loads(literal.group(1)) == installed_contract,
                "The generated npm binding must embed its shipped descriptor")
    else:
        generated = ROOT / "crates/bffi-native/.bffi/api.gen.ts"
        require(bool(generated.read_bytes()) and generated.read_bytes() == installed_generated.read_bytes(),
                "Reference generated API differs from the npm source")
changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
require(re.search(rf"^## \[{re.escape(version)}\](?:\s|$)", changelog, re.MULTILINE), f"Missing CHANGELOG.md entry for {version}")
for filename in ("README.md", "docs/DESIGN.md", "crates/bffi/CALLING-CONVENTION.md",
                 "crates/bffi/README.md", "crates/bffi-macros/README.md",
                 "packages/bffi/README.md", "packages/bffi-cli/README.md", "packages/native/README.md"):
    require((ROOT / filename).is_file() and (ROOT / filename).stat().st_size > 0, f"Missing release documentation: {filename}")
print(f"Release version bookkeeping valid: {version}")
