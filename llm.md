# Using bffi-rs in an application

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

Use `inspectContract(path)` for static review. Pass original text to
`generate(source)` or `load(source, library)`. A generated module exports
`load(library)`, `contract`, `Api` and `Types`. For a trusted plugin require
`trust: "explicit"` and allowlist every manifest. Check [regeneration](docs/CONTRIBUTING.md#reference-generation)
and [V11–V15](docs/TYPE-SUPPORT.md#full-1-availability) before proposing code.

An alias shares one ticket. Clone uses Rust Clone, retain shares state.
Send only a destination-bound handoff between Workers. Transfer closes the
source at export, take/box consume on admission. An expired weak upgrades
to null, stale tickets fail. Iterate iter synchronously and push/pull
asynchronously. Only `closed` acknowledges cleanup after pumping.
Use [fast-1](docs/FAST-1.md) only for its matching image. Keep batch
errors per row and release pool leases explicitly. The [profiler](scripts/profiling/README.md)
does not establish a speedup. GP is inconclusive. G4 and G5 are NOT RUN.
[RC staging](docs/CI-CD.md#candidate-evidence) did not finish packaging.
Use local 0.3.0 sources pending publication and recheck the exact build.

Use generated bindings for an application with a known descriptor. Use
`createApi` from `@z2net/bffi` for a validated v1 manifest and an explicit
trusted library path. Regenerate with the matching loader and preserve the
descriptor, wrapper and library as one build. Review
[code generation](README.md#generated-typescript-api) and the [C ABI](crates/bffi/CALLING-CONVENTION.md).
Supported package subpaths include `/runtime`, `/loader`, `/pipeline`,
`/codegen`, `/inspect`, `/legacy` and `/plugin` under `@z2net/bffi`.

ABI v1 buffer results are JS-owned. Enable `bufferCopyRelease: true` only
with a rebuilt cdylib and matching runtime. Regenerate bindings to pass
the option to `createApiFromJson`. Disable it before reverting the library.
The default supports older binaries. Respect documented lifetime conditions
for zero-copy. Use bigint for 64-bit handles and the documented signed and
unsigned representations. Release native resources with `using` or
`finally`. Inspect the available stage and fields of a native error.
See [type and error evidence](docs/TYPE-SUPPORT.md).

Keep the pump and callbacks on their owning JS thread. During graceful
close, stop admission, request cancellation and pump tracked work to its
terminal state. Preserve the owner when close reports pending or timeout.
Consult [session lifecycle](docs/SESSION-LIFECYCLE.md) for Worker boundaries.

Static schema v2 inspection and loadable bounded-1
are distinct opt-in experimental surfaces. Read [runtime v2](docs/RUNTIME-V2.md)
before adopting typed E1 or owner-v1. The plugin builds explicitly trusted
local Cargo projects with the [supported Bun.build options](docs/BUN-PLUGIN.md).

For repository changes, see [AGENTS.md](AGENTS.md). Choose the smallest
relevant verification from `bun run lint`, `bun run typecheck`,
`bun run fmt:check` and `bun run test:native`. Use
`bun run check:generated` after building the reference wrapper. Consult
[CI and release delivery](docs/CI-CD.md) before making a platform claim.
