# Comparative profile (BFFI-007)

Use a trusted local checkout. Run these commands from its root on Linux with
Bun 1.5.0 and Rust 1.98.0. Avoid concurrent builds in the same target directory.

```sh
bun install --frozen-lockfile --ignore-scripts
mkdir -p target/profile
bun run profile:compare > target/profile/comparison.json
bun run build:profile
```

The opt-in fixture feature adds a record echo and a timed Rust control.
Rebuild the regular fixture with `bun run build:profile` to restore the default.
This independent comparison document leaves profile schema 2 unchanged.
The runner generates bindings in target/profile, builds a machine-code
worker with Bun --compile --aot, and emits a single comparisonSchema 1
document only after all comparisons pass. No fallback. Each worker has
a 15 s timeout and the compiler has a 60 s timeout.

Each of four rounds starts six fresh processes (direct, generated and
generic on JIT and AOT), reversing the order on alternate rounds. All use
the same cdylib, schema, host and Bun revision. Cold times start after
imports. Direct setup reports declaration generation, open, validation,
ABI handshake, optional thread lookup with generic wrapper creation, then
raw symbol setup. A forwarding Proxy times reads at the first ABI symbol
and the subsequent thread hook. These approximate intervals include
observer overhead. Warm raw calls use the original symbol table. The two
API factories are timed whole. Callback binding uses the same separately
initialized companion on both paths, outside the cold and batch timers.

The first four rows use the same inputs and output consumption across
all loaders. Direct invokes Bun FFI symbols after the normal handshake,
with checked status and the regular owned buffer reader. Other direct-worker
rows are **independent diagnostics**, not direct FFI equivalents. Rust
times the same 50,000 additions inside the fixture with black_box and a
checksum. The JS argument probe aggregates encoded arguments without an
FFI call. Wire probes exercise the real codec for a Packet containing
an i32 and bytes. Their costs cannot be added or subtracted as a breakdown.
Plain byte echo uses ptr+length and does not use that codec.

Two warmups precede seven measured batches per row. Samples contain
milliseconds, operation counts and, where relevant, bytes of payload
or elements. Async suffixes denote max concurrency, with pump counts
per batch. A stream operation consumes 64 ordered elements. Output
retention and loop work are included. Correctness checks run after the
batch clock, except mandatory status/error handling. The Rust control
reports only the inner duration. Statistics use the profiler's batch
median and nearest ranks. Compare per-process medians across rounds.
Peak RSS covers the entire worker, including diagnostics. Heap and RSS
snapshots include verification and retained outputs. Neither measures
Rust allocation counts. Never compare different row sets by total time.

## Comparison options

Set these variables for individual runs of `bun run profile:compare`.
Use `BFFI_BUFFER_COPY_RELEASE=1` to select copy-release-v1 instead of
pointer-free on a compatible binary. The direct
path shares the buffer reader. `BFFI_COMPARE_JIT_ONLY=1` skips both AOT
compilation and its rows and omits the AOT digest. `BFFI_COMPARE_CALLBACK=1`
adds only the direct worker's `invokeCallback` diagnostic rows. Native
registration and revocation bracket those rows outside the clock.
The default comparison still includes AOT. To collect mechanisms only,
use `BFFI_COMPARE_COUNTERS=1` in a separate process. That output records
generic add slot identities, generic echo transport calls and callback
pool snapshots. The workload records payload bytes separately from any
inference about explicit copies. The copy-and-release source shows one
explicit destination write for a nonempty result. Bun-internal copies
and actual allocator movement are unmeasured.

Compare per-row `durationMs * 1e6 / operations` and throughput across
paired rounds, using the row's batch median and spread. Nearest-rank P90
and P95 are both the maximum of seven batches. The sample unit is a
batch.
