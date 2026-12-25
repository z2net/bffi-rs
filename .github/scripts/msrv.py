#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Collect Linux source and fresh-pack evidence for the declared Rust or trial minors."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import tomllib

import staged_cargo as staging

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(".github/scripts/msrv-consumer")
SLICES = ("toolchain", "source", "pack", "consumer-default", "consumer-all")


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def read_toml(path):
    return tomllib.loads(path.read_text(encoding="utf-8"))


def git(*args, cwd=ROOT, env=None):
    return subprocess.check_output(["git", *args], cwd=cwd, env=env, text=True).strip()


def run(command, cwd, env, log, *, output=None, timeout=300):
    with log.open("a", encoding="utf-8") as file:
        file.write(f"$ {' '.join(command)}\n")
        file.flush()
        with (output or log).open("a", encoding="utf-8") as stdout, subprocess.Popen(
            command, cwd=cwd, env=env, stdout=stdout, stderr=file, start_new_session=True,
        ) as process:
            try:
                code = process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                raise
    if code:
        raise RuntimeError(f"{' '.join(command)} exited {code}. See {log.name}.")


@contextmanager
def trial(base, candidate, directory):
    """Record the exact committed trial tree so Cargo archives can name its SHA."""
    git("worktree", "add", "--detach", str(directory), base)
    try:
        manifest = directory / "Cargo.toml"
        data = manifest.read_text(encoding="utf-8")
        data, resolver = re.subn(r'^resolver = "[23]"$', 'resolver = "3"', data, flags=re.MULTILINE)
        data, version = re.subn(r'^rust-version = "[^"]+"$', f'rust-version = "{candidate}"', data, flags=re.MULTILINE)
        staging.require(resolver == version == 1, "Expected one workspace resolver and rust-version")
        manifest.write_text(data, encoding="utf-8")
        git("add", "Cargo.toml", cwd=directory)
        date = git("show", "-s", "--format=%cI", base)
        env = {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date}
        sha = git("-c", "user.name=MSRV evidence", "-c", "user.email=msrv@bffi.invalid",
                  "commit-tree", git("write-tree", cwd=directory), "-p", base,
                  "-m", f"Trial Rust {candidate} with workspace resolver 3", cwd=directory, env=env)
        git("checkout", "--detach", sha, cwd=directory)
        yield directory
    finally:
        git("worktree", "remove", "--force", str(directory))


def prove_consumer(root, out, temp, profile, candidate, pack, env):
    evidence = out / f"consumer-{profile}"
    evidence.mkdir()
    work = temp / f"consumer-{profile}"
    work.mkdir()
    # Cargo discovers configs and workspaces by walking parent directories.
    for parent in work.parents:
        staging.require(not any((parent / path).exists() for path in
                                ("Cargo.toml", ".cargo/config", ".cargo/config.toml")),
                        f"Consumer has Cargo workspace or config ancestor: {parent}")

    fixture = root / FIXTURE
    (work / "src").mkdir()
    for file in ("lib.rs", "emit.rs"):
        shutil.copyfile(fixture / file, work / "src" / file)
    shutil.copyfile(fixture / "check.mjs", work / "check.mjs")
    packages = {entry["name"]: entry for entry in pack["packages"]}
    facade = packages["bffi"]
    public_features = sorted(facade["features2"].keys() - {"default"})
    all_features = ["bffi/" + feature for feature in public_features]
    manifest = work / "Cargo.toml"
    manifest.write_text(
        '[package]\nname = "msrv-consumer"\nversion = "0.0.0"\nedition = "2024"\n'
        f'rust-version = "{candidate}"\n'
        '[workspace]\nresolver = "3"\n'
        '[lib]\ncrate-type = ["cdylib", "rlib"]\n'
        '[[bin]]\nname = "emit"\npath = "src/emit.rs"\n'
        f'[dependencies]\nbffi = "={pack["version"]}"\n'
        f'[features]\nall = {json.dumps(all_features)}\n',
        encoding="utf-8",
    )
    shutil.copyfile(manifest, evidence / "Cargo.toml")
    lock = work / "Cargo.lock"
    log = evidence / "commands.log"
    options = ["--features", "all"] if profile == "all" else []
    with staging.mirror(out / "pack", temp / f"cargo-{profile}") as registry:
        clean_env = registry.env()
        for key in ("RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTFLAGS",
                    "RUSTDOC", "RUSTDOCFLAGS"):
            clean_env.pop(key, None)
        clean_env["RUSTUP_TOOLCHAIN"] = env["RUSTUP_TOOLCHAIN"]
        host = env["MSRV_HOST"]
        try:
            metadata = evidence / "metadata.json"
            run(["cargo", "metadata", "--format-version", "1", "--filter-platform", host, *options],
                work, clean_env, log, output=metadata)
            resolution = json.loads(metadata.read_text(encoding="utf-8"))
            local = [entry for entry in resolution["packages"] if entry["name"] in staging.INTERNAL]
            staging.require(sorted(entry["name"] for entry in local) == ["bffi", "bffi-macros"],
                            "Expected exactly one facade and macros crate")
            resolved_lock = read_toml(lock)["package"]
            lock_hash = staging.digest(lock)
            for entry in local:
                name = entry["name"]
                version = pack["version"]
                archive = f"{name}-{version}.crate"
                staging.require(entry["version"] == version and entry["rust_version"] == candidate
                                and entry["source"] == staging.CRATES_IO,
                                f"Unexpected Cargo identity for {name}")
                source = Path(entry["manifest_path"]).resolve()
                staging.require(source.is_relative_to(registry.cargo_home / "registry/src"),
                                f"Cargo did not unpack {name} in the fresh Cargo home")
                vcs = json.loads(source.with_name(".cargo_vcs_info.json").read_text(encoding="utf-8"))
                staging.require(vcs["git"]["sha1"] == pack["sha"] and not vcs["git"].get("dirty", False),
                                f"Unexpected unpacked VCS identity for {name}")
                cached = list((registry.cargo_home / "registry/cache").glob(f"*/{archive}"))
                pins = [pin for pin in resolved_lock if pin["name"] == name]
                checksum = packages[name]["cksum"]
                staging.require(len(pins) == len(cached) == 1 and pins[0]["source"] == staging.CRATES_IO
                                and pins[0]["checksum"] == staging.digest(cached[0]) == checksum
                                and f"/archives/{archive}" in registry.requests,
                                f"Missing matching lock, cache or loopback evidence for {name}")

            facade_id = next(entry["id"] for entry in local if entry["name"] == "bffi")
            node = next(node for node in resolution["resolve"]["nodes"] if node["id"] == facade_id)
            expected_features = set(public_features if profile == "all" else facade["features2"]["default"])
            staging.require(set(node["features"]) == expected_features | {"default"},
                            f"Wrong facade features: {node['features']}")
            run(["cargo", "tree", "--locked", "-e", "normal,build,features", *options],
                work, clean_env, log, output=evidence / "graph.txt")
            run(["cargo", "build", "--locked", "--lib", "--bin", "emit", *options], work, clean_env, log)
            target = work / "target/debug"
            run([str(target / "emit")], work, clean_env, log)
            shutil.copyfile(work / "module.json", evidence / "module.json")
            run(["bun", "check.mjs", str(target / "libmsrv_consumer.so"), profile], work, clean_env, log, timeout=30)
            staging.require(staging.digest(lock) == lock_hash, "The locked build changed the fresh lock")
            return {"lock_sha256": lock_hash, "cdylib_sha256": staging.digest(target / "libmsrv_consumer.so")}
        finally:
            if lock.exists():
                shutil.copyfile(lock, evidence / "Cargo.lock")
            write_json(evidence / "loopback.json", {"registry": registry.registry, "requests": registry.requests})


def prove(root, out, candidate, sha, *, install):
    out.mkdir()
    tree = git("rev-parse", "HEAD^{tree}", cwd=root)
    workspace = read_toml(root / "Cargo.toml")["workspace"]
    version = workspace["package"]["version"]
    result = {
        "candidate": candidate, "sha": sha, "tree": tree, "version": version,
        "resolver": workspace["resolver"],
        "source_lock_sha256": staging.digest(root / "Cargo.lock"),
        "slices": {name: {"status": "NOT RUN"} for name in SLICES},
    }
    shutil.copyfile(root / "Cargo.lock", out / "Cargo.lock")
    shutil.copyfile(root / "Cargo.toml", out / "Cargo.toml")
    env = {**os.environ, "RUSTUP_TOOLCHAIN": candidate, "PYTHONDONTWRITEBYTECODE": "1"}
    for key in ("RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTFLAGS", "RUSTDOC", "RUSTDOCFLAGS"):
        env.pop(key, None)
    stage = "toolchain"
    try:
        staging.require(sys.platform == "linux", "This proof requires Linux")
        staging.require(shutil.which("bun"), "Bun is required for the source slices and cdylib smoke")
        if install:
            run(["rustup", "toolchain", "install", candidate, "--profile", "minimal"], root, env, out / "toolchain.log")
        run(["rustc", "-Vv"], root, env, out / "toolchain.log", output=out / "rustc.txt")
        run(["cargo", "-V"], root, env, out / "toolchain.log", output=out / "cargo.txt")
        compiler = (out / "rustc.txt").read_text(encoding="utf-8")
        staging.require(re.search(rf"^release: {re.escape(candidate)}$", compiler, re.MULTILINE),
                        "rustc -Vv disagrees with the exact candidate")
        env["MSRV_HOST"] = re.search(r"^host: (\S+)$", compiler, re.MULTILINE)[1]
        result["host"] = env["MSRV_HOST"]
        result["slices"][stage] = {"status": "PASS"}

        stage = "source"
        run(["bun", "scripts/check-features.ts", str(out)], root, env, out / "source.log", timeout=420)
        staging.require(staging.digest(root / "Cargo.lock") == result["source_lock_sha256"],
                        "The locked source checks changed Cargo.lock")
        result["slices"][stage] = {"status": "PASS"}

        stage = "pack"
        run([sys.executable, ".github/scripts/staged_cargo.py", "pack", version, sha, str(out / "pack")],
            root, env, out / "pack-command.log")
        pack = json.loads((out / "pack/pack.json").read_text(encoding="utf-8"))
        staging.require((pack["version"], pack["sha"], pack["tree"]) == (version, sha, tree),
                        "Pack manifest does not match the input checkout")
        staging.require(sorted(entry["name"] for entry in pack["packages"]) == ["bffi", "bffi-macros"],
                        "Expected two candidate archives")
        for entry in pack["packages"]:
            archive = f"{entry['name']}-{version}.crate"
            normalized = staging.normalized_package(out / "pack" / archive, entry["name"], version, sha)
            staging.require(normalized == entry and entry["rust_version"] == candidate
                            and staging.digest(out / "pack/mirror/archives" / archive) == entry["cksum"],
                            f"Bad normalized manifest or archive digest for {archive}")
        result["slices"][stage] = {"status": "PASS"}

        with tempfile.TemporaryDirectory(prefix="bffi-msrv-consumers-") as temp:
            for profile in ("default", "all"):
                stage = f"consumer-{profile}"
                try:
                    details = prove_consumer(root, out, Path(temp), profile, candidate, pack, env)
                    result["slices"][stage] = {"status": "PASS", **details}
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, KeyError) as error:
                    result["slices"][stage] = {"status": "FAIL", "reason": str(error)}
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, KeyError) as error:
        status = "NOT RUN" if stage == "toolchain" else "FAIL"
        result["slices"][stage] = {"status": status, "reason": str(error)}
    finally:
        write_json(out / "result.json", result)
    return result


def trial_versions(value):
    versions = value.split(",")
    matches = [re.fullmatch(r"1\.([0-9]{2,3})\.(0|[1-9][0-9]*)", version) for version in versions]
    if not all(matches) or not 1 <= len(versions) <= 3:
        raise argparse.ArgumentTypeError("Pass one to three consecutive stable versions as 1.N.P")
    series = [(int(match[1]), int(match[2])) for match in matches]
    if series[0][0] < 88 or any(
        current not in ((minor, patch + 1), (minor + 1, 0))
        for (minor, patch), current in zip(series, series[1:])
    ):
        raise argparse.ArgumentTypeError("Start at or above 1.88.0 and do not skip a stable minor")
    return versions


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True, help="full Git SHA of the clean checkout")
    parser.add_argument("--out", required=True, type=Path, help="new output directory outside checkout")
    parser.add_argument("--trials", type=trial_versions, help="ordered stable minor trial window")
    parser.add_argument("--install-toolchains", action="store_true", help="install exact versions on the authorized runner")
    args = parser.parse_args()
    out = args.out.resolve()
    staging.require(re.fullmatch(r"[0-9a-f]{40}", args.sha) and git("rev-parse", "HEAD") == args.sha,
                    "Input SHA must match the checkout")
    staging.require(not git("status", "--porcelain"), "A clean checkout is required")
    staging.require(not out.is_relative_to(ROOT), "Write evidence outside the checkout")
    out.mkdir(parents=True)
    declared = read_toml(ROOT / "Cargo.toml")["workspace"]["package"]["rust-version"]
    decision = {"base_sha": args.sha, "base_tree": git("rev-parse", "HEAD^{tree}"),
                "declared_version": declared, "trials": args.trials, "results": [],
                "first_complete_pass": None}
    with tempfile.TemporaryDirectory(prefix="bffi-msrv-trial-") as directory:
        for candidate in args.trials or [declared]:
            if args.trials:
                with trial(args.sha, candidate, Path(directory) / candidate) as root:
                    result = prove(root, out / candidate, candidate, git("rev-parse", "HEAD", cwd=root),
                                   install=args.install_toolchains)
            else:
                result = prove(ROOT, out / candidate, candidate, args.sha, install=args.install_toolchains)
            decision["results"].append(result)
            if all(item["status"] == "PASS" for item in result["slices"].values()):
                decision["first_complete_pass"] = candidate
                break

    candidate = decision["first_complete_pass"]
    status = "PASS" if candidate else (
        "FAIL" if any(item["status"] == "FAIL" for result in decision["results"]
                      for item in result["slices"].values()) else "NOT RUN"
    )
    decision["status"] = status
    decision["minimum"] = None
    decision["reason"] = (
        "Review every lower candidate's active host diagnostic and any justified resolver or lock retry. "
        "A complete trial pass is eligible for review; it does not change the declared version."
        if args.trials else "This run checks the declared version. Minimum selection and the full G3 matrix require separate evidence."
    )
    write_json(out / "decision.json", decision)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(summary).open("a", encoding="utf-8") as file:
            file.write(f"### Linux source and packaged MSRV evidence — {status}\n\n")
            for result in decision["results"]:
                file.write(f"- `{result['candidate']}` at `{result['sha']}`: " +
                           ", ".join(f"{name} {item['status']}" for name, item in result["slices"].items()) + "\n")
            file.write(f"\n{decision['reason']}\n")
    if output := os.environ.get("GITHUB_OUTPUT"):
        with Path(output).open("a", encoding="utf-8") as file:
            file.write(f"proof={status}\n")
    print(json.dumps(decision, indent=2))
    return 0 if status == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
