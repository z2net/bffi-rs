# Local package and downstream acceptance

Use a clean Git checkout of the candidate with Bun 1.5.0, Rust 1.98.0,
Git, tar and a native C/C++ toolchain. Use the host architecture throughout.
Keep the input archive and JSON output outside the checkout. The runner
records the Git commit and tree before and after the rehearsal. It rejects
staged changes, unstaged changes and untracked files. Compare both reported
identifiers to the intended candidate before recording results.

Download the [owned examples snapshot](https://codeload.github.com/z2net/bffi-examples/tar.gz/b85cb214d787a5a5f322cfa4106092e23727870f)
as `../examples.tar.gz`. The runner verifies its SHA256
`d98b813ccf55dadf5eca39fe66b3550ff62787ed0acb83dab115c9bf3dab9fb6`
before extraction. If GitHub repacks it, review the actual sources and
revision before changing the pin. Never substitute a floating branch.

```sh
bun install --frozen-lockfile --ignore-scripts
python3 .github/scripts/check-release.py --candidate-sha "$(git rev-parse HEAD)" --rc
bun scripts/test-native.ts --v2-only
bun packages/bffi/test/testdata/owner-scale.ts after 2 20
bun --no-install scripts/distribution/accept.ts ../examples.tar.gz > ../accept.json
```

Rust dependencies include bundled SQLite. Cargo needs a populated cache or
access to its normal registry. With a populated cache set `CARGO_NET_OFFLINE=true`.
No package token is needed. Use a clean developer environment without
registry credentials or custom registry routing.

## Reuse verified host builds

From the same clean checkout, after the reference build and the native v2
runner have written `target/reference-artifacts.json` and
`target/v2-artifacts.json`, run:

```sh
bun --no-install scripts/distribution/accept.ts ../examples.tar.gz --reuse-native
```

The runner uses the CI verifier for both manifests. It checks the candidate,
build configuration, toolchain, host and bytes before consuming the reference
cdylib and base v2 fixture. An incompatible or missing manifest fails the
requested step. Omitting the flag retains the independent build path.
The downstream Cargo graph is built separately.

## Evidence by host

Use one report per candidate and host. Record build, pack, install, ABI/hash
inspection, actual calls, installed ABI v2, Worker, relocated standalone,
downstream and Wry separately. Successful cross compilation counts as build
evidence. An installed runtime PASS requires successful calls on the matching
Bun platform, architecture and libc with the installed package set.

| Platform package suffix | Required execution host |
|---|---|
| linux-x64-gnu | x86_64 glibc Linux, GCC |
| linux-arm64-gnu | aarch64 glibc Linux, GCC |
| linux-x64-musl | x86_64 musl Linux, musl GCC |
| linux-arm64-musl | aarch64 musl Linux, musl GCC |
| win32-x64-msvc | x64 Windows, MSVC and Windows SDK |
| win32-arm64-msvc | ARM64 Windows, native ARM64 MSVC and SDK |
| darwin-x64 | Intel Mac, Xcode command line tools |
| darwin-aarch64 | Apple silicon Mac, Xcode command line tools |

For musl use native musl builds of Bun and Rust with
`RUSTFLAGS="-C target-feature=-crt-static"` for dynamic cdylibs. Linux needs
readable `/proc/self/maps` to compare Bun libc with the Rust host. The runner
uses explicit musl resolution and passes the verified path to createNative.
Default Linux resolution still selects GNU. The existing
[build-platform matrix](../../.github/workflows/release-platform.yml) builds
musl on GNU and Intel macOS on Apple silicon. Record those as build evidence.

## What the command measures

1. Build the reference library into a fresh output directory and use
   `bffi pack` with the host triple. Record SHA256 for the binary and four
   local tarballs, including the CLI.
2. Serve the tarballs from a temporary read-only registry on 127.0.0.1.
   First withhold the host dependency. Require a missing-package diagnostic
   and unchanged lockfile. Restore the package in a second registry and
   install into a new directory with a fresh cache. Optional packages for
   other platforms intentionally return 404. Confirm all four downloads,
   the platform pin, installed package metadata and installed binary bytes.
3. Run the installed CLI with `inspect --library`, verify ABI and exports
   hash, and invoke both loaders from a different working directory.
4. Build the fixed ABI v2 fixture into its own fresh Cargo target. Verify
   the consumer resolves `@z2net/bffi` inside the clean installation. Load
   the emitter's manifest and fixture library through that package and
   require both the synchronous call and native async completion to return 42.
5. Move a `bun build --compile --bytecode` executable and its sidecar, verify
   the sidecar digest and invoke both loaders again.
6. In the temporary copy only, patch Cargo to the local bffi crate, update
   its lock entry and verify both Rust crate paths. Build with `--locked`.
   Each emitter refreshes its manifest and the installed CLI generates TS.
   The pinned tests consume the enclosing installation without installing
   the examples' published dependency ranges. Each suite runs in its own
   process. Require the exact JUnit counts and zero skips and failures.
   The report includes the downstream emitters' and libraries' SHA256 digests.

The downstream suites cover SQLite (5), async (13), event loop (6),
callbacks (5), Workers (3), records (12), streams (15) and errors (8).
Keep the workspace ABI v2 report and the short two-Worker result alongside
the distribution JSON. The Worker script checks fixed sync, async, callback
and pull stream values, then waits for both Workers to close.

For Wry use an interactive Windows desktop with WebView2:

```powershell
bun --no-install scripts/distribution/accept.ts ../examples.tar.gz --wry > ../accept-wry.json
```

Record whether the real `bffi wry` window opened. Require both pinned tests
to pass with zero skips. They check the IPC replies `{"pong":"ping"}` and
`{"pong":"eval"}`, close the window and handler, and require
`webview_poll_exit()` to report clean shutdown. Use the existing timeouts.
Record Wry as NOT RUN when the desktop session or WebView2 is unavailable.
The default command excludes Wry when preparing the examples workspace.

JSON on stdout records candidate commit and tree, intended and installed
package versions, tarball and installed manifest hashes, the resolved platform
library path and hash, toolchains, examples commit and archive hash, and the
candidate, fixture, original examples and resolved examples Cargo lock hashes.
Temporary paths identify what was checked during that run.

Use PASS for completed operations, FAIL for errors or mismatches, and
NOT RUN for unavailable prerequisites. The separate Worker command needs its
own result for the same candidate. Keep reports outside Git. A failed check
exits nonzero and leaves dependent checks pending. Rerun with a fresh consumer
and package cache when recovering an incomplete installation.
