# @z2net/bffi-native

**0.3.0 is an unpublished candidate for stable release.** Bun 1.5.x is primary
(pin 1.5.0), with best-effort 1.4.x support from 1.4.2. Rust 1.88.0
is the declared source minimum. Linux source and packaged consumer checks
passed on `fb24baf` in [PR CI 52497102260](https://github.com/z2net/bffi-rs/actions/runs/52497102260).
Development pins Rust 1.98.0. Prebuilt users need no Rust toolchain.

New bindings select **full-1** (ABI 2, schema 3, wire 3, E2).
Keep config `bffi: 1`. Omitted `abi` selects 2. For a v1 project add
`abi: 1` to its config, use `--abi 1` for standalone CLI commands and
`load(oldSource, oldPath, { abi: 1 })` for legacy JSON text. Leave old
descriptors and generated `createApiFromJson` imports intact. Conflicting
selections fail. There is no automatic downgrade. Only open trusted local
libraries. Their initializers run before a probe can reject them.

The [bffi-rs](https://github.com/z2net/bffi-rs) reference native
module, distributed with the napi-rs-style platform-package
layout: this main package is pure TypeScript; every platform
ships as its own npm package carrying the prebuilt cdylib.
The package manager selects host binaries through `optionalDependencies`.

**Bun only** (runtime >= 1.4.2; release toolchain is Bun 1.5.0).

The reference binding targets full-1. For local acceptance install the
staged wrapper and matching host tarball from one build. Each target
still needs install, load and execution evidence for this candidate.

## The package family

| Package | Platform | Binary inside (artifact convention) |
| --- | --- | --- |
| `@z2net/bffi-native` | - (this package, pure TS) | - |
| `@z2net/bffi-native-win32-x64-msvc` | Windows x64 | `bffi_native.dll` |
| `@z2net/bffi-native-win32-arm64-msvc` | Windows arm64 | `bffi_native.dll` |
| `@z2net/bffi-native-linux-x64-gnu` | Linux x64 (glibc) | `libbffi_native.so` |
| `@z2net/bffi-native-linux-x64-musl` | Linux x64 (musl) | `libbffi_native.so` |
| `@z2net/bffi-native-linux-arm64-gnu` | Linux arm64 (glibc) | `libbffi_native.so` |
| `@z2net/bffi-native-linux-arm64-musl` | Linux arm64 (musl) | `libbffi_native.so` |
| `@z2net/bffi-native-darwin-aarch64` | macOS arm64 | `libbffi_native.dylib` |
| `@z2net/bffi-native-darwin-x64` | macOS x64 | `libbffi_native.dylib` |

This package pins all eight platform packages in
`optionalDependencies` with EXACT versions (no caret - a loose pin
would let npm pair a JS update with a stale binary). Selection depends on
`os`, `cpu`, Linux `libc` and package manager settings.

32-bit systems (i686, armv7) are NOT supported: Bun itself ships
64-bit builds only.

## Where the binary comes from

The reference cdylib in `crates/bffi-native` exposes direct u32 add,
framed shout and version, plus roundtrip with a declared reusable JS
string handler. Its legacy symbols serve a separate ABI 1 aggregation.

The [platform workflow](https://github.com/z2net/bffi-rs/blob/main/.github/workflows/release-platform.yml)
targets all eight triples and uses `bffi pack` to assemble each binary,
its platform constraints and an integrity digest. The musl jobs use
musl-tools and dynamic linking. Build coverage alone does not establish
installation or execution on each host.

## Usage

```ts
import { manageSession } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";

// Requires a matching generated package and its verified platform binary.
const api = await createNative();
const session = manageSession(api);
try {
  session.run(a => {
    const ticket = a.callbacks.bind("handler", text => text === "ping" ? "pong" : "unexpected");
    try {
      console.log(a.add(20, 22), a.shout("Bun"), a.version(), a.roundtrip(ticket));
    } finally {
      a.callbacks.revoke(ticket);
    }
  });
} finally {
  while (await session.close({ pump: api.pump, timeoutMs: 500 }) !== "closed") {
    // In a host, report outstanding work and schedule another drain on this owner.
    await Bun.sleep(10);
  }
}
```

Automatic lookup starts from the installed package and requires a platform
digest. ABI 2 Linux detection checks mapped libc in /proc/self/maps.
On ambiguity use `createNative(undefined, { libc: "musl" })` or specify
`"glibc"` for a known GNU host. The loader never tries both. Passing
a trusted explicit library path bypasses package selection and integrity.
The expected version is 0.3.0. Execution on all eight hosts is pending.

## Missing platform dependency

Check the exact package named by the error, its pinned version in
`@z2net/bffi-native/package.json` and the installer's optional dependency
settings. Confirm the version is available in your trusted registry.
A lockfile produced during a partial release can omit that package even
after a repeat install. Reproduce in a fresh project with the same exact
versions, then compare the resolved dependencies and review any lockfile
update before applying it. Keep the original lockfile for rollback.
The loader never installs packages or changes the lockfile.

## Rebuilding locally

From the repository root, regenerate only from the production emitter.

```sh
bun install --frozen-lockfile --ignore-scripts
cargo build --locked --release -p bffi-native
cargo run --locked --release -p bffi-native --bin emit-json
bun --no-install crates/bffi-native/.bffi/reference.ts write
bun --no-install crates/bffi-native/.bffi/reference.ts check
bun check --no-script -p .github/scripts/tsconfig.json
```

Review the emitted full.api.json against packages/native/src/bffi.api.json
and its generated sibling api.gen.ts. Preserve the crate's v1 goldens.

## License

MIT - see [LICENSE](./LICENSE).
