# @z2net/bffi-native

ABI and schema v1 are the default stability candidate in the 0.x series.
For experimental profiles and their limits, see the [type evidence](https://github.com/z2net/bffi-rs/blob/dev/main/docs/TYPE-SUPPORT.md).

**Experimental 0.x.** Development uses Bun 1.5.0 and Rust 1.98.0. Bun 1.4.2 is the minimum runtime target. The generated API checks the manifest hash against the loaded library. Keep the loader and platform packages at matching versions. Use `using api = await createNative()` to release registered JS resources. A raw library path must be trusted.

The [bffi-rs](https://github.com/z2net/bffi-rs) reference native
module, distributed with the napi-rs-style platform-package
layout: this main package is pure TypeScript; every platform
ships as its own npm package carrying the prebuilt cdylib.
The package manager selects host binaries through `optionalDependencies`.

**Bun only** (runtime >= 1.4.2; release toolchain is Bun 1.5.0).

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

The Rust source is `crates/bffi-native` in the repository - a
minimal cdylib expanding the runtime ABI
(`bffi_build::bffi_runtime_abi!()`) with a deliberately tiny surface
(one function per boundary path):

| Export | Rust | Boundary path |
| --- | --- | --- |
| `add(a, b) -> u32` | primitives | the `__ret` out-parameter |
| `shout(name) -> string` | `&str` -> `String` | cstring parameter in; string return through the transient-buffer pair |
| `version() -> string` | static string | buffer return |

The [platform workflow](https://github.com/z2net/bffi-rs/blob/main/.github/workflows/release-platform.yml)
targets all eight triples and uses `bffi pack` to assemble each binary,
its platform constraints and an integrity digest. The musl jobs use
musl-tools and dynamic linking. Build coverage alone does not establish
installation or execution on each host.

Publish and verify all eight exact platform versions before the main
package. A missing optional package can leave an apparently successful
installation without a usable binary.

## Usage

```ts
import { createNative } from "@z2net/bffi-native";

using native = await createNative(); // resolves + dlopens the platform binary

native.add(3, 4);        // => 7
native.shout("bffi");    // => "HELLO bffi!"
native.version();        // installed native version
```

`createNative()` looks up its platform dependency from the installed
`@z2net/bffi-native` module, so launching from another working directory
keeps the same dependency. The resolver checks the packaged digest
when present. The generated API then checks the ABI and exports hash.

An explicit trusted path bypasses package resolution. For custom lookup,
`resolvePlatformBinary` still defaults to the current working directory
and accepts `from` to select a different project.

Linux defaults to GNU, including `libc: "auto"`. The resolver does not
detect musl. On a musl host select the musl package explicitly from a
project where it is directly resolvable. This requires separate verification
on a real musl host.

```ts
import { resolvePlatformBinary } from "@z2net/bffi";
import { createNative } from "@z2net/bffi-native";

const path = await resolvePlatformBinary("@z2net/bffi-native", {
  binary: "bffi_native",
  from: import.meta.dir,
  libc: "musl",
});
using native = await createNative(path);
```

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

Run in the bffi-rs checkout after `bun install --frozen-lockfile`. This example targets Windows x64.

```sh
bun run build
bun run check:generated
bun run bffi pack --src target/release/bffi_native.dll \
  --triple win32-x64-msvc --name @z2net/bffi-native
```

The loader JSON (`crates/bffi-native/.bffi/bffi.api.json`) is emitted
by the crate's `emit-json` binary from the single `ModuleDef`
aggregation; `packages/native/src/api.gen.ts` is generated from it.

## License

MIT - see [LICENSE](./LICENSE).
