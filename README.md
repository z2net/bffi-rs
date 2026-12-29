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

**0.3.0 is an unpublished candidate for stable release.** Rust 1.88.0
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

See the [availability table](docs/TYPE-SUPPORT.md#full-1-availability) and [W17 decision](docs/adr/ADR-W17-r2.md).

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
| full-1 | Default ABI 2. Native execution and [package acceptance](docs/CI-CD.md#candidate-evidence) are pending for this candidate. |
| ABI and manifest v1 | Explicit legacy only. See the [type evidence](docs/TYPE-SUPPORT.md). |
| Static schema v2, bounded-1, owner-v1 and E1 | Experimental. See [runtime negotiation](docs/RUNTIME-V2.md). |
| Bun 1.5.x | Primary project line. CI pins 1.5.0. |
| Bun 1.4.2–1.4.5 | Best effort. See the [runtime policy](docs/CI-CD.md#runtime-policy). |
| Native packages | Eight build targets. Consult the [host acceptance procedure](scripts/distribution/README.md) for execution evidence. |
| Worker and GUI | See [session lifecycle](docs/SESSION-LIFECYCLE.md) and the [interactive Wry procedure](https://github.com/z2net/bffi-examples/tree/67be0253474f4147551a8887ca70490a50ee374c/wry/g5) (WebView2 NOT RUN, AppKit design only). |

## Requirements

- [Bun](https://bun.sh) >= 1.4.2 (runtime floor; development, CI and release builds use **Bun 1.5.0**).
- Rust 1.98.0 (pinned via `rust-toolchain.toml`; rustup installs it automatically)
- bash (for the commit-msg hook; preinstalled on macOS/Linux, Git Bash on Windows)

`bun:ffi` is experimental in Bun itself. Load only native libraries you trust; a native ABI violation can terminate the host process. See [CI & releases](docs/CI-CD.md) and [the Bun 1.5 release notes](https://bun.com/blog/bun-v1.5).

## Components

| Part | Purpose |
| ---- | ------- |
| `crates/bffi` | The Rust facade ([crates.io/crates/bffi](https://crates.io/crates/bffi)): the whole stack as feature-gated modules + the facade + macros re-exports |
| `crates/bffi-macros` | The proc-macro crate ([crates.io/crates/bffi-macros](https://crates.io/crates/bffi-macros)): `#[bffi_export]`, `bffi_module!`, legacy `#[bffi]`, `#[bffi_async]`, `#[bffi_class]`, `#[bffi_impl]`, `#[bffi_constructor]` |
| `crates/bffi-native` | The reference cdylib (`add`/`shout`/`version`/`roundtrip` + runtime ABI); source of the `@z2net/bffi-native` platform package family |
| `packages/bffi` | Bun-only JS integration package: config, full pipeline (build → json → api.gen), typed loader (npm: `@z2net/bffi`) |
| `packages/bffi-cli` | The `bffi` CLI: init, inspect, build, codegen, pack, fetch, check, doctor (npm: `@z2net/bffi-cli`) |

## Getting started

**Publication pending.** Use this checkout for 0.3.0. From its root, run
`bun install --frozen-lockfile --ignore-scripts` and `bun run build:native`.
Save this example as `demo.ts` at the root and run `bun demo.ts` on Linux.
It imports the local entry point of `@z2net/bffi-native` (full-1, ABI 2)
with your own trusted build.
An explicit path bypasses platform package selection and digest checks.

```ts
import { manageSession } from "@z2net/bffi";
import { createNative } from "./packages/native/src/index.ts";

const api = await createNative("./target/release/libbffi_native.so");
const session = manageSession(api);
try {
  session.run(a => console.log(a.add(20, 22), a.version())); // 42 0.3.0
} finally {
  while (await session.close({ pump: api.pump, timeoutMs: 500 }) !== "closed") {
    await Bun.sleep(10);
  }
}
```

For a new project with the exact 0.3.0 CLI and loader installed locally
and the matching Rust crates available from a local source, run `bun bffi init`, `bun bffi build`, then `bun bffi check`.
The scaffold uses `#[bffi_export]`, `bffi_module!`, sha2 and an exact
facade dependency. See [reference regeneration](docs/CONTRIBUTING.md#reference-generation)
for a checkout. Public registries do not supply this candidate.

## Migrating an existing binding

Use the candidate loader from a local checkout or a matching staged package.
Choose one path for each trusted descriptor and native image.

```ts
import { load } from "@z2net/bffi";

export async function openLegacy(json: string, library: string) {
  return load(await Bun.file(json).text(), library, { abi: 1 });
}

export async function openFull(json: string, library: string) {
  return load(await Bun.file(json).text(), library);
}
```

Keep the old wrapper with its original descriptor and binary. To switch,
rebuild with `bffi_module!`, regenerate the wrapper and inspect the new
contract. Review [E2 errors and value types](docs/TYPE-SUPPORT.md),
including fixed lengths, NonZero bounds and bigint fields. Select
[fast-1](docs/FAST-1.md) only with a separately built matching image.

Each full-1 load creates an owner. Keep callbacks and the pump on that
thread. A clone copies the Rust value, retain shares state and a weak
upgrade can return null. Use a destination-bound handoff between Workers.
End streams, revoke callbacks and pump admitted tasks until close returns
`closed`. See [session lifecycle](docs/SESSION-LIFECYCLE.md) and
[release notes](CHANGELOG.md).

## Generated TypeScript API

Pass original canonical JSON text to `generate(source)`. The resulting
module exports `contract`, `Api`, `Types` and `load(library)`. Generic
`load(source, library)` uses the same dispatcher with dynamic members.
The reference package wraps the generated loader in `createNative()`.
Once built, its expected output below is 42, HELLO Bun!, 0.3.0 and pong.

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

## Typed errors

The following macro example targets **legacy ABI 1**. Full-1 uses [E2](docs/WIRE-VALIDATION.md).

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

- `bun bffi inspect packages/native/src/bffi.api.json --json` reads
  metadata. Add `--compare other.json` for changes. Only `--library` loads
  a trusted local binary. The [inspector](docs/ABI-INSPECTOR.md) reports
  structured changes. Inspect v1 outside ABI 2 projects with `--abi 1`.
- For [experimental static metadata](docs/SCHEMA-V2.md), use `inspectV2`
  from `@z2net/bffi`. The static profile rejects native loading.
- `bun bffi inspect --v2 --typed module.json --json` reads an exact
  [bounded-1 manifest](docs/ABI-INSPECTOR.md#experimental-bounded-1-report).
  Omit `--typed` for the fixed surface. Without `--library` the result is
  unchecked. A trusted probe verifies ABI, capabilities and contract hash.
  It cannot authenticate the file. The default CLI reader expects full-1.
- In bounded-1, [runtime snapshots](docs/RUNTIME-DIAGNOSTICS.md) can request owner-scoped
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
  preserve item order. In bounded-1, push requires `owner-v1` for both loaders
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
  pinned examples. The two W17 console suites still need Linux x64 GNU evidence.
  Wry requires a separate interactive Windows run.
- [Build the profiling fixture](scripts/profiling/README.md) and run
  `bun run profile --json` for schema 2 measurements. Use `--mode aot`
  for a prebuilt AOT worker alone or `--aot` for a paired run. These
  experimental paths were tested on Linux x64. Windows and macOS await verification.
- See [tested runtime versions](docs/CI-CD.md#runtime-policy) and
  `bun run fmt:check` for the combined TypeScript and Rust format check.

## Benchmarks

Paired comparisons remain incomplete. GP has no passing result. The [measurement plan](docs/CI-CD.md#w17-performance)
covers direct versus framed calls, pooling and batching. No speedup is established.

## Conventions

- Conventional Commits are enforced by a `commit-msg` hook (`scripts/commit-msg.sh`).
- Pre-commit uses the Bun scripts for lint, format checks, types and Clippy.
- Pre-push runs the workspace tests.
- CI selects jobs by changed paths. See [CI and releases](docs/CI-CD.md).

## License

[MIT](LICENSE)

## Diagnostics

Run `bffi check --json --diff` to locate stale bindings without loading native code. In a trusted project, `bffi doctor` also checks Bun and Cargo. See [diagnostics](packages/bffi-cli/README.md#diagnostic-contract).

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](docs/FAST-1.md).
