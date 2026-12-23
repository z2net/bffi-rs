# Local package and downstream acceptance

Use a clean Git checkout of the candidate with Bun 1.5.0, Rust 1.98.0,
Git, tar and a native C/C++ toolchain. Use the host architecture throughout.
Keep the input archive and JSON output outside the checkout. The runner
records the Git index tree and rejects unstaged changes and untracked files.
Use a fresh checkout to exclude ignored build products.

Download the [owned examples snapshot](https://codeload.github.com/z2net/bffi-examples/tar.gz/b85cb214d787a5a5f322cfa4106092e23727870f)
as `../examples.tar.gz`. The runner verifies its SHA256
`d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6`
before extraction. If GitHub repacks it, review the actual sources and
revision before changing the pin. Never substitute a floating branch.

```sh
bun install --frozen-lockfile --ignore-scripts
python3 .github/scripts/check-release.py
bun --no-install scripts/distribution/accept.ts ../examples.tar.gz > ../accept.json
```

Rust dependencies include bundled SQLite. Cargo needs a populated cache or
access to its normal registry. With a populated cache set `CARGO_NET_OFFLINE=true`.
No package token is needed. Use a clean developer environment without
registry credentials or custom registry routing.

## Evidence by host

The table records this Linux rehearsal. Run the same command on each matching
host and retain its JSON separately. The build column covers the local cdylib
and platform package. The install column includes clean resolution, CLI proof,
generic and generated calls. The last column covers the moved executable
and its library. Cross compilation alone cannot fill the last two columns.

| Platform package suffix | Required execution host | Build | Install and call | Standalone |
|---|---|---|---|---|
| linux-x64-gnu | x86_64 glibc Linux, GCC | PASS | PASS | PASS |
| linux-arm64-gnu | aarch64 glibc Linux, GCC | NOT RUN | NOT RUN | NOT RUN |
| linux-x64-musl | x86_64 musl Linux, musl GCC | NOT RUN | NOT RUN | NOT RUN |
| linux-arm64-musl | aarch64 musl Linux, musl GCC | NOT RUN | NOT RUN | NOT RUN |
| win32-x64-msvc | x64 Windows, MSVC and Windows SDK | NOT RUN | NOT RUN | NOT RUN |
| win32-arm64-msvc | ARM64 Windows, native ARM64 MSVC and SDK | NOT RUN | NOT RUN | NOT RUN |
| darwin-x64 | Intel Mac, Xcode command line tools | NOT RUN | NOT RUN | NOT RUN |
| darwin-aarch64 | Apple silicon Mac, Xcode command line tools | NOT RUN | NOT RUN | NOT RUN |

For musl use native musl builds of Bun and Rust with
`RUSTFLAGS="-C target-feature=-crt-static"` for dynamic cdylibs. Linux needs
readable `/proc/self/maps` to compare Bun libc with the Rust host. The runner
uses explicit musl resolution and passes the verified path to createNative.
Default Linux resolution still selects GNU. The existing
[build-platform matrix](../../.github/workflows/release-platform.yml) builds
musl on GNU and Intel macOS on Apple silicon. No distribution-wide support
claim follows from those builds.

## What the command measures

1. Build the reference library and use `bffi pack` with the host triple.
   Record SHA256 for the binary and four local tarballs, including the CLI.
2. Serve the tarballs from a temporary read-only registry on 127.0.0.1.
   First withhold the host dependency. Require a missing-package diagnostic
   and unchanged lockfile. Restore the package in a second registry and
   install into a new directory with a fresh cache. Optional packages for
   other platforms intentionally return 404. Confirm all four downloads,
   versions and installed binary bytes. This exercises consumer recovery.
   It does not simulate registry permissions or resume a remote publication.
3. Run the installed CLI with `inspect --library`, verify ABI and exports
   hash, invoke both loaders from a different working directory, then move
   a `bun build --compile --bytecode` executable and sidecar and invoke again.
4. In the temporary copy only, patch Cargo to the local bffi crate, update
   its lock entry and verify both Rust crate paths. Build with `--locked`.
   Each emitter refreshes its manifest and the installed CLI generates TS.
   The pinned tests consume the enclosing installation without installing
   the examples' published dependency ranges. Each suite runs in its own
   process. Require the exact JUnit counts and zero skips and failures.

The Linux run covers SQLite (5), async (13), event loop (6), callbacks (5),
Workers (3), records (12), streams (15) and errors (8). The scheduler and
Worker checks use their real event loops. The examples' v1 typed errors do
not prove v2 error transport.

For Wry use an interactive Windows desktop with WebView2 and append
`--wry` before the output redirection. The two GUI tests cover pipeline
startup, IPC, evaluation and close/poll-exit. The pinned example creates
its window loop off the main thread and only enables this on Windows.
Elsewhere Wry is excluded in the temporary workspace and reported NOT RUN.
A successful default exit does not certify GUI behavior.

JSON on stdout reports the candidate tree, package hashes, toolchain,
examples commit, resolved Cargo lock hash and step results. stderr contains
build and test progress. A failed check exits nonzero. Dependent steps
remain NOT RUN. Keep reports outside Git. On recovery, review the missing
artifact, restore the exact package set and rerun with a fresh consumer.
Do not silently rewrite a user's existing lockfile.
