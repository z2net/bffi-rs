#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Pack and consume candidate crates through a read-only Cargo sparse mirror."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import threading
import tomllib
from urllib.parse import unquote
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
INTERNAL = {"bffi", "bffi-macros", "bffi-native"}
CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def index_key(name):
    name = name.lower()
    if len(name) < 4:
        prefix = str(len(name)) if len(name) < 3 else f"3/{name[0]}"
    else:
        prefix = f"{name[:2]}/{name[2:4]}"
    return f"{prefix}/{name}"


def read_url(url):
    with urlopen(url, timeout=30) as response:
        return response.read()


def write_index(directory, name, entries):
    path = directory / "index" / index_key(name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in entries), encoding="utf-8")


def cache_upstream(directory, locked, *, external=False):
    by_name = {}
    for package in locked:
        source = package.get("source")
        if source is None:
            continue
        name = package["name"]
        require(source == CRATES_IO, f"Unexpected source in the candidate lock: {source}")
        if external and name in INTERNAL:
            continue
        require(name not in INTERNAL, f"{name} must come from the candidate checkout")
        by_name.setdefault(name, {})[package["version"]] = package["checksum"]

    def cache(item):
        name, pins = item
        index = directory / "index" / index_key(name)
        entries = {}
        if index.exists():
            for line in index.read_bytes().splitlines():
                row = json.loads(line)
                entries[row["vers"]] = row
        missing = pins.keys() - entries.keys()
        if missing:
            lines = read_url("https://index.crates.io/" + index_key(name)).splitlines()
            entries.update((row["vers"], row) for line in lines if (row := json.loads(line))["vers"] in missing)
        require(all(entries.get(version, {}).get("cksum") == checksum for version, checksum in pins.items()),
                f"Index/lock checksum mismatch for {name}")
        for version, checksum in pins.items():
            archive = f"{name}-{version}.crate"
            path = directory / "archives" / archive
            if path.exists():
                require(digest(path) == checksum, f"Bad cached archive: {archive}")
                continue
            data = read_url(f"https://static.crates.io/crates/{name}/{archive}")
            require(hashlib.sha256(data).hexdigest() == checksum, f"Bad upstream archive: {archive}")
            path.write_bytes(data)
        write_index(directory, name, entries.values())

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(cache, by_name.items()))


def extend_mirror(outDir, lockPath):
    """Add only locked third-party dependencies from a downstream Cargo.lock."""
    with Path(lockPath).open("rb") as file:
        cache_upstream(Path(outDir).resolve() / "mirror", tomllib.load(file)["package"], external=True)


@dataclass
class Mirror:
    registry: str
    cargo_home: Path
    requests: list[str] = field(default_factory=list)

    def env(self):
        # Give Cargo a fresh cache and the source replacement written by mirror().
        env = {key: value for key, value in os.environ.items() if not key.startswith("CARGO_")}
        return {**env, "CARGO_HOME": str(self.cargo_home)}


@contextmanager
def mirror(outDir, cargoHome):
    """Serve the mirror produced by pack(). cargoHome must be a fresh directory."""
    directory = Path(outDir).resolve() / "mirror"
    require((directory / "index").is_dir() and (directory / "archives").is_dir(), "Missing sparse mirror")
    home = Path(cargoHome).resolve()
    home.mkdir(parents=True, exist_ok=True)
    require(not any(home.iterdir()), "Cargo home must be empty")
    requests = []

    class Handler(SimpleHTTPRequestHandler):
        def send_head(self):
            # Expose only files in the two sparse registry routes. Never list directories.
            paths = unquote(self.path).split("/")
            if paths == ["", "index", "config.json"]:
                body = json.dumps({"dl": f"{origin}/archives/{{crate}}-{{version}}.crate"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command == "GET":
                    self.wfile.write(body)
                return None
            if len(paths) > 2 and paths[1] in {"index", "archives"} and all(
                p and p not in {".", ".."} and ("." not in p or p.endswith(".crate"))
                and all(c.isascii() and (c.isalnum() or c in "+-_.") for c in p)
                for p in paths[2:]
            ) and (directory.joinpath(*paths[1:])).is_file():
                if self.command == "GET":
                    requests.append(self.path)
                return super().send_head()
            self.send_error(404)
            return None

        def log_message(self, *_):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(directory))) as server:
        origin = f"http://127.0.0.1:{server.server_port}"
        registry = f"sparse+{origin}/index/"
        (home / "config.toml").write_text(
            '[source.crates-io]\nreplace-with = "bffi-staged"\n'
            f'[source.bffi-staged]\nregistry = "{registry}"\n', encoding="utf-8",
        )
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield Mirror(registry, home, requests)
        finally:
            server.shutdown()
            thread.join()


def normalized_package(path, name, version, sha):
    prefix = f"{name}-{version}"
    with tarfile.open(path, "r:gz") as tar:
        def read(name):
            with tar.extractfile(f"{prefix}/{name}") as file:
                return file.read()
        vcs = json.loads(read(".cargo_vcs_info.json"))
        require(vcs["git"]["sha1"] == sha and not vcs["git"].get("dirty", False), f"Bad VCS metadata: {path.name}")
        require(vcs["path_in_vcs"] == f"crates/{name}", f"Bad crate path: {path.name}")
        manifest = tomllib.loads(read("Cargo.toml").decode("utf-8"))

    package = manifest["package"]
    require((package["name"], package["version"]) == (name, version), f"Bad package identity: {path.name}")
    dependencies = []
    for target, tables in [(None, manifest), *manifest.get("target", {}).items()]:
        for table, kind in (("dependencies", "normal"), ("build-dependencies", "build"), ("dev-dependencies", "dev")):
            for dep_name, dependency in tables.get(table, {}).items():
                dep = {"version": dependency} if isinstance(dependency, str) else dependency
                require(not ({"path", "git", "registry", "registry-index"} & dep.keys()),
                        f"Unpublishable normalized dependency: {name}/{dep_name}")
                dependencies.append({
                    "name": dep_name, "req": dep["version"], "features": dep.get("features", []),
                    "optional": dep.get("optional", False), "default_features": dep.get("default-features", True),
                    "target": target, "kind": kind, "registry": None, "package": dep.get("package"),
                })

    if name == "bffi":
        macros = [dep for dep in dependencies if dep["name"] == "bffi-macros" and dep["kind"] == "normal"]
        require(len(macros) == 1, "The facade must resolve one macros crate")
        if version == "0.3.0-rc.1":
            require(macros[0]["req"] == f"={version}", "The normalized RC facade must pin macros exactly")
    features = manifest.get("features", {})
    return {
        "name": name, "vers": version, "deps": dependencies, "cksum": digest(path), "yanked": False,
        "features": {}, "features2": features, "v": 2, "links": package.get("links"),
        "rust_version": package["rust-version"],
    }


def run(args, cwd, env, log):
    result = subprocess.run(args, cwd=cwd, env=env, check=False, text=True, capture_output=True)
    with log.open("a", encoding="utf-8") as file:
        file.write(f"$ {' '.join(args)}\n{result.stdout}{result.stderr}\n")
    require(result.returncode == 0, f"{args[:2]} failed ({result.returncode}); see {log}")
    return result.stdout


def pack(version, sha, outDir):
    """Retain two .crate files, their sparse mirror and a pack manifest in outDir."""
    out = Path(outDir).resolve()
    command = ["python3", str(ROOT / ".github/scripts/check-release.py"), "--candidate-sha", sha]
    if version == "0.3.0-rc.1":
        command.append("--rc")
    subprocess.run(command, cwd=ROOT, check=True)
    require(json.loads((ROOT / "package.json").read_text())["version"] == version, "Pack version differs from checkout")
    require(shutil.which("cargo"), "Cargo is required to pack the candidate crates")
    require(not out.exists() or (out.is_dir() and not any(out.iterdir())), "Pack output must be empty")
    out.mkdir(parents=True, exist_ok=True)
    directory = out / "mirror"
    (directory / "index").mkdir(parents=True)
    (directory / "archives").mkdir()

    with (ROOT / "Cargo.lock").open("rb") as file:
        cache_upstream(directory, tomllib.load(file)["package"])
    entries = []
    with tempfile.TemporaryDirectory(prefix="bffi-cargo-pack-") as tmp, mirror(out, Path(tmp) / "cargo") as registry:
        target = Path(tmp) / "target"
        for name in ("bffi-macros", "bffi"):
            archive = f"{name}-{version}.crate"
            # Facade resolution sees the local macros entry already written below.
            run(["cargo", "package", "-p", name, "--locked", "--no-verify", "--target-dir", str(target)],
                ROOT, registry.env(), out / "pack.log")
            path = out / archive
            shutil.copyfile(target / "package" / archive, path)
            entry = normalized_package(path, name, version, sha)
            shutil.copyfile(path, directory / "archives" / archive)
            write_index(directory, name, [entry])
            entries.append(entry)
    for entry in entries:
        archive = f"{entry['name']}-{version}.crate"
        require(digest(out / archive) == digest(directory / "archives" / archive) == entry["cksum"],
                f"Archive changed during pack: {archive}")
    manifest = {
        "version": version, "sha": sha,
        "tree": subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=ROOT, text=True).strip(),
        "packages": entries,
    }
    (out / "pack.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def verify(version, sha, outDir):
    """Resolve and compile the two packaged crates as an independent source consumer."""
    out = Path(outDir).resolve()
    manifest = json.loads((out / "pack.json").read_text())
    require((manifest["version"], manifest["sha"]) == (version, sha), "Mismatch in packed candidate identity")
    for entry in manifest["packages"]:
        archive = f"{entry['name']}-{version}.crate"
        require(digest(out / archive) == digest(out / "mirror/archives" / archive) == entry["cksum"],
                f"Packed archive checksum changed: {archive}")

    with tempfile.TemporaryDirectory(prefix="bffi-cargo-consumer-") as tmp, mirror(out, Path(tmp) / "cargo") as registry:
        work = Path(tmp) / "consumer"
        (work / "src").mkdir(parents=True)
        (work / "Cargo.toml").write_text(
            '[package]\nname = "bffi-staged-smoke"\nversion = "0.0.0"\nedition = "2024"\n'
            f'[dependencies]\nbffi = "={version}"\n', encoding="utf-8",
        )
        (work / "src/main.rs").write_text('#[bffi::bffi]\nfn add(a: u32, b: u32) -> u32 { a + b }\n'
                                         'fn main() { assert_eq!(add(20, 22), 42); }\n', encoding="utf-8")
        env = registry.env()
        log = out / "verify.log"
        meta = json.loads(run(["cargo", "metadata", "--format-version", "1"], work, env, log))
        local = [p for p in meta["packages"] if p["name"] in INTERNAL]
        require(sorted(p["name"] for p in local) == ["bffi", "bffi-macros"], "Expected one facade and one macros crate")
        for package in local:
            require(package["version"] == version and package["source"] == CRATES_IO,
                    f"Unexpected Cargo source identity for {package['name']}")
            source_path = Path(package["manifest_path"]).resolve()
            require(source_path.is_relative_to(registry.cargo_home / "registry/src"),
                    f"Unexpected source path for {package['name']}")
            require(f"/archives/{package['name']}-{version}.crate" in registry.requests,
                    f"Missing loopback archive request for {package['name']}")
        lock = work / "Cargo.lock"
        shutil.copyfile(lock, out / "consumer.Cargo.lock")
        lock_checksum = digest(lock)
        resolved = tomllib.loads(lock.read_text())
        for entry in manifest["packages"]:
            matches = [p for p in resolved["package"] if p["name"] == entry["name"]]
            require(len(matches) == 1 and matches[0]["checksum"] == entry["cksum"],
                    f"Cargo resolution checksum mismatch for {entry['name']}")
        (out / "consumer-metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
        run(["cargo", "run", "--locked"], work, env, log)
        require(digest(lock) == lock_checksum, "Source smoke changed the resolved Cargo lock")
        (out / "consumer-requests.json").write_text(json.dumps(registry.requests, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("pack", "verify"):
        sub = commands.add_parser(command)
        sub.add_argument("version")
        sub.add_argument("sha")
        sub.add_argument("outDir", type=Path)
    extend = commands.add_parser("extend")
    extend.add_argument("outDir", type=Path)
    extend.add_argument("lockPath", type=Path)
    serve = commands.add_parser("run")
    serve.add_argument("outDir", type=Path)
    serve.add_argument("child", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.command == "extend":
        extend_mirror(args.outDir, args.lockPath)
    elif args.command == "run":
        if not args.child:
            parser.error("run requires a command after outDir")
        with tempfile.TemporaryDirectory(prefix="bffi-cargo-mirror-") as tmp, mirror(args.outDir, tmp) as registry:
            env = {**registry.env(), "BFFI_STAGED_CARGO_REGISTRY": registry.registry}
            exit_code = subprocess.run(args.child, env=env, check=False).returncode
            print(json.dumps({"mode": "stage-local", "cargoRequests": registry.requests}), flush=True)
            raise SystemExit(exit_code)
    else:
        (pack if args.command == "pack" else verify)(args.version, args.sha, args.outDir)
