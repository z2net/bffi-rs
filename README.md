# bffi-rs

<div align="center">

[![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.2-F472B6?logo=bun&logoColor=white)](https://bun.sh)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639?logo=opensourceinitiative&logoColor=white)](LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/z2net/bffi-rs)](https://github.com/z2net/bffi-rs/pulls)

**English** | [Русский](docs/i18n/ru/README.md) | [简体中文](docs/i18n/zh-CN/README.md)

</div>

bffi designates Bun 1.5.x as its LTS line for active development.
Bun 1.5.0 is pinned for development, required CI and releases. Bun 1.4.x
from 1.4.2 is best effort (BE). Keep existing fallbacks without a separate
legacy implementation or dependencies. These labels describe bffi policy
and imply no upstream LTS designation or guarantee for untested versions.

**0.2.3 developer preview.** ABI and schema v1 are the stability candidate. Static schema v2 and the opt-in bounded-1 runtime remain experimental. Only load trusted native code. See the [roadmap](ROADMAP.md) and [CI checks](docs/CI-CD.md).

Regenerate bindings after updating the loader. Both API factories check the ABI. Use `using` for classes, streams and the API. Dispose requests cancellation, so pump the owning loop until pending promises settle. Older binaries without revocable v2 wakes use polling.

Binding framework for Bun - a napi-rs-equivalent for [Bun](https://bun.sh), built on `bun:ffi` and a thin C ABI. Written in Rust, bottom-up from small focused crates.

See [docs/DESIGN.md](docs/DESIGN.md) for architecture and [AGENTS.md](AGENTS.md) for the project's engineering rules.

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md) - architecture & decisions
- [crates/bffi/CALLING-CONVENTION.md](crates/bffi/CALLING-CONVENTION.md) - the C ABI contract (every crossing, callback exports included)
- [docs/BINDING-GUI.md](docs/BINDING-GUI.md) - binding GUI / event-driven libraries (wry et al.) from Bun
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) - how to contribute (branching, commits, PRs)
- [AGENTS.md](AGENTS.md) - engineering rules for humans and AI agents
- [packages/bffi](packages/bffi) - `@z2net/bffi`: the typed loader + build pipeline (see its README)
- [packages/bffi-cli](packages/bffi-cli) - `@z2net/bffi-cli`: the `bffi` CLI (init, inspect, build, check, doctor, codegen, pack, fetch)
- [packages/native](packages/native) - `@z2net/bffi-native`: the reference native module (platform npm package family)
- [bffi-examples](https://github.com/z2net/bffi-examples) - example modules, each doubling as an e2e suite (sqlite, records, streams, errors, async, event-loop, callbacks, workers, wry)
- [LLM index](llm.txt) and [agent guide](llm.md) - entrypoints and links to the supported contracts
- [SECURITY.md](SECURITY.md) - security policy
- [CONTACT.md](CONTACT.md) - contacts

## Compatibility

| Surface | Current contract |
| --- | --- |
| ABI and manifest v1 | Default for generated and generic bindings. See the [type evidence](docs/TYPE-SUPPORT.md). |
| Static schema v2, bounded-1, owner-v1 and E1 | Experimental. See [runtime negotiation](docs/RUNTIME-V2.md). |
| Bun 1.5.x | Primary project line. CI pins 1.5.0. |
| Bun 1.4.2–1.4.5 | Best effort. See the [runtime policy](docs/CI-CD.md#runtime-policy). |
| Native packages | Eight build targets. Consult the [host acceptance procedure](scripts/distribution/README.md) for execution evidence. |
| Worker and GUI | See [session lifecycle](docs/SESSION-LIFECYCLE.md) and the [interactive Wry procedure](scripts/distribution/README.md). |

## Requirements

- [Bun](https://bun.sh) >= 1.4.2 (runtime floor; development, CI and release builds use **Bun 1.5.0**).
- Rust 1.98.0 (pinned via `rust-toolchain.toml`; rustup installs it automatically)
- bash (for the commit-msg hook; preinstalled on macOS/Linux, Git Bash on Windows)

`bun:ffi` is experimental in Bun itself. Load only native libraries you trust; a native ABI violation can terminate the host process. See [CI & releases](docs/CI-CD.md) and [the Bun 1.5 release notes](https://bun.com/blog/bun-v1.5).

## Components

| Part | Purpose |
| ---- | ------- |
| `crates/bffi` | **The published crate** ([crates.io/crates/bffi](https://crates.io/crates/bffi)): the whole stack as feature-gated modules + the facade + macros re-exports |
| `crates/bffi-macros` | The proc-macro crate ([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)): `#[bffi]`, `#[bffi_async]`, `#[bffi_class]`, `#[bffi_impl]`, `#[bffi_constructor]` |
| `crates/bffi-native` | The reference cdylib (`add`/`shout`/`version` + runtime ABI); source of the `@z2net/bffi-native` platform package family |
| `packages/bffi` | Bun-only JS integration package: config, full pipeline (build → json → api.gen), typed loader (npm: `@z2net/bffi`) |
| `packages/bffi-cli` | The `bffi` CLI: init, inspect, build, codegen, pack, fetch, check, doctor (npm: `@z2net/bffi-cli`) |

## Getting started

In a Bun project, install the loader and local CLI.

```sh
bun add @z2net/bffi
bun add -d @z2net/bffi-cli
bun bffi init
bun bffi build
bun bffi check
```

For repository development see the [command table](docs/CONTRIBUTING.md#useful-commands).
The build emits the reference cdylib, metadata and target/reference.gen.ts.

```sh
bun install --frozen-lockfile
bun run build
bun run ci
bun run test:native
```

The internal modules (core, types, error, object, dts, build,
callback, event-loop, async) live inside `crates/bffi/src/` as
feature-gated modules - the published crate `bffi` is the single
dependency covering the whole stack. The crates.io packages are
published from this repository; see
[crates/bffi](crates/bffi)
and the [crates.io page](https://crates.io/crates/bffi).

## Generated TypeScript API

The `#[bffi]` descriptors are the single source of truth: the crate's
`emit-json` binary writes `.bffi/bffi.api.json` (schema v1) from the
aggregated `ModuleDef`, and the `@z2net/bffi` pipeline does the rest -
validate the manifest against the binary (ABI version + exports hash
handshake runs BEFORE your first call), generate `.bffi/api.gen.ts`,
resolve and `dlopen` the library. Deterministic bytes, safe to commit
and diff.

The generated factory emits one SPECIALIZED wrapper per function,
method and field - the native symbol and the out-slot are hoisted,
argument encoding and result decoding are inlined, and every
signature is annotated against the embedded schema so `bun check` checks
the generated file with the exact types you consume.

This illustrative module exports a pump wrapper around `bffi::pump()` in addition to its application functions.

```ts
import { bffi, pumpUntil } from "@z2net/bffi";
import type { Api } from "./.bffi/api.gen.ts";

using api: Api = await bffi();       // one call: build -> json -> gen -> dlopen
api.add(1, 2);                       // number, typed; errors throw JS Errors
using counter = new api.counter(10); // classes: FinalizationRegistry + release()
await pumpUntil(api.compute(21), () => api.pump());               // `#[bffi_async]` -> Promise
const sample = await pumpUntil(api.report(7n), () => api.pump()); // records: Promise<Report> / Sample / Sample[] | null

// The dispose protocol (Bun executes `using` natively):
{
  using stream = api.numbers(10);    // streams release on dispose
  // ...
} // classes, callbacks and the Api itself dispose the same way
```

Composites cross the boundary as wire-encoded buffers, copy by
default: `#[derive(BffiRecord)]` structs, `#[derive(BffiEnum)]`
unit enums, `Vec<T>` sequences (including `Vec<Vec<u8>>`), and
`Option<Record>` / `Option<Vec<T>>` returns rendering as
`| null` (async: `Promise<Sample>`, `Promise<number[]>`).

ABI v1 reads transient buffers with the pointer-based transport by default.
With a rebuilt library and matching runtime and generated bindings, pass
`{ bufferCopyRelease: true }` to `createApi(manifest, path, options)` or
`createApiFromJson(path, options)` to select the two-call transport.
Results are JS-owned in both modes. Turn the option off before rolling
back the native binary. [Buffer lifetime and status contract](crates/bffi/CALLING-CONVENTION.md#5-runtime-exports-generated-by-bffi_runtime_abi)

## Typed errors

Domain errors derive `BffiError` with stable user codes in the
reserved range `0x1000..=0xFFFF`; the code replaces the framework
status in the ABI return and surfaces as `e.code` on the JS side,
with `e.name` (the variant), `e.payload` (the variant fields) and
`e.nativeStack` (a `RUST_BACKTRACE`-gated backtrace - keep it off in production) alongside. See [SECURITY.md](SECURITY.md) for the trust model: the `.bffi/` manifest is trusted input, `libraryPath` is an explicit trust decision, and bffi provides panic CONTAINMENT (not process isolation).

```rust
#[derive(BffiError, Debug)]
pub enum UsersError {
    #[bffi(code = 0x1001)]
    NotFound { id: u64 },
    #[bffi(code = 0x1002)]
    InvalidAge { age: u32, min: u32 },
}

#[bffi]
pub fn find_user(id: u64) -> Result<User, UsersError> { ... }
```

```ts
try {
  api.find_user(99n);
} catch (e) {
  e.code;    // 0x1001 (4097)
  e.name;    // "NotFound"
  e.payload; // [99n]
}
```

The pipeline, its config (`.bffi/bffi.json`) and every subtlety are
documented in
[`packages/bffi`](packages/bffi);
full worked examples live in
[bffi-examples](https://github.com/z2net/bffi-examples).

## Examples

The example modules live in their own repository,
[bffi-examples](https://github.com/z2net/bffi-examples) - each one is
a standalone crate there and doubles as an e2e suite against the
published packages (the repo's CI runs the suites): sqlite (the full
pipeline over rusqlite, the entry example), records, streams, errors,
async, event-loop, callbacks, workers and wry.

For explicit shutdown of a trusted module, see [session ownership](docs/SESSION-LIFECYCLE.md).
Use `manageSession` to stop new calls and drain tracked deliveries on the owner thread.

## Inspect, build and profile

- `bun bffi inspect crates/bffi-native/.bffi/bffi.api.json --json` reads
  metadata. Add `--compare other.json` for changes. Only `--library` loads
  a trusted local binary. The [inspector](docs/ABI-INSPECTOR.md) reports
  structured changes and review hints. Schema v1 has no Rust source signatures.
- For [experimental static metadata](docs/SCHEMA-V2.md), use `inspectV2`
  from `@z2net/bffi`. The static profile rejects native loading.
- `bun bffi inspect --v2 --typed module.json --json` reads an exact
  [bounded-1 manifest](docs/ABI-INSPECTOR.md#experimental-bounded-1-report).
  Omit `--typed` for the fixed surface. Without `--library` the result is
  unchecked. A trusted probe verifies ABI, capabilities and contract hash.
  It cannot authenticate the file. The default CLI reader remains v1.
- [Runtime snapshots](docs/RUNTIME-DIAGNOSTICS.md) can request owner-scoped
  class, task, stream and push wake counts with the optional `registry-v1`
  companion. Missing telemetry is reported as unavailable.
  Select `diagnostics: "activity-v1"` at owner creation and pass
  `activity: true` to `runtimeSnapshot` for active polls, registered Rust
  handlers and delivered task and stream errors. These counts are local
  to the owner and loader.
- For a trusted dual library, opt into [bounded-1](docs/RUNTIME-V2.md)
  with `loadRuntimeV2` or `renderRuntimeV2`. The original aggregation
  supports one u64 argument, u32 results and one typed error family
  across sync, task and pull-stream calls. Keep pumping after disposal
  until outstanding tasks settle. For per-context limits and native
  acknowledgement of tracked work, explicitly request [owner-v1](docs/RUNTIME-V2.md#experimental-owner-v1)
  and use `await manageSession(api).close({ pump: api.pump, timeoutMs: 500 })`.
  Check the result before exiting the isolate. Other contexts keep running.
- The [typed aggregation](docs/TYPE-SUPPORT.md) supports sync-only bindings
  or mixed sync, task and ready pull calls. Mixed bindings can distinguish
  application errors by family and code. A stream error item allows another
  pull. A producer failure rejects one pull and ends the iterator.
  Pass `{ typed: true }` to `loadRuntimeV2`. Generated bindings select the
  form from the validated manifest. Each library exports one v2 aggregation.
  [Batched pull and bounded push](docs/TYPE-SUPPORT.md#batched-pull-and-bounded-push)
  preserve item order. Any push binding requires `owner-v1` for both loaders
  and an explicit pump. Each stream has one cooperative Rust iterator.
- [Experimental owner classes](docs/TYPE-SUPPORT.md#experimental-async-methods-and-native-callables)
  support opt-in async methods on shared Rust receivers and synchronous
  JS-to-Rust handlers. Release blocks new calls. Keep pumping admitted tasks
  and cancel them separately if needed. Handlers use revocable instance
  tickets. Arbitrary JS callback parameters remain unsupported.
- [Build trusted local crates](docs/BUN-PLUGIN.md) with `@z2net/bffi/plugin`.
  Register specific aliases or retain the single `bffi:local` form. The
  optional build callback receives declaration paths for imported aliases.
  Retain snapshots while consumers use them. Clean up explicitly offline. Ship
  native sidecars by default. The [embedded AOT option](docs/BUN-PLUGIN.md#opt-in-embedded-aot-for-a-trusted-local-project)
  requires Linux x64, Bun 1.5.x and an explicit install in a trusted private
  directory. Stop all readers before offline retirement. See the
  [standalone lab](docs/BUN-STANDALONE-LAB.md) for the Bun 1.5.0 run.
- [Rehearse package installation](scripts/distribution/README.md) against
  pinned examples. Linux x64 GNU evidence covers eight console suites.
  Wry requires a separate interactive Windows run.
- [Build the profiling fixture](scripts/profiling/README.md) and run
  `bun run profile --json` for schema 2 measurements. Use `--mode aot`
  for a prebuilt AOT worker alone or `--aot` for a paired run. These
  experimental paths were tested on Linux x64. Windows and macOS await verification.
- See [tested runtime versions](docs/CI-CD.md#runtime-policy) and
  `bun run fmt:check` for the combined TypeScript and Rust format check.

## Benchmarks

JS boundary throughput of the reference library `bffi-native`,
`add(1, 2)`, 1M calls per loader after a 50k warmup (`cargo build
--release -p bffi-native`, then `bun scripts/bench/bench.ts`),
measured on a GitHub Actions ubuntu-latest runner:

| Loader | Calls/s | vs specialized |
| ------ | ------- | -------------- |
| specialized (`api.gen.ts` via `createApiFromJson`) | ~172M | 1.00x |
| generic (`createApi` over the same module JSON) | ~11M | 0.07x |

The specialized codegen is the default since 0.1.3. Rust-side
criterion benches for the wire codec and the handle registry live in
`crates/bffi/benches/` (`cargo bench -p bffi`). The numbers come from
the `bench` workflow (manual dispatch on GitHub Actions runners) -
never from a maintainer's machine.

## Conventions

- Conventional Commits are enforced by a `commit-msg` hook (`scripts/commit-msg.sh`).
- Pre-commit uses the Bun scripts for lint, format checks, types and Clippy.
- Pre-push runs the workspace tests.
- CI selects jobs by changed paths. See [CI and releases](docs/CI-CD.md).

## License

[MIT](LICENSE)

## Diagnostics

Run `bffi check --json --diff` to locate stale bindings without loading native code. In a trusted project, `bffi doctor` also checks Bun and Cargo. See [diagnostics](packages/bffi-cli/README.md#diagnostic-contract).
