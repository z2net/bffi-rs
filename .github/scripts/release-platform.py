"""Validate Darwin builds locally and all downloaded payloads before publication."""
import hashlib
import json
import re
import struct
import subprocess
import sys
from pathlib import Path


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def manifest(path):
    return json.loads((path / "package.json").read_text())


def inspect_darwin(binary, cpu):
    def tool(*args):
        return subprocess.check_output(["xcrun", *args, str(binary)], text=True).strip()

    arch = "arm64" if cpu == "arm64" else "x86_64"
    require(tool("lipo", "-archs") == arch, "Wrong Darwin architecture")
    require("DYLIB" in tool("otool", "-hv").split(), "Expected MH_DYLIB")
    commands = tool("otool", "-l")
    require(re.search(r"cmd LC_VERSION_MIN_MACOSX\b|cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (1|MACOS)\b",
                      commands), "Expected macOS load commands")
    # The first entry is LC_ID_DYLIB (its own install name), not a dependency.
    dependencies = tool("otool", "-L").splitlines()[2:]
    require(dependencies and all(line.strip().startswith(("/usr/lib/", "/System/Library/"))
                                 for line in dependencies), "Unexpected Darwin dependencies")
    controls = json.loads(Path("packages/native/src/bffi.api.json").read_text())["controls"]
    required = {"_bffi_contract_probe_v2"} | {"_bffi_full1_" + control for control in controls}
    missing = required - set(tool("nm", "-gUj").splitlines())
    require(not missing, f"Missing ABI exports: {sorted(missing)}")


def verify(directory, name, version, source=None):
    pkg = manifest(directory)
    system, arch, *abi = name.removeprefix("@z2net/bffi-native-").split("-")
    cpu = "arm64" if arch == "aarch64" else arch
    require(pkg["name"] == name and pkg["version"] == version and pkg["os"] == [system]
            and pkg["cpu"] == [cpu], f"Wrong manifest for {name}")
    if system == "linux":
        require(pkg["libc"] == ["musl" if abi == ["musl"] else "glibc"], f"Wrong libc for {name}")
    binary = directory / {"linux": "libbffi_native.so", "win32": "bffi_native.dll",
                          "darwin": "libbffi_native.dylib"}[system]
    require(pkg["main"] == "index.js" and (directory / "index.js").stat().st_size, "Missing shim")
    data = binary.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    require(data and pkg["integrity"] == "sha256-" + digest, f"Bad integrity for {name}")
    # Match staged-platform.ts on the downloaded bytes, before any registry write.
    arm = cpu == "arm64"
    if system == "linux":
        require(data.startswith(b"\x7fELF\x02\x01") and
                struct.unpack_from("<H", data, 18)[0] == (183 if arm else 62), "Wrong ELF target")
    elif system == "win32":
        offset = struct.unpack_from("<I", data, 0x3c)[0]
        require(data.startswith(b"MZ") and struct.unpack_from("<IH", data, offset) ==
                (0x4550, 0xaa64 if arm else 0x8664), "Wrong PE target")
    else:
        require(struct.unpack_from("<II", data) == (0xfeedfacf, 0x0100000c if arm else 0x01000007),
                "Wrong Mach-O target")
    if source:
        require(data == source.read_bytes(), "Packed library differs from target")
        inspect_darwin(binary, cpu)
    print(name, version, digest)


pins = manifest(Path("packages/native"))["optionalDependencies"]
require(len(pins) == 8 and set(pins.values()) == {manifest(Path("."))["version"]}, "Expected eight pins")
if len(sys.argv) == 3:
    package = "bffi-native-" + sys.argv[1]
    name = "@z2net/" + package
    verify(Path("platform") / package, name, pins[name], Path(sys.argv[2]))
else:
    root = Path("payloads")
    require({p.name for p in root.iterdir()} == {n.replace("@z2net/", "npm-") for n in pins},
            "Unexpected platform artifact set")
    for name, version in pins.items():
        verify(root / name.replace("@z2net/", "npm-"), name, version)
