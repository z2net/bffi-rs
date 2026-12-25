# Opt-in runtime v2 · bounded-1

For new projects use `load(source, library)` from `@z2net/bffi`.
Its default is [full-1](adr/ADR-W17-r2.md#contract). One open resolves all
symbols, checks BFF2 versions, required mask and digest, then registers
an owner. A mismatch stops the call. Never retry with reduced diagnostics
or legacy ABI. Use the [full-1 lifecycle](SESSION-LIFECYCLE.md#full-1-owners).

## Bounded-1 compatibility

This page describes the original aggregation. The separate
[typed aggregation](TYPE-SUPPORT.md) uses the same bounded-1 ceilings
and its own source-derived symbol set and digest.

Use this profile for a trusted local Rust cdylib that implements the subset
below. Existing loader JSON, generated v1 modules, runtime symbols, CLI and
[static-only inspection](SCHEMA-V2.md) keep their existing contracts.
There is no implicit upgrade or retry with another ABI.

## Run the dual example

From the workspace root on Linux with Bun 1.5.0 and Rust 1.98.0

```sh
cargo build --locked --release --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/runtime-v2
target/runtime-v2/release/runtime-v2 > target/lookup.v2.json
target/runtime-v2/release/runtime-v2 legacy > target/lookup.v1.json
BFFI_V2_E2E=1 bun test packages/bffi/test/runtime-v2.test.ts
```

The first file must retain its exact bytes. Use an explicit library path
only for code you trust. Loading executes native initialization. A successful
probe cannot authenticate the file, sandbox native code or recover from a
process abort.

```ts
import {
  inspectRuntimeV2, loadRuntimeV2, pumpUntil, renderRuntimeV2, runtimeContract,
} from "@z2net/bffi";

const path = "target/lookup.v2.json";
const source = await Bun.file(path).text();
const library = "target/runtime-v2/release/libruntime_v2.so";

console.log(runtimeContract(source).contractHash);
console.log((await inspectRuntimeV2(path)).libraryCheck); // unchecked
console.log(await inspectRuntimeV2(path, { library })); // probe only
await Bun.write("target/lookup.gen.ts", renderRuntimeV2(source));

using generic = loadRuntimeV2(source, library);
console.log(generic.functions.find?.(0n)); // 42

const { load } = await import("./target/lookup.gen.ts");
using typed = load(library);
console.log(await pumpUntil(typed.functions.later(0n), typed.pump));
```

`inspectRuntimeV2(path, { compare, library })` validates both manifests in
one moduleId family before probing the first. It never calls an application
export. Without library it performs no build or native load. Use the
existing `inspectV2` for experimental-static-1. The two profiles have
different commitments. Comparing their hashes cannot establish equivalence.

## Author contract

See the [fixture](../packages/bffi/test/testdata/runtime-v2/src/lib.rs).
Use the default facade features including async and the ordinary
`bffi_runtime_abi!` for the shared transient-buffer exports. Add
`bffi_runtime_v2!` exactly once. Its lists take Rust identifiers in scope.

```rust
bffi::bffi_runtime_v2!(
    module = "lookup", family = "fixture.lookup", error = Context,
    sha256 = digest, sync = [find], task = [later], stream = [rows]
);
```

`bffi::v2::manifest(&BFFI_RUNTIME_V2)` returns the canonical JSON. The same
aggregation supplies the native probe. The application supplies a standard
SHA-256 function of type `fn(&[u8]) -> [u8; 32]`. The isolated example uses
RustCrypto sha2. No new hashing implementation is built into the facade.

| Binding | Rust shape | Bun result |
| --- | --- | --- |
| sync | fn(u64) -> Result<u32, E> | number or thrown NativeErrorV2 |
| task | fn(u64) -> Send + 'static future of Result<u32, E> | TaskV2, a Promise of number with cancel() |
| stream | fn(u64) -> Send + 'static iterator of Result<Result<u32, E>, E> | AsyncIterableIterator of number or NativeErrorV2 |
| error | E implements Into<BffiError> and supplies a derived BFFI_V2 error declaration | one family per aggregation, unit variants or up to 16 u64 fields per variant |

Each entry binds one public parameter named id. It accepts a bigint from
0 through 2^64−1. Invalid input fails locally with code 8. Bindings use
public names as IDs. Keep them stable across releases. Use an explicit
adapter for renamed inputs or richer context. All functions bind the same
error family. Streams bind it to itemFailures as well. Manual adapters must
preserve the exact code, variant, order and encoded field types. The runtime
checks those facts before emission. Metadata cannot attest custom conversions.
No conversion from v1 strings can supply missing type evidence.

The supported matrix excludes additional arguments, arbitrary payloads,
classes, nullable values, callback parameters, native stacks, arbitrary
domain text, push producers and any other result type. A different Rust
shape fails compilation or emission. A different manifest shape fails before
loading. Expand only with a paired descriptor, shim, bounded codec and
compatibility fixtures. Changes to bounded-1 limits require another profile.

## Negotiation

The bounded-1 profiles are experimental and opt-in. Select ABI 1 explicitly for legacy JSON. For current platform scheduling and
evidence, see [CI and release delivery](CI-CD.md).

The canonical bytes are compact ASCII JSON, sorted object keys, declarations,
variants and capabilities, preserving field order. No docs or alternate
spellings. The contractHash is lowercase SHA-256 hex prefixed with sha256:
over ASCII bffi.contract.v2, one zero byte and the object without contractHash.
Bun recomputes it before opening the library. Errors are CompatibilityError
with stage, path and reason. The loader requests all required symbols together.
The bootstrap bffi_contract_probe_v2 writes exactly 64 bytes on success.

| Offset | Little-endian contents |
| --- | --- |
| 0 | BFF2 |
| 4, 8, 12, 16, 20 | u32 ABI 2, schema 2, wire 2, error 1, profile 1 |
| 24 | u64 bits 0–2 typed-wire, error-frame, bounded. Bit 3 async. Bits 4 and 5 stream and wake-revoke |
| 32 | 32 raw digest bytes |

Any missing required capability, failing probe or mismatch stops the call.
All application symbols have the bffi_v2_ prefix. Ordinary calls return
u32 status and take id, result out, error out. Result out is u32 for sync
and u64 for task and stream handles. A separately owned error slot replaces
legacy last-error lookup. No API unloads the module.

## Delivery and budgets

- E1 uses BFER, little-endian u16 version 1, u16 flags 0 and u32 body length.
  The following ten-field RECORD contains code, category, errorId, name,
  message, positional payload, immediate cause, stage, optional native stack
  and diagnostic. Absent fields are UNIT. A source provides a cause message
  without a Rust name. NUL is preserved. Value fields use U64, including
  small positive numbers. The JS decoder checks lengths, tags, status,
  stage, declaration, variant, field count, UTF-8 and exact consumption.
- Sync throws, async rejects and stream producer errors reject one next
  after prior values. An inner Err yields an Error value and iteration
  continues. Each pull requests one element. Chunk framing is SEQ, count 1,
  kind byte (0 success, 1 E1), u32 length and one complete value. The
  synchronous iterator is always ready. Wake replacement and drop retain
  no trampoline. EOF, terminal failure and early return retire the slot.
  The JS iterator caches completion. There is no producer queue.
- Typed errors expose moduleId, errorId, code, name, message, payload,
  cause when available, stage, category and detailLevel. Lifecycle and
  transport failures remain separate. A timeout mapped by the author to
  ErrorCode::Timeout has status 15. No implicit timer is started. Winning
  cancellation is 17. A late cancel returns false. ResourceLimit is 18
  and TransportError is 19. Missing error storage preserves the status
  with detailUnavailable. No recovery is promised from host OOM or abort.
- The closed grammar is stricter than the profile ceilings. A request
  has one fixed register and no variable bytes. A successful wire u32 is
  exactly nine bytes (F64 tag plus exact widened value). E1 is at most
  1 MiB including its header. One chunk adds ten bytes. Container depth
  is at most three, arity at most 16, total tagged nodes below 40. This
  stays within 64 MiB, depth 64, 262144 children and 1048576 nodes per
  direction. A pull accepts max 1 through 1024. No waiting items consume
  queue credits. A larger error becomes a small emergency frame below
  4 KiB with reason error-bytes. User allocations and the process-wide
  number of active calls are outside the codec budget.
- The runtime reader caps JSON at 8 MiB and 64 levels before parsing,
  with a conservative cap of 262144 structural delimiters. The subset
  allows 1024 calls, one error family and 256 variants. Names are restricted
  to the ASCII identifier subset. The application supplies trusted data.
- JS copies transient buffers and frees them in finally. Task tickets
  use tag 0x0501 and streams use 0x0601. Attach transfers a task once.
  Failed attach leaves discard to the caller. The existing scheduler
  arbitrates completion and cancellation. Delivery runs on the registered
  owner's explicit pump. Keep the event loop and isolate alive until all
  promises settle and allow a subsequent turn to close callbacks. Dispose
  seals new calls, requests cancellation and drops streams. It does not
  unregister the shared owner or acknowledge executor shutdown. Dropped
  native delivery jobs retire their tickets and increment the Rust
  `bffi::v2::undelivered()` counter. A departed owner cannot settle JS
  promises. Stopping the pump early can retain callbacks. For acknowledgement
  opt into the extension below. The [typed stream extension](TYPE-SUPPORT.md#batched-pull-and-bounded-push)
  supports bounded push separately from this fixed aggregation.

## Experimental owner-v1

For a library rebuilt with this version of the aggregation macro, explicitly
request the companion symbols. They are experimental and outside the
bounded-1 metadata digest. A missing symbol fails the load. The default
two-argument loader and generated load without options keep request-only
disposal. The v1 loader retains its JS-only session semantics.

```ts
import { loadRuntimeV2, manageSession, type TaskV2 } from "@z2net/bffi";

const options = { lifecycle: "owner-v1", limit: 32 } as const;
const api = loadRuntimeV2(source, library, options); // or load(library, options)
const session = manageSession(api);
const task = session.run(a => a.functions.later?.(2n) as TaskV2);
const outcome = task.then(value => ({ value }), error => ({ error }));
const result = await session.close({ pump: api.pump, timeoutMs: 500 });
console.log(result, api.ownerStats());
if (result === "closed") console.log(await outcome);
```

Use one context per independently closed workload. Observe rejections before
closing. Close on the creating isolate, before Worker exit. The first request
seals admission, drops pull streams and asks Rust to cancel tasks. An already
queued winner retains its outcome. Missing pump with remaining work, concurrent
drain or aborted wait returns pending. An expired budget with work left returns
timeout. Keep the owner alive and retry close with the same pump. Only closed
confirms both native acknowledgement and deferred JS trampoline release.
A bare dispose or Symbol.dispose never waits. Follow it with managed close
to collect the final acknowledgement. Repeated managed close is idempotent.

Each native RuntimeContext lives in the creating thread's registry under a
never-reissued generation. The executor and thread slot are shared. A sync
call holds one credit through its application body. A pull stream holds one
through iterator destruction. A task shares one between the future and its
slot, transferred to a one-shot delivery ticket. Its last reference returns
the credit. A winning cancellation can reach JS while a poll is still running.
The parked internal future retires on a worker, and Tokio abort remains
cooperative. The per-context registration retires only after closing,
zero outstanding credits and no uncollected losses. Normal thread teardown
requests cancellation, retires stream handles and drops undeliverable tickets.
A destroyed isolate cannot settle JS promises. Forced thread termination can
skip destructors. Shared JS thread registration belongs to the host and lasts
until thread exit or explicit unregister after **all** sessions close.

The caller chooses a positive u32 concurrency limit, independent of codec
budgets. Reserve before application entry. A full context rejects synchronously
with TableFull (5), and a full JS trampoline budget rejects locally with code 5.
Yield to let cleanup run before retrying. Delivered but unretired callbacks count
against the JS limit. Each completion has its own deferred close.
It stays retained and charged until that close returns. No timer
runs while idle. At most one delivery per admitted task can occupy the
thread slot. A dropped ticket records its handle for rejection on an explicit
owner pump with transport status 19 and unavailable detail. An uncollected
loss blocks reuse of that capacity. The pump executes at most 32 jobs on
this thread, with up to 16 local push wakes first, and separately collects
at most 32 local losses. A pump can advance another
context on the same thread. Other Workers have independent queues and targeted
wakeups. Host code still drives the global queue separately. Legacy jobs and
the total number of contexts have no new process-wide limit.

Ready tasks use round-robin service across nonempty owner generations
within the slot. Legacy targeted jobs share one FIFO lane. Each lane
preserves enqueue order. A new lane joins at the tail. The scheduler
rotates before dispatch and holds no queue lock during the callback.
With two continuously ready lanes, both progress in the first two task
pops even if one of them already has 64 results. A queued ticket may
still be in publication or in a callback. This describes service of
published work, without a time guarantee for polling, user code, recursive
pumps or owners whose thread stops pumping.

The companion ABI uses the existing status and error slots. The application
symbols bffi_owner1_call_NAME prepend a u64 generation to the original arguments.
Control functions share the bffi_owner1_ prefix. open(limit:u32) returns u64,
pump(generation) returns a u64 job count and lost(generation) returns a u64
handle or zero. snapshot(generation, close:u32) writes fourteen native u64
words in the following order. A nonzero close requests shutdown. The terminal
snapshot retires the generation and is cached by JS.

| Words | Meaning |
| --- | --- |
| 0–4 | Native phase (0 open, 1 closing, 2 closed), limit, outstanding credits, live delivery tickets including in-flight calls, peak tickets |
| 5–9 | Admitted operations including sync/stream, native refusals, delivered tasks excluding cancellation, delivered cancellations, undelivered tasks |
| 10–13 | Uncollected losses, generation, sum and maximum nanoseconds from ticket creation to delivery entry including enqueue overhead |

JS ownerStats adds pending tasks, retiring trampolines and jsRefused. Native
phase can reach closed before JS cleanup. Use session.close for the combined
result. No idle poller, global stop or dlclose is installed. Synchronous
application code, stream iteration, destructors and JS handlers must return
promptly. Budgets cannot interrupt them. No guarantee covers independently
spawned work, drivers, external registrations or process-wide executor exit.
Release legacy callbacks and class instances separately. Existing owner-thread
and reentrant wait checks still apply. UI objects stay on their UI thread.

### Repeating the mixed Worker measurement

Build the dual example above, then run
`bun packages/bffi/test/testdata/owner-scale.ts after 4 100`. The final two
numbers select Workers and batches. Add `slow` to delay the first measured
drain of worker zero. For the baseline, copy only the two owner test scripts
and the same runtime-v2 fixture source to the unmodified runtime tree, build
the fixture there and pass `before`. Each Worker checks a real legacy callback,
a sync export, a pull stream and sixteen short tasks per batch. Five warm-up
batches precede the start barrier. Native counters include warm-up. JS latency
runs from task submission to Promise reaction in milliseconds. Throughput
counts measured tasks divided by the common elapsed seconds. RSS is measured
for the process, including all isolates. Compare request-only dispose time
and acknowledged close time as different operations.

Run the sequential replacement profiles with the same release fixture.

```sh
cargo build --locked --release \
  --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml \
  --target-dir target/runtime-v2
bun packages/bffi/test/testdata/owner-scale.ts churn acceptance
bun packages/bffi/test/testdata/owner-scale.ts churn soak
```

Acceptance completes eight replacements and measures 20 batches per B.
Soak measures 100 batches per B and stops starting replacements at 500
cycles or 10 minutes, whichever comes first. The acceptance target is
60 seconds. Each profile allows a final 10-second reserve to finish the
in-progress cycle and drain A. Each drain and Worker close has a
five-second deadline. Pass requires a zero-code Worker close event and
a drained owner for each cycle. At most two Workers handle
operations concurrently. The five warm-up batches and sixteen tasks per
batch use the same workload as the scale mode.

Redirect stdout to a file outside the repository to keep the JSON report.
Cycle 0 identifies A. Each B has its own cycle and generation. Each
drained owner reports submitted and completed tasks including warm-up,
the final native and JS counters, and close time in milliseconds. The
latency sample count and maximum gap between Promise reactions
cover measured tasks. The parent aggregates counts and maxima across
owners with confirmed drain and exit.

B and short A runs use exact nearest-rank percentiles. A in soak uses
257 logarithmic buckets with eight steps per doubling, starting at
0.001 ms, and reports the upper bound of the bucket containing the rank.
Acceptance A switches to the same histogram if it exceeds 65,536
samples. Work completion and message send times come from the Worker
clock. Parent receipt timestamps are recorded separately. A's progress
windows report completed batches and time between checkpoint batch
completions across B's opening and warm-up, work, drain and exit.

RSS snapshots are process-wide bytes after warm-up, after each B exits
and after final drain. The process peak from
`process.resourceUsage().maxRSS` is in KiB. RSS includes allocators,
isolates and native code. Latency and RSS are observations without
pass/fail thresholds. A failed run emits the completed rows and the
latest available diagnostics for the active Workers.
