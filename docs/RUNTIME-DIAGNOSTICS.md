# Runtime diagnostics

## Full-1 diagnostics

Call `api.ownerStats()` before retirement for outstanding work, lost
tickets and closing state. Request declared registry/activity capabilities
at load via `required`. Inspect `api.registry()` and `api.activity()` on
the owner. Weak tickets, pending imports/exports, pool leases, idle objects,
loans and active batches explain why cleanup can take time. Leases overlap
instance counts. Pool bytes are reserved capacity, never RSS. Missing
telemetry cannot prove zero. Use [acknowledged close](SESSION-LIFECYCLE.md).
W17 performance evidence remains [pending](CI-CD.md#w17-performance).

## Earlier snapshot helpers

Use a snapshot on the owner thread at explicit checkpoints. Memory
sampling defaults to enabled when you request a snapshot. Pass `memory: false`
to skip it. The helper is exported from the package root.

```ts
import { runtimeSnapshot } from "@z2net/bffi";

// api is the result of loadRuntimeV2, session is manageSession(api).
const before = runtimeSnapshot({ api, session, memory: false });
const result = await session.close({ pump: api.pump, timeoutMs: 2000 });
const after = runtimeSnapshot({ api, session });
const json = JSON.stringify(after);
```

Pass matching, trusted objects. For legacy APIs pass only the session.
The helper reads once, installs no hooks or timers, logs nothing and never
calls pump or close. The ordinary ownerStats read can retire and cache a
terminal native generation. Observations across sources are sequential.
Native closure can precede JS cleanup. Use the close result for confirmation.
A snapshot cannot prove that a mapped library or process executor has exited.

## Version 1

* session is the supplied JS state or null. Unknown states become unknown.
  capabilities lists recognized negotiated v2 flags, or null without an API.
  The classes flag describes negotiated support, not a count of live objects.
  Release [instances](TYPE-SUPPORT.md#owner-local-classes-and-callbacks) explicitly
  even after a closed snapshot. Owner support is determined separately by owner.status.
* owner.status is unavailable without an owner, error on a failed counter
  read, or available with state, native and js. Missing counts must stay
  unknown. All native u64 values are decimal strings, including zero.
* owner.native.limit and outstanding measure capacity and credits in use.
  queued counts live tickets including in-flight delivery, peak is the high
  water mark. admitted includes sync and stream work. refused counts native
  refusals. delivered excludes cancellations. cancelled and undelivered are
  cumulative while lost counts uncollected losses. waitNs and maxWaitNs
  measure total and maximum ticket-to-delivery-entry time including enqueue.
  See [owner semantics](RUNTIME-V2.md).
* owner.js.pending counts tasks tracked in JS, retiring counts trampolines
  awaiting cleanup, jsRefused counts JS refusals. Neither pending nor queued
  measures concurrently running Rust tasks.
* memory.status is disabled with memory set to false, unavailable on a failed
  read, otherwise available with jsHeapUsedBytes and processRssBytes from
  Bun process.memoryUsage(). RSS covers the process including other workers.
  Subtracting JS heap from RSS cannot isolate native allocations.
* error is null unless the caller supplies an error. Only recognized stage
  and category labels survive, with unknown for unrecognized labels.
  The snapshot omits messages, payloads, causes, paths, stacks, pointers,
  owner identifiers and the original objects.

## V1 hot-path observations

The profile harness can collect mechanism counts apart from timing.
Out-slot identity counts distinct arrays passed to the ABI. The buffer
transport probe records explicit length, pointer, release and
copy-and-release calls. The Rust routing probe counts catalog reads after
table declaration. Owner ticket `waitNs` covers delivery scheduling.
Callback scratch counters record cache hits, misses, growth and idle
backing capacities scoped to one FfiLib in one JS runtime. Capacities are
logical bytes and growth records a writer event. RSS and heap describe the
process and cannot attribute allocation or relocation to these mechanisms.

The optional v1 buffer transport is selected at load time. A missing
`bffi_buffer_copy_release_v1` export after an explicit opt-in means the
native library needs rebuilding or the caller needs the default
transport. ABI and exports hash checks continue to diagnose mismatched
libraries. [Profiling and runner instructions](../scripts/profiling/baseline/README.md)

## Experimental registry-v1 companion

A trusted Rust library can invoke `bffi::bffi_registry_v1!();` once alongside
its owner-v1 exports. Enable the companion when loading and request the extra
field only at selected checkpoints.

```ts
import { loadRuntimeV2, runtimeSnapshot } from "@z2net/bffi";

const options = { lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" } as const;
const api = loadRuntimeV2(source, library, options);
const snapshot = runtimeSnapshot({ api, registries: true, memory: false });
```

For typed metadata pass `{ ...options, typed: true }`. Generated loaders can
take the options variable directly. Keep the original capabilities array and
ownerStats function together. Without registries: true the output shape stays
unchanged. This companion adds no metadata bit or profile. The loader tries
the optional symbol in the same symbol set as the owner controls. If binding
fails, it retries the original set and performs the usual mandatory probe.
The lifecycle and the fourteen ownerStats words stay unchanged.

The experimental symbol `bffi_owner1_registry_v1` uses the ordinary status,
out and error convention with a u64 owner input and five u64 output words.
The loader checks the echoed generation internally. The remaining four
words appear as decimal strings in registries when status is available
and scope is owner-v1.

| Field | Observation on the requesting owner thread |
| --- | --- |
| classInstances | Registered instance tickets, including native callable registrations. An admitted async method can retain the Rust object after ticket release. |
| taskHandles | Live v2 task table entries, including tasks awaiting delivery. |
| streamHandles | Live v2 pull and push stream table entries. |
| pushWakeSlots | Installed push wake callbacks, including queued wakes until taken or revoked. |

The instance scan filters the thread-local table by owner. The handle scan
copies this owner's credit keys under the ledger lock, releases it, then
checks live table generations and individual wake slots. A released handle
can leave a credit outstanding. Cost scales with thread-local instance table
capacity and owner handle set capacity. There is no per-call instrumentation.
The observations are sequential. No application callback runs under a lock.

Unavailable reasons include no-owner, not-enabled, missing-companion,
read-failed and retired. After retirement even an unreleased class cannot
be counted via that generation. Release it explicitly. Legacy callbacks
have thread affinity without this owner identity, so callbacks is null
with callbackReason no-owner-registry. There is no total across all native
handles, executing futures, error events or allocated bytes. These counts
cannot measure process memory or executor shutdown.

## Experimental activity-v1

Select activity when opening a trusted owner to observe its work from
the first admission. Request the extra field explicitly at each checkpoint.

```ts
const api = loadRuntimeV2(source, library, {
  lifecycle: "owner-v1", limit: 64, diagnostics: "activity-v1",
});
const { activity } = runtimeSnapshot({ api, memory: false, activity: true });
```

Typed metadata also needs typed set to true. Activity includes support
for registry-v1. Neither the existing 14-word ownerStats nor the five-word
registry result changes. The two snapshot flags are independent. A missing
owner, disabled observation or mismatched API gives unavailable with a
reason. Counter values are decimal strings. The observations are sequential.

| Field | Scope |
| --- | --- |
| pollingFutures | Number of owner-tracked Rust task or push producer poll calls currently on stack, including cooperative cancellation until return or unwind. Parked futures do not count. |
| registeredHandlers | Live JS revokers for this loader's registered-native callback classes, a subset of class registrations. Release or close removes the revoker. |
| taskErrors | Nonzero terminal statuses delivered to this loader, excluding cancellation (17) and reaped losses. Attach errors and local decode failures are excluded. |
| streamItemErrors | Decoded stream.item errors actually returned to readers. Buffered items discarded by return do not count. |
| streamProducerErrors | Decoded stream.producer failures that reject a next request. Local drop, backpressure and unrelated transport failures are excluded. |

The registry macro also exports the optional bffi_owner1_activity_v1 probe.
It takes the owner generation and the standard out/error slots. The two u64
words are the echoed generation and current poll count. The loader checks
the echo internally. First invocation enables counting before any admission.
Later attempts to start counting after work began fail. The poll guard does
no increment for unobserved owners. No thread-wide inference is involved.

The loader retries without the activity symbol if unavailable, then without
the registry symbol if necessary, always using the mandatory metadata probe.
pollingFutures is null with pollingStatus missing-companion, read-failed or
retired when native observation is unavailable. JS counts remain readable
after retirement. General legacy callbacks, all-handle totals, executor
threads, allocation bytes and errors outside these delivery paths remain
unknown. Never sum the class and handler counts.

## Local measurement

From the repository root run

```sh
cargo build --locked --release --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml --target-dir target/runtime-v2
BFFI_V2_E2E=1 bun test packages/bffi/test/diagnostics.test.ts
bun packages/bffi/test/testdata/diagnostics-bench.ts
```

The benchmark deliberately samples every synchronous find call to isolate
cost. Each batch reports mean nanoseconds per call including find, after
one warmup round. Compare baseline, direct stats, memory disabled (lean),
lean with empty owner registries (registry),
full and full with JSON encoding. Use sparse checkpoints in applications.


The registry-v1 test uses BFFI_V2_E2E for the default build. Build the
same manifest with --features classes --target-dir target/classes and
--features push --target-dir target/push for BFFI_CLASSES_E2E and
BFFI_PUSH_E2E respectively. To check a previous release set BFFI_OLD_FIXTURE
to a trusted absolute directory containing its default emitter and library.
Run bun test packages/bffi/test/registry-v1.test.ts with the relevant flags
set to 1.
