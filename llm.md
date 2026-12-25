# Using bffi-rs in an application

Install `@z2net/bffi` and add `@z2net/bffi-cli` as a development
dependency. In a new project, run `bun bffi init`, `bun bffi build` and
`bun bffi check`. For an existing crate, configure the correct Cargo
manifest, cdylib and descriptor emitter. See the [CLI reference](packages/bffi-cli/README.md).

Use generated bindings for an application with a known descriptor. Use
`createApi` from `@z2net/bffi` for a validated v1 manifest and an explicit
trusted library path. Regenerate with the matching loader and preserve the
descriptor, wrapper and library as one build. Review
[code generation](README.md#generated-typescript-api) and the [C ABI](crates/bffi/CALLING-CONVENTION.md).
Supported package subpaths include `/runtime`, `/loader`, `/pipeline`,
`/codegen` and `/plugin` under `@z2net/bffi`.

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

V1 is the default. Static schema v2 inspection and loadable bounded-1
are distinct opt-in experimental surfaces. Read [runtime v2](docs/RUNTIME-V2.md)
before adopting typed E1 or owner-v1. The plugin builds explicitly trusted
local Cargo projects with the [supported Bun.build options](docs/BUN-PLUGIN.md).

For repository changes, see [AGENTS.md](AGENTS.md). Choose the smallest
relevant verification from `bun run lint`, `bun run typecheck`,
`bun run fmt:check` and `bun run test:native`. Use
`bun run check:generated` after building the reference wrapper. Consult
[CI and release delivery](docs/CI-CD.md) before making a platform claim.
