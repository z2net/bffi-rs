# bffi

## Writing a full-1 module

For a project beside the candidate checkout, use local sources.

```toml
[dependencies]
bffi = { path = "../bffi-rs/crates/bffi", version = "=0.3.0" }
sha2 = "0.10"
```

The facade pins its matching macros. A staged consumer needs both crates
from the same build. For fast-1, explicitly set `profile = "fast-1",` in
the aggregate and select that profile in the client (ABI 2, schema and
wire 4, error version 3).
Keep panic unwinding enabled for the release cdylib. Also emit an rlib
so the project's emit-json binary can call `module_def::emit(&path)`.

```rust
use sha2::{Digest, Sha256};
fn digest(input: &[u8]) -> [u8; 32] { Sha256::digest(input).into() }

#[bffi::bffi_export]
fn add(a: u32, b: u32) -> u32 { a.wrapping_add(b) }

bffi::bffi_module!(
    module = "math", id = "math", sha256 = digest,
    functions = [add], types = [], classes = [], callbacks = []
);
```

This signature selects direct dispatch. Register classes with
`#[bffi_export_class]`. Only declared shared classes can retain, downgrade
and transfer. Keep borrowed inputs within a synchronous call. Drain owner
work until close acknowledges cleanup.

**0.3.0 is an unpublished candidate for stable release.** Bun 1.5.x is primary
(pin 1.5.0), with best-effort 1.4.x support from 1.4.2. Rust 1.88.0
is the declared source minimum. See [release gates](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/docs/CI-CD.md#candidate-evidence).
Development pins Rust 1.98.0. Prebuilt users need no Rust toolchain.

New bindings select **full-1** (ABI 2, schema 3, wire 3, E2).
Keep config `bffi: 1`. Omitted `abi` selects 2. For a v1 project add
`abi: 1` to its config, use `--abi 1` for standalone CLI commands and
`load(oldSource, oldPath, { abi: 1 })` for legacy JSON text. Leave old
descriptors and generated `createApiFromJson` imports intact. Conflicting
selections fail. There is no automatic downgrade. Only open trusted local
libraries. Their initializers run before a probe can reject them.

## Legacy macro guide (ABI 1)

The following examples target earlier releases. Select ABI 1 explicitly.

[![Crates.io](https://img.shields.io/crates/v/bffi)](https://crates.io/crates/bffi)
[![License: MIT](https://img.shields.io/badge/License-MIT-3DA639)](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/LICENSE)
[![Rust](https://img.shields.io/badge/Rust-1.98.0-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org)

The single Rust crate of [bffi-rs](https://github.com/z2net/bffi-rs) -
a native-binding framework for [Bun](https://bun.sh), the `napi-rs`
equivalent built on `bun:ffi` and a thin C ABI.

Write a Rust module, annotate it, and import fully typed functions
from TypeScript. Historical 0.2 dependency for legacy bindings:

```toml
[dependencies]
bffi = "0.2"
```

## Quick start

```rust
use bffi::bffi;

/// Adds two numbers.
#[bffi]
pub fn add(a: u32, b: u32) -> u32 {
    a.wrapping_add(b)
}
```

The `#[bffi]` macro generates the C ABI shim (status + out-parameter,
copy by default, panics converted to JS errors) plus a const
descriptor consumed by the `@z2net/bffi` TypeScript loader - no
hand-written bindings anywhere. The generated paths target this
crate's namespaces (`::bffi::core`, ...) out of the box; an optional
`crate = "<name>"` redirects them to another facade, and
`crate = "direct"` selects the pre-merge crate roots.

## Features

| Feature | Unlocks | Enables |
| --- | --- | --- |
| `core` *(default)* | generational handles, Registry, boundary policy | - |
| `types` *(default)* | conversions, SIMD UTF-8, the wire codec | `core` |
| `error` *(default)* | `BffiError` -> JS Error mapping | `core` |
| `dts` *(default)* | descriptor IR + renderers | - |
| `object` *(default)* | `ObjectWrap<T>` ownership | `core` |
| `build` *(default)* | runtime ABI exports, loader JSON, d.ts emitters | core/types/error/dts |
| `callback` *(default)* | two-direction callbacks + generic ABI | core/types/build |
| `event-loop` *(default)* | the job queue (`pump`/`run`/`marshal`) | core/callback |
| `async` *(default)* | Rust futures as JS Promises | core/types/build/event-loop |
| `stream` *(default)* | Rust iterators as JS async iterators (pull-chunk) | core/types/build |
| `macros` *(default)* | `#[bffi]`, `#[bffi_async]` (dep: `bffi-macros`) | core/types/build/dts |
| `class` *(default)* | `#[bffi_class]`, `#[bffi_impl]` | macros/object |
| `tokio` | poll async tasks on a tokio runtime | async |

Tokio is optional. Enable it with `features = ["tokio"]`. To trim the
default set, use `default-features = false` and select the slices you need.

## Async

Annotate an `async fn` and await it from JavaScript as a `Promise`:

```rust
use bffi::bffi_async::sleep;
use std::time::Duration;

/// Doubles after a short delay.
#[bffi::bffi_async]
pub async fn double_async(x: u64) -> u64 {
    sleep(Duration::from_millis(15)).await;
    x * 2
}
```

Cancellation is cooperative, timeouts are first-class combinators,
and tokio is an opt-in executor (`features = ["tokio"]`).

## Streams

Annotate an iterator-returning fn and consume it with `for await`:

```rust
/// Streams `1..=count`.
#[bffi::bffi_stream]
fn numbers(count: u32) -> impl Iterator<Item = i32> + Send {
    (1..=count).map(|n| n as i32)
}
```

Slow producers use the push shape - an async fn over a `Ctx<T>`
channel with backpressure (`ctx.push(item).await` parks the
producer while the JS side has not drained):

```rust
#[bffi::bffi_stream]
async fn readings(ctx: bffi::stream::Ctx<f64>, count: u32) -> Result<(), MyError> {
    for i in 0..count {
        bffi::sleep(Duration::from_millis(5)).await;
        ctx.push(f64::from(i)).await?;
    }
    Ok(())
}
```

Items ride the shared wire codec (numbers, strings, bytes, exact
`u64`, records/enums, `Result` items as `Error` values).

## Classes

```rust
use bffi::{bffi_class, bffi_impl, bffi_constructor};

/// A counter.
#[bffi_class(tag = 0x0150)]
pub struct Counter {
    pub value: u32,
}

#[bffi_impl]
impl Counter {
    /// Creates a counter.
    #[bffi_constructor]
    pub fn new(start: u32) -> Self {
        Self { value: start }
    }
}
```

The JS side gets a constructor with methods and a `release()`
(`FinalizationRegistry` covers GC).

## The JS side

The TypeScript integration ships separately:
[`@z2net/bffi`](https://www.npmjs.com/package/@z2net/bffi) (the
pipeline + typed loader), [`@z2net/bffi-cli`](https://www.npmjs.com/package/@z2net/bffi-cli)
(scaffold/build/pack) and
[`@z2net/bffi-native`](https://www.npmjs.com/package/@z2net/bffi-native)
(the reference module, pending publication for 0.3.0). One JS call takes a crate from
`cargo build` to a fully typed API - see the
[bffi-rs repo](https://github.com/z2net/bffi-rs) for the complete
documentation and examples.

## Safety model

- Copy by default across the FFI boundary; zero-copy only through
  the explicit `bffi::unsafe_zero_copy` door.
- Generational handles + type tags: a stale handle can never reach a
  reused slot.
- Panics never cross as undefined behavior: release builds convert
  them into JS errors.
- In 0.3.0 raw callback, resolver and wake-address APIs now require
  explicit `unsafe`. Uphold the ABI, owning thread and lifetime contracts.

## Minimum Bun version

The TypeScript side requires Bun >= 1.4.2 (runtime floor); this repository builds and tests with Bun 1.5.0.

## License

MIT - see [LICENSE](https://github.com/z2net/bffi-rs/blob/02f6372b3a0536d661f98ecdef9a6225e6f3298b/LICENSE).
