# Changelog

All notable changes to bffi-rs are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
the versioning is [SemVer](https://semver.org/) (`0.x` may break at
any minor).

## [Unreleased]

## [0.3.0] - 2026-12-30

Includes the unpublished 0.3.0-rc.1 work. [Acceptance remains open](docs/CI-CD.md#candidate-evidence).

### Added

- Full-1 (ABI 2, schema and wire 3) supports typed containers, E2 errors,
  tasks, streams, callback modes and acknowledged owner shutdown. Resources
  support explicit clone, retain, weak references and consuming receivers.
- [Fast-1](docs/FAST-1.md) is an opt-in ABI 2 image with schema and wire 4
  and error version 3. Both profiles support declared direct calls,
  batches and bounded pools.
- Compare contracts with the [inspector](docs/ABI-INSPECTOR.md), build trusted
  projects with the [Bun plugin](docs/BUN-PLUGIN.md), inspect diagnostics
  and [profile fixtures](scripts/profiling/README.md).
- Add artifact-only stable staging, exact packaged macros dependency checks
  and a historical 0.2.3 Linux consumer alongside RC staging.

### Changed

- Share one macOS ARM64 runner across Rust and native checks in full CI
  to reduce queue requests while keeping every selected check mandatory.
- Align checkout examples, translations and registry guides with the
  profile selection, generation and shutdown contracts. Centralize
  [candidate evidence](docs/CI-CD.md#candidate-evidence).
- Default to full-1 across the loader, generator, pipeline, CLI, plugin
  and reference native package. Select ABI 1 explicitly for older bindings.
- Mark raw Rust callback, resolver and wake-address APIs unsafe.
  Review pointer, thread and lifetime requirements before updating callers.
- Retain the Bun runtime floor at 1.4.2. Set the Rust MSRV to 1.88.0 with
  resolver 3. Development pins Bun 1.5.0 and Rust 1.98.0.

### Fixed

- Allow a tagged release to record `SKIP_INFRA` for verified macOS ARM64
  runner allocation failure. Build both Darwin packages on Intel, smoke-test
  x64 and verify all eight payloads before publication. The cross-built
  ARM64 library has no runtime result from this build.
- Preserve annotated tags during release and downstream verification.
- Inspect the installed full-1 manifest and contract, require both loaders
  to close, and pin temporary downstream examples to the candidate with
  explicit ABI 1 configuration and generation.
- Correct CLI help for profile selection, pack targets and fetch digests.
  Remove the scaffold's claim that doctor checks Cargo panic settings.
- Compile the Apple silicon CLI with Bun's `bun-darwin-arm64` target while
  keeping the `bffi-darwin-aarch64` filename. Reject unsupported host
  architectures instead of treating them as ARM64.
- Preserve callback lifetimes and transient buffer ownership on failure.
  Retain bounded string panic messages when polling full-1 tasks.
- Correct staged checks for E2 variants and payloads, enum argument paths,
  push pumping and early release. Keep legacy descriptors and disposal
  checks separate from full-1 and the historical 0.2.3 consumer.
- Resolve staged crate paths from the project root, load the plugin's named
  `open()` export and avoid the SQLite close name collision.

### Migrating from 0.2.3

Keep `bffi: 1` in project configuration. Set `abi: 1` for legacy projects
and `--abi 1` for CLI commands. Keep `createApiFromJson` wrappers
and use `load(source, path, { abi: 1 })` with the original JSON text.
For full-1, rebuild and regenerate the descriptor, wrapper and library
together. Review [type contracts](docs/TYPE-SUPPORT.md) and handle E2
errors. Aliases share a ticket. Clone copies the Rust value, retain shares
state and an expired weak reference upgrades to null. Transfer to the
destination Worker invalidates the exported ticket.

Cancel outstanding tasks cooperatively, end streams early with `return()`,
revoke callbacks and keep pumping on the owner until
[close returns closed](docs/SESSION-LIFECYCLE.md). Review
[release evidence](docs/CI-CD.md#candidate-evidence) before deployment.

<details>
<summary>Development history and compatibility changes leading to this candidate</summary>


### Stability candidate

- Reuse synchronous out slots in the generic loader with separate slots
  for reentrant calls.
- Add an opt-in ABI v1 copy-and-release buffer transport for rebuilt
  cdylibs. Keep the pointer transport available by default.
- Bound reusable JavaScript-to-Rust callback scratch per library and
  reserve capacity for byte and string records during wire encoding.
- Share v1 metadata validation between the loader and code generation.
  Resolve nullable and async arrays of named types in generic bindings.
- Reject the v1 iterator return promise when native release fails, with
  retry available through a subsequent return.
- Verify the active plugin snapshot and its declaration pointer before
  retiring an older snapshot offline.
- Run selected native v2 suites on Linux, Windows and macOS. Add nonpublishing
  RC staging and host build manifests shared with local package acceptance.
- Document the v1 stability contract, experimental profiles and the scope of
  platform evidence. Add `llm.txt` and `llm.md`.

### Experimental owner bindings and delivery

- Rotate ready owner generations on a shared delivery thread while preserving
  FIFO within each owner and among legacy jobs. Retain callback admission
  charges through deferred close.
- Add opt-in `activity-v1` observations for owner polls, registered native
  handlers and delivered task and stream errors. Preserve the existing
  owner and registry layouts. Require the new native checks in Linux CI.

- Add opt-in `bffi_impl_v2(async_owned)` methods and revocable
  `bffi_impl_v2(callback)` Rust handlers with bounded E1 errors and
  immediate cause accounting. Regenerate typed bindings for these
  descriptors.
- Run the extended fixture beside the existing Linux native v2 profiles.
- Add explicit private installation and offline retirement for trusted
  embedded Linux x64 AOT applications. Sidecars remain the default.
- Rehearse local package installation, missing dependency recovery and
  pinned downstream examples with the manual distribution runner.

### Generated v2 bindings

- Typed `load` now accepts inline `diagnostics: "registry-v1"` on owner
  options. Regenerate existing typed bindings to update their declarations.
  Classes and push still require an owner. The native ABI is unchanged.

### Native CI

- Run the bounded-1 suites in the existing Linux native job for affected
  changes. Check for skipped tests and reuse the same builds for Bun 1.4
  compatibility, including a fixture without registry-v1.

### Bounded-1 inspection and registry snapshots

- Add [`bffi inspect --v2`](docs/ABI-INSPECTOR.md#experimental-bounded-1-report)
  for bounded-1 metadata, comparisons and explicit trusted probes. Cross-version comparisons cover only a limited projection.
- Add experimental [`registry-v1`](docs/RUNTIME-DIAGNOSTICS.md#experimental-registry-v1-companion)
  for owner-local class instances, task and stream handles and push wake
  slots. Older libraries report unavailable when the companion is missing.
  The original owner statistics and required ABI checks remain unchanged.

### Experimental classes and diagnostics

- Negotiate `classes` (bit 6) for [owner-local typed classes](docs/TYPE-SUPPORT.md#owner-local-classes-and-callbacks).
  Release instances explicitly on their creating thread, including after close.
- Bound structural callback arguments and results on the existing callback ABI.
  Malformed or trailing result data now fails validation.
- Export [`runtimeSnapshot`](docs/RUNTIME-DIAGNOSTICS.md), `RuntimeSnapshot` and
  `SnapshotOptions` from `@z2net/bffi`. Read existing owner counters, safe error
  labels and optional memory metrics at explicit checkpoints.

### Event loop and experimental owner-v1

- Synchronize global wakeups and the final stop check with each registered
  runner's wait lock. Bound the regression test's waits for delivery and exit.
- Resolve bounded-1 export names once per binding and reuse the completion
  handler for pending owner tasks. Local sync timings improved. See the
  [measurement limits](ROADMAP.md#session-and-measurement-evidence).

### Installed packages and enum types

- Match v1 enum inference to runtime values. Unit-only variants use
  strings even with explicit empty field lists. A nonempty payload
  selects tagged objects for the entire enum.
- Resolve `createNative()` platform dependencies from the installed
  module. Keep explicit paths and direct resolver defaults unchanged.
  Report the lookup directory and recovery steps for missing packages.

### Typed streams and standalone lab

- Batch [typed pull](docs/TYPE-SUPPORT.md#batched-pull-and-bounded-push)
  and add experimental bounded push for a single owned Rust iterator.
  Push requires owner-v1, with targeted wakeups and explicit pumping.
- Add a [Linux standalone lab](docs/BUN-STANDALONE-LAB.md) for sidecar
  delivery and a one-shot embedded fixture with manual retirement.

### Mixed typed delivery and plugin declarations

- Add [mixed typed bindings](docs/TYPE-SUPPORT.md) for sync, tasks and
  ready pull. E1 distinguishes error families sharing a code and carries
  positional payloads and an optional immediate cause.
- Expose declaration paths for imported aliases through the optional
  [Bun plugin callback](docs/BUN-PLUGIN.md). Coordinate writers per target,
  retain immutable snapshots and provide explicit offline maintenance.

### Dispatch and typed sync

- Reduce argument copying in generic v1 calls and select the numeric
  argument path once after validation. Keep arity and status checks.
- Add an experimental [typed sync aggregation](docs/TYPE-SUPPORT.md)
  under bounded-1 with source-derived descriptors, explicit generic
  opt-in and generated bindings. It supports multiple arguments and
  nested data with framework E1 failures. It cannot mix with the
  original task and stream aggregation.

### Experimental owner lifecycle

- Add opt-in [owner-v1](docs/RUNTIME-V2.md#experimental-owner-v1) for
  bounded-1. Managed close waits for tracked native work and JS cleanup.
  The original bounded-1 loader keeps request-only disposal. Per-context limits,
  delivery counters and bounded pumping leave the shared executor running.

### Opt-in runtime v2

- Add [bounded-1](docs/RUNTIME-V2.md) for one u64 input and a u32
  result or stream item. Generic and generated callers verify the BFF2
  probe and receive BFER errors on supported channels. The existing
  static profile stays non-loadable.

### Wire encoding and static metadata

- Share one wire v1 writer across generated and generic composite argument
  paths. Each call owns its bytes. The existing `encodeValue` append API,
  v1 metadata and wire tags are preserved.
- Add optional Rust descriptors and [static schema v2](docs/SCHEMA-V2.md)
  sealing, validation and comparison. The experimental profile rejects
  native loading.

### Sessions and profiling

- Add opt-in `manageSession` at the package root and `@z2net/bffi/runtime`.
  Closing seals new starts and reports `closed`, `pending` or `timeout`.
  Supply a nonblocking owner-thread pump to drain outstanding deliveries.
  Legacy disposal still requests cleanup and keeps the library mapped.
- Add the manual Linux `bun run profile:compare` baseline for direct,
  generated and generic calls in JIT and AOT. Standard profile JSON stays
  at schema 2. The separate comparison document uses comparisonSchema 1.

### Development

- Give parallel hazard tests distinct marker addresses to avoid observing
  another test’s active publication.
- Share Bun entry points for release, Tokio, feature checks, native tests,
  profiling fixtures and packaging builds across local development and CI.
  `bun run build` now emits the reference metadata and target/reference.gen.ts.
- Check the locked dependency policy with optional features enabled.
  Update serde_json and Tokio for RustSec advisories and replace yanked
  serde family and pin-project-lite versions in Cargo.lock.
- Pin the isolated fuzz nightly and add bounded host-aware smoke runs.
  Align editor tasks and translated contributor guides with Bun 1.5.0.

### Integration

- Validate named records, enum payloads and nullable sequences before
  code generation or inspection. Report the offending JSON path for
  unknown types and inline cycles. See [wire validation](docs/WIRE-VALIDATION.md).
- Keep inspector JSON v1 and exit codes, add staged failures, native
  verification status and `comparison.structuredChanges`. Shared validation
  now rejects incompatible known TS and ABI pairs.
- Register multiple trusted crates by alias in `Bun.build`, retain
  `bffi:local` (including JS without Bun types) and expose `openCallbacks()`.
  Registry declaration generation uses `@types/bun`. Rebuild emitters that omit
  the ABI version or exports hash. Ship sidecars with the application.
- Migrate profiler reports to `schemaVersion: 2` and `runs[].scenarios`.
  Iterations count operations per scenario, with stream elements separate.
  `--mode aot` runs AOT alone and `--aot` retains the JIT/AOT pair.
- Select the short profiling smoke independently from the native matrix.
  Full profiling stays manual. Linux x64 verified locally, other hosts pending.

### Developer tools

- Inspect local manifests with `bffi inspect` or `inspect()`. Native
  handshake requires an explicit trusted library path.
- Build one trusted Cargo project via `@z2net/bffi/plugin` and ship the
  sidecar. Add bounded host measurements via `bun run profile`.
- Designate Bun 1.5.x as the bffi LTS line and 1.4.x from 1.4.2 as
  best effort. Keep 1.5.0 required and Linux 1.4 smoke checks advisory.
- Use Bun's built-in lint, check, fmt and test commands. Preserve custom
  lint rules, remove direct Oxlint and TypeScript dependencies and format
  authored TypeScript separately from generated files.

### Diagnostics

- Add opt-in `check` and `doctor` JSON v1 and bounded `--diff` locations.
  Validate explicit config paths and improve CLI stage and recovery hints.
- Report module and binary disagreements, expose `BffiNativeError` and
  `resolveFeatures`, and improve E001 and E003 macro help.
- Exercise split Bun 1.5 declaration output in JS CI. Runtime floor stays
  at 1.4.2 and package publication formats are unchanged.
- Keep the disposal registry shared across the five public entry points
  in the Bun declaration smoke test. Verify both API factories against a
  native typed error and retain the first changed line on Bun 1.4.2.

### Changed

- Development, CI and release tools use Bun 1.5.0 and `@types/bun`
  1.5.0; the existing Bun 1.4.2 runtime floor is retained.
- CI plans checks from the change set with a single required status;
  the CD pipeline validates annotated tags on main and version pins,
  builds all eight platform packages before publication, and publishes
  the dependency families in order.
- Raw Rust callback/resolver/wake-address APIs explicitly require
  `unsafe`. Callers must uphold the ABI, owning thread and lifetime
  contracts; ordinary JS APIs keep their existing signatures.

### Fixed

- Generated factories now run the runtime handshake, infer task and stream
  declarations and expose disposal. Regenerate TypeScript with the matching loader.
- Encode optional ABI slots consistently, preserve non-null empty strings and
  bytes, reject NUL in cstrings and diagnose mismatched return slots.
- Revoke queued stream wakes before closing JS trampolines, release terminal
  handles and surface native producer errors. Older libraries use polling
  without the additive `bffi_stream_set_wake_v2` capability.
- Build nested CLI scaffolds via their own manifest and descriptor emitter.
  Preserve existing files and diagnose stale generated output in `check`.


- Atomically claim a live handle generation before removal; stale
  handles cannot unlink a recycled object. Retire-list reclamation
  never runs user destructors while its mutex is held.
- Preserve async wakes during polling, prevent cancelled tasks from
  republishing, retire attached terminal tasks, and settle Promise
  rejection when a Rust error contains NUL. Keep resolver trampolines
  alive until delivery and close outside the native callback stack.
- Validate callback ownership and raw arguments; failed binds and
  repeated disposal no longer leak trampolines or close an active one.
- Preserve transient buffer/error ownership on JS exceptions and
  finish remaining resource disposal even if one closer fails.
- Support negative i64 wire values without weakening native u64 checks;
  reject truncated boolean and invalid UTF-8 records.
- Correct Bun 1.5 subprocess exit-code typing and await asynchronous
  test assertions.

</details>

## [0.2.3] - 2026-09-21

A release-pipeline hotfix: 0.2.2 shipped the loader and the CLI at
0.2.2, but the platform binaries stayed at 0.2.1 and the registry
pages froze before the new features reached the documentation.

### Fixed

- The release pipeline stamps the platform packages from the ROOT
  `package.json` version (`bffi pack` reads the CWD manifest), and
  the 0.2.2 bump missed it: all eight `@z2net/bffi-native-*` platform
  packages skipped publishing and `@z2net/bffi-native@0.2.2` pinned
  the 0.2.1 binaries. The bump now covers the root manifest, the
  whole npm family and the native `optionalDependencies` pins.
- The registry-rendered documentation caught up with 0.2.2: the
  `@z2net/bffi` type table documents the Option parameters, the
  sequence fields, the data-carrying enum `{ kind, ... }` objects and
  the named TS aliases; the macros README matrix covers the Option
  parameters and the generic instantiation.

## [0.2.2] - 2026-09-21

The boundary type-system wave: five features closing the biggest gaps
in the accepted type matrix, plus one event-loop robustness fix.

### Added

- **Data-carrying enum variants.** `#[derive(BffiEnum)]` accepts
  tuple and named-field variants; every variant rides the kind
  envelope (a `TAG_RECORD` of the variant name plus positional
  payload fields) and the TS side sees a `{ kind, ... }`
  discriminated union (`kind`, tuple fields `_0`..). Unit-only
  enums keep the byte-identical string shape.
- **`Option<T>` parameters** on the sync boundary paths: `NULL`
  cstring for `Option<&str>`, `len == 0` payloads for records and
  sequences, and the flag-pair ABI names `opt_number`/`opt_i64`/
  `opt_u64`/`opt_ptr_len` for scalars and views (the
  `bun:ffi` null-cstring delivery verified against the real
  runtime).
- **`Vec<T>` sequence fields** in derived records - the same item
  matrix as function-level sequences; `Option<Vec<T>>` follows over
  the `TAG_UNIT` convention.
- **Explicit generic instantiation**: `bffi_impl_wire!`
  (`Pair<u32> as PairU32 { .. }`) emits the alias, the descriptor
  consts and the `BffiWire` impl - the same record-shape tokens the
  derive emits (`E016` rejects non-path targets).
- **Named TS type aliases**: the generated `api.gen.ts` exports a
  type for every record and enum entry (`export type Shape =
  TsOf<"Shape", typeof moduleJson>;`), instantiations included.
- Internal imports across `packages/*` ride the package-alias
  subpath form (`#bffi/*`, `#cli/*` via the package.json `imports`
  map).

### Fixed

- **The event-loop lost wakeup**: an untargeted enqueue landing
  between the registered runner's global drain and its condvar wait
  notified a condvar nobody waited on yet, and the job sat on the
  global queue until the next arrival (observed as a marshal timeout
  on a starved macOS CI runner). The park re-checks the global queue
  under the held slot mutex.
- **Composite diagnostics**: a record/enum parameter or return
  without its derive fails with the `BffiWire` trait bound (E0277,
  custom `#[diagnostic::on_unimplemented]` guidance) instead of an
  E0599 storm anchored in generated code; the expansions no longer
  depend on the trait being imported.

## [0.2.1] - 2026-09-20

A documentation and release-infrastructure patch - no API changes. The
crates.io and npm pages now render the corrected 0.2.0 documentation
(the registry pages are frozen at publish time, so this release ships
them).

### Added

- Benches for the callback round trip, the event-loop enqueue+pump
  cycle and the SIMD UTF-8 validator (criterion, each with a
  correctness gate) - joining the existing wire/handles benches.
- The multi-isolate Worker e2e: two real Bun Workers bind JS-bound
  callbacks, a plain native thread dispatches through `invoke_wait`,
  and the targeted delivery must land on the owning worker.

### Fixed

- The registry-rendered READMEs: the `bffi` install snippet said
  0.1.0; the macros README described the pre-merge expansion roots,
  the internal P1/P2 phase jargon and a phantom `bffi-class` crate;
  `bindJsCallback` documented the callback union without
  `u64`/`string` and with a non-existent `cstring` spelling.
- Every pre-existing oxlint warning resolved (including a real
  `cause` preservation in `resolve.ts` and an honest `pumpUntil` loop
  condition); `bun run lint` is now clean.
- `release-npm` platform jobs install dependencies before running the
  CLI (bun auto-install used to fetch the PREVIOUS published version);
  the workspace root manifest carries the family version (the platform
  packages assembled as 0.1.3 on the first 0.2.0 attempt).

### Changed

- `actions/checkout` and `actions/setup-node` bumped to v5 (the Node
  20 deprecation warning fired on every run).
- `release-compiled` triggers on the release event and attaches the
  eight standalone executables to the release directly.
- The examples repo commits its workspace `Cargo.lock` (reproducible
  e2e gate builds) and consumes the 0.2.0 releases.
## [0.2.0] - 2026-09-20

The callback type matrix is complete, the CLI ships as a standalone
cross-compiled executable, and the JS side runs without a single
`node:` import.

### BREAKING

- **Bun >= 1.4.2** is required (was 1.4.0), enforced at runtime by
  the version gate. 1.4.1 fixes an intermittent Windows JIT bug when
  optimized code passes an ArrayBuffer to a `bun:ffi` pointer
  argument (the bffi hot path); 1.4.2 fixes a musl GC crash and a
  rare JIT crash in long-running processes. The release workflows
  now publish from the tested version.
- `resolvePlatformBinary()` and `createNative()` are now ASYNC
  (they verify the platform package's integrity digest through
  Bun.file, whose readers are async).
- Removed the unused exports `makeFreeBuffer`, `fileUrl`,
  `streamToWeb`, `isNamedTs` and `decodeErrorEnvelope` /
  `ErrorEnvelope` from `@z2net/bffi`, and `requirePositional` from
  `@z2net/bffi-cli`.

### Added

- **Callback value matrix is complete.** `Value`/`ValueType` gained
  `U64` (the exact carrier, wire tag 10) and `Wire` (a pre-encoded
  composite; wire tag 9 is the callback-SIGNATURE marker for "any
  record or sequence"). `decode_args` accepts `TAG_U64`,
  `TAG_RECORD` and `TAG_SEQ`, so JavaScript can pass bigints above
  `i64::MAX`, arrays and records into native callbacks. Exact-carrier
  matching is lenient in-range both ways (the value-level mirror of
  `decode_u64_lenient`): the JS encoder picks the tag by value.
- **JS-bound dispatch matrix extended**: `u64` parameters and
  returns, and `cstring` RETURNS (copied out immediately - the
  pointer is call-scoped). The JS `CbType` gained `"u64"` and
  `"string"`. The full round trip through a REAL bun:ffi JSCallback
  is verified end to end by the reference cdylib
  (`bffi_test_roundtrip_string` + the `BFFI_E2E`-gated suite).
- `AsyncValue::U64`: async fn results above `i64::MAX` stay exact
  (previously narrowed through `as i64`).
- **Standalone `bffi` executable**: `bun run compile:cli` builds the
  CLI with `--compile --bytecode` for all 8 platform targets
  (`--host-only` by default); the `release-compiled` workflow
  cross-compiles and attaches the binaries to the release. Requires
  Bun 1.4.1+ (bytecode cross-compilation).
- `fuzz callback_args`: libFuzzer target over the callback argument
  decoder, registered in the weekly fuzz run.
- Integration tests for the stream runtime (pull order, push
  protocol, `Ctx::fail`, the `bffi_stream_*` ABI helpers); CI now
  compile-checks every one of the 12 feature slices.

### Fixed

- The thread-binding unit tests no longer flake under parallel test
  runs (a crate-wide test lock serializes the process-global
  JS-thread state; previously 3 of 5 runs could fail).
- `bffi check`/`bffi doctor`: a `--config` path without a `/.bffi/`
  segment sliced the last character off the project root
  (`slice(0, -1)`); all four root-resolution copies collapsed into
  one `rootFromConfigPath()`.
- `u64` async results no longer narrow through `as i64`.
- Encoding artifacts (`┬з` -> `§`) and broken links across
  CALLING-CONVENTION.md, READMEs and the i18n docs; AGENTS.md and
  its translations now describe the real three-crate layout.

### Changed

- Zero `node:` imports across the packages and scripts: integrity
  verification reads through `Bun.file`, the benchmark joins paths
  with `joinOut`.
- Module decomposition: the `invoke_wait` machinery lives in
  `callback/wait.rs` (registry unchanged), codegen canonicalization
  in `codegen/canonical.ts`, the loader type DSL in
  `loader/api-types.ts` - no public API changes.
- Dev dependencies pinned (lefthook 2.1.12, oxlint 1.81.0,
  typescript 7.0.2); `.gitignore` pruned (the unanchored `build/`
  rule shadowed `crates/bffi/src/build/`); docs: BINDING-GUI gained
  ru/zh translations, SECURITY.md documents the `--no-ffi-cc`
  hardening flag.
- The workspace `Cargo.lock` is committed: the release builds
  (platform cdylibs) are reproducible, and `cargo deny` / `cargo
  audit` in CI check the exact shipped dependency graph instead of a
  freshly-resolved one.

## [0.1.3] - 2026-09-14

### Multi-isolate JS threads (Bun 1.4 workers)

- The single process-global JS-thread slot is now a REGISTRATION
  TABLE: every JS isolate (the main script and each `Worker`) binds
  its own thread with `set_js_thread()`; registrations are
  idempotent and die with the thread.
- The event loop keeps the global queue for untargeted jobs and adds
  per-isolate slot queues (`enqueue_to`): JS-bound callback waits,
  stream wakes and async resolver deliveries are TARGETED to the
  owning isolate - a job never crosses an isolate boundary. A
  departed worker fails fast (LoopStopped) instead of hanging.
- New explicit shutdown half: `unset_js_thread()` /
  `unsetJsThread()` / the `bffi_callback_unset_thread` export. A
  Worker calls it before exiting (a TERMINATED worker thread never
  runs TLS destructors on Windows).
- New example `examples/workers`: two isolates on one native
  library, concurrent native calls, `invoke_wait` cross-isolate
  delivery with a proof the callback ran in the worker, and the
  graceful-death path.

### Specialized codegen (hot path)

- Generated modules emit one wrapper per function/method/field/
  constructor with the symbol and out-slot TypedArray hoisted, exact
  positional parameters and inlined encode/decode - micro
  benchmark of a single out-slot call: **3.8x** (8.8M -> 33.7M
  calls/s).
- Emitted signatures are annotated through `TsOf<...>` against the
  embedded schema literal, so `tsc` type-checks the generated
  factory with the same `ApiOf` mapping consumers see.
- Classes emit real class bodies (`handle`, `release()`, getters,
  methods) instead of runtime-built wrappers.

### Dispose protocol and ergonomics

- `Symbol.dispose` on class instances (= `release()`), on
  `bindJsCallback` results (= idempotent revoke + JSCallback close -
  the trampoline used to leak), on stream iterators (= early drop +
  wake-trampoline close) and on the whole Api (= retires every
  JSCallback trampoline of the library through a per-lib registry).
- `streamToWeb()`: adapter from a bffi stream into a native
  `ReadableStream` (pipelines with CompressionStream and friends);
  cancelling the reader releases the native stream early.
- `installMemoryPressureGC()`: hooks the Bun 1.4
  `process.on("memoryPressure")` event to run a synchronous GC pass,
  driving FinalizationRegistry finalizers so native handles release
  before the OS applies pressure.

### Platforms

- New platform package `@z2net/bffi-native-win32-arm64-msvc` (Bun
  1.4 ships native Windows ARM64; the CI matrix and the
  optionalDependencies pins include it).
- 32-bit systems (i686, armv7) are explicitly unsupported - Bun
  itself ships 64-bit builds only; the resolver error says so.

### Compatibility notes

- Multiple JS isolates are now first-class; code that relied on "the
  first binder wins forever" should call `unsetJsThread()` on
  shutdown or treat later registrations as additional workers.
- Generated modules no longer import `createApi`; the generic
  factory remains available as `createApi`/`createApiFromLib` for
  hand-rolled loaders.

## [0.1.2] - unreleased

### Release alignment

- The npm family (`@z2net/bffi`, `@z2net/bffi-cli`,
  `@z2net/bffi-native` and the seven platform packages) is aligned
  at one version: 0.1.2; `bun.lock` re-synced (the platform
  `optionalDependencies` pins move 0.1.0 -> 0.1.2 - publish order
  is platform packages first).

### Breaking

- `#[bffi]` / `#[bffi_async]` / class macros without options emit
  facade paths (`::bffi::{core, types, dts, object, build, r#async}`);
  `crate = "bffi"` is accepted (identical to the default),
  `crate = "direct"` selects the pre-merge roots.
- `E` in `Result<T, E>` must satisfy `Into<BffiError>`; the shim
  returns the converted error's `status_u32()` (u32), and the
  exported status of every sync/class shim is the raw `u32`.
- `ModuleDef` grew the `records`, `enums` and `errors` tables -
  every `ModuleDef` literal needs the new fields.
- `#[derive(BffiError)]` variants carry user codes `0x1000..=0xFFFF`
  that replace the framework `13 (DomainError)` in the ABI status.

### Added

- **B1 composites**: `#[derive(BffiRecord)]` / `#[derive(BffiEnum)]`,
  wire tags `TAG_RECORD (7)` / `TAG_SEQ (8)`, record/enum/`Vec<T>`
  parameters and returns, `ModuleDef.records` / `ModuleDef.enums`,
  TS interfaces and enum unions in `.d.ts`, `ApiOf` resolution and
  the `examples/records` e2e suite.
- **B2 streams**: `#[bffi_stream]` in both shapes - pull
  (`impl Iterator<Item = T> + Send`) and push (`async fn(ctx:
  Ctx<T>, ...)`, bounded 256, backpressure) - as a JS
  `AsyncIterableIterator<T>`; wire `TAG_U64 (10)` / `TAG_ERROR (11)`;
  `ErrorCode::Pending (14)`; `Result` items arrive as `T | Error`;
  `examples/streams` e2e.
- **B3 typed errors**: `#[derive(BffiError)]` (user codes, variant
  name, payload record, `RUST_BACKTRACE`-gated backtrace), the rich
  `TAG_ERROR` envelope, `e.code` / `e.name` / `e.payload` /
  `e.nativeStack` on the JS side (best-effort), `ModuleDef.errors`
  and the loader-JSON `errors` table; `examples/errors` e2e.
- **B4 composites completion**: `Vec<Vec<u8>>` (`Uint8Array[]`),
  `Option<Record>` / `Option<Vec<T>>` returns (`| null` over the
  0-handle convention), push `ctx.push(Ok/Err)` pinned by e2e, and
  async composite returns (`Promise<Sample>`, `Promise<number[]>`)
  via `AsyncValue::Wire`.
- **A1 async Option**: `Option<T>` async returns in every shape
  (`Option` of buffers, records, sequences; `Result<Option<T>, E>`);
  `None` maps to `null` across nine `Promise<... | null>` descriptor
  spellings.
- **A2 stream wake**: the `bffi_stream_set_wake` ABI export
  (best-effort) fires the JS wake trampoline through the event loop
  when a push producer delivers into an empty buffer or completes -
  a pull waiting on `Pending` resumes instantly; the bounded timer
  stays as the lost-wake-up fallback.
- **A3 stress e2e**: mixed concurrency (24 parallel tasks with a
  failure and a timeout) and interleaved push streams.
- **Phase 3.5 `invoke_wait` + JS-bound handles**: the marshalled
  callback invocation (any native thread, bounded timeout) now
  dispatches both callback tables - natively registered closures
  and JS-bound callbacks (`bffi_callback_bind`); `Value` grows
  `Unit`/`Str`/`Bytes`. The `examples/wry` webview binding drops
  its forwarder workaround and calls the JS-bound handler
  directly.
- **Phase 3 `examples/wry`**: a full webview window driven from
  Bun - wry 0.57 + winit 0.30 pinned, the window and event loop
  on a dedicated native thread, IPC round trips through
  `invoke_wait`, graceful shutdown, window-free Rust tests plus
  an env-gated real-window e2e (`BFFI_WRY_E2E=1`).
- **Phase 4 guide**: `docs/BINDING-GUI.md` - the threading model,
  the `invoke_wait` contract, IPC round trips, keep-alive and
  shutdown, packaging notes (WebView2 / GTK / WKWebView).
- The repository `AGENTS.md`, `DESIGN.md`, `CALLING-CONVENTION.md`
  (sections 4, 9.1, 10, 11) and the README document every contract
  above.

### Fixed

- Stream shims return the `u32` status under `catch_unwind` (the
  E-contract change had left the release path on `ErrorCode`).
- The loader-JSON golden regeneration now uses the correct test
  target name (a dash-vs-underscore typo had silently skipped the
  overwrite step).
- Async `Result` err channel converts through `Into<BffiError>` -
  derived user codes no longer flatten into a `Display` message.

## [0.1.1] - 2026-08

- crates.io release of `bffi` / `bffi-macros` (the facade crate
  covering the whole stack), CI feature-slice checks, doctor
  hardening.

## [0.1.0] - 2026-07

- First public cut: the `#[bffi]` / `#[bffi_async]` /
  `#[bffi_class]` macro family, the runtime ABI (`bffi_error_*`,
  the buffer pair), the typed loader + codegen pipeline
  (`@z2net/bffi`), the `bffi` CLI, the platform-package flow and
  the reference native module family.
