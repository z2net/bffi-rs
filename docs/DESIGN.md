# bffi-rs - Design Document

## W17 default

For the unpublished 0.3.0 candidate, [fast-1](FAST-1.md) requires an explicit
ABI 2 build and client (schema and wire 4, error version 3). The dated
design below preserves the original architecture and ABI 1 examples.

New bindings select **full-1** (ABI 2, schema 3, wire 3, E2).
Keep config `bffi: 1`. Omitted `abi` selects 2. For a v1 project add
`abi: 1` to its config, use `--abi 1` for standalone CLI commands and
`load(oldSource, oldPath, { abi: 1 })` for legacy JSON text. Leave old
descriptors and generated `createApiFromJson` imports intact. Conflicting
selections fail. There is no automatic downgrade. Only open trusted local
libraries. Their initializers run before a probe can reject them.

The [approved W17 decision](adr/ADR-W17-r2.md) is preserved byte-for-byte,
including its original draft header. Approval covers the design. See
[verification status](CI-CD.md#candidate-evidence) for execution limits.
The Rust aggregation drives one canonical descriptor, probe and dispatch.
The Bun projection supplies generic calls and generated types. A single
owner controls delivery and retirement. Keep [legacy profiles](TYPE-SUPPORT.md#earlier-profiles)
separate wherever the original design below describes v1 shims or TLS.

[English](DESIGN.md) | [Русский](i18n/ru/DESIGN.md) | [简体中文](i18n/zh-CN/DESIGN.md)

**Status:** Accepted  
**Date:** 2026-09-10  
**License:** MIT  
**Repository:** https://github.com/z2net/bffi-rs  
**Contact:** contact@z2net.com

---

## 1. Purpose

`bffi-rs` is a native-binding framework for **Bun only** - the `napi-rs` equivalent for the Bun runtime.

A native module is written in Rust, compiled to a `cdylib`, and consumed from TypeScript through `bun:ffi` and a thin C ABI. The framework does not depend on Node-API and is not compatible with Node.js or Deno; it is native to the Bun ecosystem by design.

## 2. Goals

- **Safety at the FFI boundary** - the boundary is where Rust's guarantees end; the framework puts explicit rules in its place.
- **Clear ownership** - every value crossing the boundary has one side responsible for it, expressed in the types.
- **Developer experience** - annotate, build, import typed functions; errors are diagnostics, not mysteries.
- **Long-term maintainability** - small modules, built bottom-up; deterministic artifacts that can be committed and diffed.
- **Bun-first** - no compromises for other runtimes.

## 3. Architecture overview

Three planes, connected by one contract:

```mermaid
flowchart LR
    R["Rust stack<br/>(one crate: feature-gated modules, facade on top)"]
    A["thin C ABI<br/>(uniform shape: status + out-param)"]
    J["JS integration<br/>(pipeline, loader, CLI)"]

    R --> A --> J
```

**Rust side, bottom-up.** The published crate `bffi` contains the whole stack as feature-gated modules with the pre-merge names preserved (`bffi::bffi_core`, `bffi::bffi_types`, ...): `bffi-core` is the foundation (generational handles, the object registry, the boundary policy); above it `bffi-error` (the `BffiError` -> JS Error mapping), `bffi-types` (conversions, SIMD UTF-8, the shared wire codec), `bffi-object` (ObjectWrap), `bffi-callback` (two-direction callbacks and the generic callback ABI), `bffi-event-loop` (queue and drains), `bffi-async` (Rust futures as JS Promises), `bffi-dts` (descriptor IR and renderers), `bffi-build` (runtime ABI exports and the loader JSON). The separate proc-macro crate `bffi-macros` (physically unavoidable: a proc-macro cannot live inside a normal crate) provides `#[bffi]`, `#[bffi_async]` and the class macros, sharing internals in its `support`/`class` modules. The facade re-exports everything flat, plus the `core`/`types`/`dts`/`object`/`build`/`r#async` namespaces the macro expansions name by default. `bffi-native` is the reference cdylib.

**JS side.** `@z2net/bffi` (packages/bffi) is the config-driven pipeline - cargo build, loader JSON, generated TypeScript, dlopen - plus the typed runtime loader. `@z2net/bffi-cli` (packages/bffi-cli) is the `bffi` CLI: init, inspect, build, check, doctor, codegen, pack, fetch. `@z2net/bffi-native` (packages/native) is the published reference native module family.

**How an export travels.** Every annotated item produces two things at compile time: a thin C shim with one uniform ABI shape (status plus out-parameter) and a descriptor. The descriptors aggregate into a single module definition per crate; that aggregation is the complete machine-readable truth about the exports. Because the schema is complete, the JS side drives everything generically - symbol lookup, argument marshalling, result and error decoding - with no hand-written bindings.

## 4. Safety model

For explicit ABI 1, preserve the schema v1 surface. Keep
metadata validation shared between loader, generator and Inspector. A
previous v1 descriptor can omit ABI version, exports hash and the optional
type tables. The loader still negotiates ABI compatibility with the library.
See [type evidence](TYPE-SUPPORT.md) and the
[calling convention](../crates/bffi/CALLING-CONVENTION.md).

These are invariants, not implementation details:

| Invariant | Rationale |
| --- | --- |
| Copy by default across the boundary. | No shared lifetimes between two languages unless explicitly asked for. |
| Zero-copy only through `bffi::unsafe_zero_copy`. | A dangerous capability must be visible at the call site and never inferred. |
| Generational handles + type tags. | A stale or mistyped handle can never reach a reused slot or the wrong type. |
| Every `extern "C"` body runs under the boundary policy: bare in debug (for debuggability), `catch_unwind` in release. | The artifact is a cdylib loaded **into** the Bun process - an abort kills the host. Panics become JS errors in production and never cross as undefined behavior. |
| UTF-8 is the canonical boundary encoding. | One string contract; `bun:ffi` cstrings stay well-defined. |
| Ordinary Rust APIs are safe; raw callback addresses require explicit `unsafe`. | A raw trampoline cannot be validated by Rust; callers must guarantee its ABI, owning thread and lifetime. |
| Errors are values: `BffiError` = code + message + source; domain errors convert losslessly. | The JS side drains them into `Error` with `cause` - failures are structured, never silent. |
| Stable E-codes for macro diagnostics. | Macros must fail with readable, greppable errors, not token soup. |

### V1 synchronous calls and buffer ownership

The generic loader owns one out slot per synchronous wrapper that has
an out parameter, including constructors, methods and getters. A
reentrant invocation borrows an uncached temporary slot. The wrapper
extracts the result before releasing the slot and decodes that value
outside the lease. The persistent payload footprint is 1–8 bytes plus
one typed array per eligible wrapper. Void calls need no slot. Task
and stream starts keep their call-local storage.

The default transient-buffer reader queries length, copies from the
native view and releases the handle. Rebuild with the current
`bffi_runtime_abi!`, update the JS runtime and regenerate bindings to use
`{ bufferCopyRelease: true }` with `createApi` or `createApiFromJson`.
The extended reader validates length and prepares the final JS array
before transferring ownership to the native copy-and-release export.
It preserves owned results and the ordinary ABI/version/hash handshake.
Before replacing a rebuilt library with W15, turn the option off in all
callers. [ABI contract](../crates/bffi/CALLING-CONVENTION.md#5-runtime-exports-generated-by-bffi_runtime_abi)

`invokeCallback` borrows encoder scratch only for the synchronous
JavaScript-to-Rust call. Each FfiLib in each JS runtime retains up to
four idle backing buffers, at most 16 KiB each and 64 KiB in total.
Active leases are exclusive, and disposal clears idle scratch and
discards later returns. Public encoders return owned arrays.

The W16 candidate also routes only transient buffer tag `0x0401` through
a published Registry entry. Acceptance of this change depends on the
isolated load benchmark. [ADR W16](adr/ADR-W16.md)

## 5. Async & event loop model

JavaScript runs on one thread **per isolate**. Three roles cooperate around it:

- **JS thread(s)** - only threads that execute JavaScript; each drains its own event-loop slot queue (and the global queue). Bun 1.4 workers are threads of the same process, so a process hosts one JS thread per isolate - the main script registers its own, every `Worker` registers its own (`set_js_thread`), and the registration dies with the thread (or explicitly via `unset_js_thread`).
- **Executor workers** - poll Rust futures; they never touch JavaScript.
- **Timer thread** - serves deadlines (sleep, timeouts); it never touches JavaScript either.

Task resolution and callback invocations that originate off a JS thread are **delivered, not executed**: they are enqueued and run on a JS thread while it drains. A call made from the wrong thread is rejected (marshalled through the queue), never smuggled onto JavaScript. Deliveries whose target is a specific isolate (its `JSCallback` trampolines: JS-bound callbacks, stream wakes, async resolvers) are **targeted** to the owning thread's slot queue - a job never crosses an isolate boundary.

**Session shutdown.** [manageSession](SESSION-LIFECYCLE.md) shares the
library disposer and admission state for a symbol table in one isolate.
The owner starts calls synchronously and explicitly pumps completion.
A closed session confirms tracked JS cleanup only. Native workers and
other isolates may still be active. Class instances retain separate owners.

**Stream wake lifetime.** Every wake registration is an owner-thread
revocable token. Replacement, explicit drop, and observed terminal
results invalidate any queued deliveries before a JS trampoline can
be closed. The C ABI advertises this guarantee with the additive
`bffi_stream_set_wake_v2` export; older native binaries use the existing
bounded polling fallback. Terminal stream slots are reclaimed rather
than retaining tombstones indefinitely. JS iterators keep their own
completion state.

The drain is an **explicit contract**: the embedding code pumps (or runs the loop) when it chooses - typically on a documented periodic pattern. The framework never installs hidden timers or pumps implicitly. Cancellation is cooperative - a cancelled task is dropped at its next poll - and timeouts are first-class combinators. Tokio is an opt-in executor choice, not a requirement.

The executor serializes ready/parked/polling transitions under one scheduler lock: a wake during polling stays recorded until the pending future is published, and cancellation removes the entry so a pending return cannot republish it. Future polling and destruction occur outside that lock. An attached task's handle is retired when its terminal outcome is transferred to a one-shot delivery job, while an unattached outcome remains available for late attachment. A Rust caller that will not attach must call `discard(handle)` to retire the handle and cancel a running task. A raw resolver attachment is unsafe on Rust's side; the JS loader keeps the trampoline pair alive until delivery has returned, then closes both at a subsequent macrotask. Disposing an API requests cancellation for attached tasks; callers must still drain the event loop until outstanding promises settle. Stopped loops and departed isolates cannot deliver queued results.

## 6. TypeScript & codegen model

**Descriptors are the single source of truth.** One aggregation per crate flows into a canonical, deterministic loader JSON (schema v1), from which a deterministic renderer produces the typed TypeScript module with exact types. Generated files are byte-stable: safe to commit, safe to diff.

For CLI-scaffolded crates, `crate.emitJsonBin` names a Cargo binary
that writes the aggregation to the output path passed by the pipeline.
Cargo selects the configured manifest explicitly, and the same target
directory is used for compilation and artifact lookup. Loader JSON
belongs under the project's `.bffi/`, even if the Rust crate is nested.
The runtime ABI macro and descriptor emitter use the same `ModuleDef`,
so the exports-hash handshake verifies the generated pair. Existing
crates can omit the emitter field and retain their own build script.

Both factories call `initializeLib` before exposing functions. Task and
stream descriptors select their ABI groups, including class methods.
Explicitly disabling a required group fails before a native call. The
hash detects drift between trusted build outputs. It does not authenticate
the binary. Dispose cancels attached tasks and releases streams and
registered callbacks. The library remains mapped. Release individual
class instances separately with `using` or `release()`.

There are no hand-written bindings. When descriptors and generated files disagree, `bffi check` fails - drift is a build error, not a runtime surprise.

## 7. Distribution model

Distribution is **platform npm packages**, napi-rs style:

- A base package declares one `optionalDependencies` entry per platform, **exact-pinned**; npm/bun installs only the entry matching the host.
- Every artifact follows one naming convention, and `resolvePlatformBinary` maps platform -> package -> binary path. `bffi pack` assembles a platform package from a built cdylib.
- Platform packages are published **first** (or together with) the base package; a partial matrix is visible at install time, not discovered at runtime.

Supported targets are eight 64-bit triples: `win32-x64-msvc`, `win32-arm64-msvc`, `linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, `darwin-x64`, `darwin-aarch64`. There are no 32-bit targets.

## 8. Examples as executable specifications

The example modules live in their own repository,
[bffi-examples](https://github.com/z2net/bffi-examples); each one is a
standalone crate there and doubles as an end-to-end test of one slice
of the design:

- [sqlite](https://github.com/z2net/bffi-examples/tree/main/sqlite) - the full pipeline on a real workload.
- [async](https://github.com/z2net/bffi-examples/tree/main/async) - futures as Promises, cancellation, timeouts, the explicit pump, composite and `Option` results.
- [event-loop](https://github.com/z2net/bffi-examples/tree/main/event-loop) - queue, drains, marshal.
- [callbacks](https://github.com/z2net/bffi-examples/tree/main/callbacks) - both directions, the JS-thread gate, marshal delivery.
- [records](https://github.com/z2net/bffi-examples/tree/main/records) - the composite matrices: records, enums, sequences, `Option` fields and returns.
- [streams](https://github.com/z2net/bffi-examples/tree/main/streams) - pull and push producers, backpressure, `Result` items, wake-driven delivery.
- [errors](https://github.com/z2net/bffi-examples/tree/main/errors) - `#[derive(BffiError)]`: user codes, `e.name` / `e.payload`.
- [wry](https://github.com/z2net/bffi-examples/tree/main/wry) - a webview window driven from Bun (the GUI-binding reference; see [docs/BINDING-GUI.md](BINDING-GUI.md)).

## 9. Decisions log

Accepted decisions, one line each:

| Topic | Decision |
| --- | --- |
| Compatibility | Bun only; no Node.js / Deno layers. |
| Buffers | Copy by default; zero-copy only via `bffi::unsafe_zero_copy`. |
| Handles | Generational index + type tag (`u64`). |
| Panics | Convert to JS `Error` in release; abort allowed in debug only. |
| Boundary strings | UTF-8 canonical. |
| C ABI | Uniform shape: status + out-parameter, for every export. |
| Event loop | Explicit pump/run contract; deliveries execute on the JS thread. |
| TypeScript | Descriptors are the single source of truth; deterministic generation; schema v1. |
| Distribution | Platform npm packages over a monolithic binary; exact pins. |
| Toolchain | Bun >= 1.4.2 (runtime); Bun 1.5.0 (development/release); Rust 1.98.0 (pinned). |
| Targets | 64-bit only (eight triples); no 32-bit for now. |
| Diagnostics | Stable E-codes for macro errors. |
| Native-thread callbacks | `invoke_wait` marshals a callback onto the JS thread and waits with a mandatory timeout (`Timeout = 15`); the JS thread must pump. |
| Option values | `Option` crosses the wire as `TAG_UNIT` (fields, returns, async); nested `Option<Option<T>>` is rejected. |
| Generic types | No monomorphization magic: a concrete instantiation registers explicitly via `bffi_impl_wire!` (`Pair<u32> as PairU32` - alias, descriptor consts and the `BffiWire` impl, the same record-shape tokens the derive emits) under a distinct wire name. |
| License | MIT. |

## 10. Non-goals

- Node.js or Deno compatibility.
- API compatibility with `napi-rs`.
- Hiding the FFI boundary behind magic - the boundary stays legible and explicit.
- Zero-copy as a default.
- 32-bit targets (for now).
- Maximum performance at any cost on day one.

## 11. Contact

- GitHub Issues / Discussions
- Email: **contact@z2net.com**

## Native error diagnostics

The JS type `BffiNativeError` extends `Error` structurally. Check the
optional `code`, variant `name`, `payload` and `nativeStack` after narrowing
the caught value. Native status takes priority over an optional user code.
The optional `stage` identifies `async.attach`, `async.reject` or `stream.next`.
Async rejection carries text only in this ABI. Synchronous rich error fields
are read independently when their accessors exist. The JS metadata adds
no required C symbols. Payloads can contain bigint and application data.
Avoid logging them wholesale.

## Development tools

`inspect` canonicalizes both local schema files before an optional first-file
handshake via initializeLib. It compares metadata including documentation
and declaration order. Schema v1 carries ABI slots and JS-facing types,
with no Rust source signatures. Hash equality cannot authenticate a binary.

The [inspector](ABI-INSPECTOR.md), generator and plugin share the schema
[validator](WIRE-VALIDATION.md). It checks transport types and follows named
fields and enum payloads. A sequence can break a layout cycle. A handle
alone leaves payload identity ambiguous. Review classifications are hints.

The [plugin](BUN-PLUGIN.md) requires explicit trust. A registry maps exact
aliases to Cargo projects. The original `bffi:local` form maps to one entry.
Only imported modules build. The consumer opens each sidecar with `open()`
and can opt into the callback ABI through `openCallbacks()`. Each isolate
owns its own handles. The [profiling driver](../scripts/profiling/README.md)
runs bounded host workers. Its report schema 2 evolves independently of
loader schema 1 and the native ABI.

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](FAST-1.md).
