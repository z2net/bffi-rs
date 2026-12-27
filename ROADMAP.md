# 0.x stability roadmap

The source candidate is **0.3.0-rc.1**, unpublished. New bindings use
full-1. Existing 0.2.3 consumers can keep ABI 1 explicitly. See the
[migration guide](README.md#migrating-an-existing-binding). Historical
fixture results below do not certify the candidate.
Before choosing a release version, collect candidate-specific CI and
staging receipts, exact package and downstream evidence on supported
hosts, a protected sanitizer run, and interactive Wry evidence where
claimed. Check existing v1 bindings against the candidate. Keep
bounded-1, owner-v1, E1 and embedded AOT experimental.

Scope is Bun only. A successful host build is insufficient for a release.
Stages are ordered by dependency. See the [changelog](CHANGELOG.md) for completed work.

| Priority | Deliverable | Prerequisite | Acceptance test |
|---|---|---|---|
| P0 | Stabilize handle retirement, cancellation and callback ownership | Existing C ABI and explicit pump | Race stale removes with reuse, wake during poll, revoke queued wakes, force GC with pending promises, verify one completion and no foreign-thread JS |
| P0 | Match generated and generic loaders | Stable lifetime rules | Import a real mixed cdylib, reject a stale hash before calls, check signed/unsigned options, classes, streams and tasks, repeat disposal |
| P0 | Make first use repeatable | Working loaders | Run init, build, import and check from a temporary nested crate, preserve existing user code and support custom build scripts |
| P0 before wider preview | Close remaining contract gaps | Mixed fixture | Validate schema/ABI combinations before dlopen, fuzz malformed lengths and nested values with resource limits, exercise producer failure, isolate shutdown and reentrant callbacks under sanitizers |
| P1 | Establish distribution evidence | Above P0 and change-aware CI | Smoke packaged installs on eight targets including both libc families, verify clean-machine CLI, record supported Bun versions from repeatable runs and exercise release recovery in staging |
| P1 | Make supported type matrix discoverable | Validated schema | Generate a table from passing macro and compile-fail cases. Cover nullable vs empty, explicit generic aliases, typed error payloads and rejected nesting in downstream examples |
| P2 | Optimize measured hot paths | Stable ABI and host baselines | Compare cold load, per-call overhead, large copies, callback/stream throughput and peak memory using repeated trials. Require identical results and lifetime tests before optimizing |

Keep schema changes versioned. Do not silently widen the zero-copy surface,
add alternate runtimes or treat experimental FFI as a security boundary.

## Diagnostics milestone

The [CLI](packages/bffi-cli/README.md#diagnostic-contract) covers static reports, generated drift,
native error context and selected macro diagnostics. Remaining P0 work
includes wider malformed-descriptor coverage and lossless asynchronous
errors, which require a versioned transport and compatibility tests.

## Wire and metadata integration

- **BFFI-004/C2, static only.** [Typed metadata](docs/SCHEMA-V2.md) preserves
  source type evidence for offline inspection. This profile cannot load code.
- **BFFI-003/004/005, partial.** [bounded-1](docs/RUNTIME-V2.md) negotiates a
  separate ABI and delivers E1 errors for u64 → u32 sync, task and pull
  stream bindings with one error family.
- **BFFI-003/004/005/006, partial.** [Mixed typed bindings](docs/TYPE-SUPPORT.md)
  combine sync, tasks and ready pull with one family per failure channel.
  Two families can share a numeric code. Expand alias and payload coverage.
- [Owner-local classes](docs/TYPE-SUPPORT.md#owner-local-classes-and-callbacks)
  support explicit release and synchronous scalar methods on shared receivers.
  [Experimental extensions](docs/TYPE-SUPPORT.md#experimental-async-methods-and-native-callables)
  add shared-receiver async tasks and revocable native handlers.
  Mutable methods and arbitrary typed JS callbacks remain open.
  Existing callbacks validate bounded structural Wire data.
- **BFFI-014, partial.** [Runtime snapshots](docs/RUNTIME-DIAGNOSTICS.md)
  expose existing owner statistics and optional process memory on demand.
  Optional `registry-v1` samples live owner class tickets, task and stream
  handles and push wake slots. Experimental `activity-v1` counts tracked
  polls, registered-native handler revokers and selected delivered errors.
  Legacy callback attribution, all-handle totals, aggregate errors across
  transports and native allocated bytes remain open.
- **M3.7, experimental.** [CLI inspection](docs/ABI-INSPECTOR.md#experimental-bounded-1-report)
  accepts bounded-1 under `--v2`. A static report leaves runtime support
  unknown. The trusted probe checks the contract without testing behavior.
- [Typed streams](docs/TYPE-SUPPORT.md#batched-pull-and-bounded-push)
  batch pull and bound a single producer per push stream. External senders,
  multiple producers and user-defined async sinks remain open. Verify
  cancellation during slow cooperative steps on additional hosts.
- **Registered runner reliability.** Global enqueue now synchronizes wakeups
  with the slot mutex. The runner checks stop under that same mutex before
  waiting. The original minute-long stall remains unclassified. The updated
  test bounds registration, each of 1,024 deliveries and exit separately.
- **BFFI-008/009, first step.** Both loaders now write composite arguments
  through the same v1 encoder. Generic v1 now skips argument repacking
  for numeric functions. Local add timings improved in JIT and AOT.
  Recheck 4 KiB echo across hosts before inferring broader gains.

## Session and measurement evidence

- **BFFI-001/002, partial.** The [session controller](docs/SESSION-LIFECYCLE.md)
  tracks JS-facing cleanup. Linux x64 tests exercised two Bun Workers sharing
  a mixed cdylib, cancellation, GC, timeout and retry while the second owner
  continued delivery. Experimental [owner-v1](docs/RUNTIME-V2.md#experimental-owner-v1)
  adds per-context admission limits and native acknowledgement to bounded-1.
  Published owner tasks now rotate by generation in each thread slot.
  Legacy targeted jobs retain FIFO order. Deferred owner callback cleanup
  uses individual timers within the admission budget. Decide how to advertise
  the companion symbols before stabilization.
  Forced isolate loss, sanitizer evidence and sustained backpressure remain open.
- **Owner queue control.** A local Linux x64 run with four Workers found
  87,018 vs 95,659 tasks/s for the rotating queue vs the previous FIFO
  (12 trials per mode, median). In a separate two-owner loop, individual
  timers left 37,296 of 90,000 turns without admission capacity vs 66,793
  for grouped cleanup. Track tail latency and saturation separately.
- **Scaling follow-up.** On one Linux x64 host with eight Workers, the
  mixed workload dropped from 80,311 to 67,668 tasks/s (−15.7% median
  across three runs). A separate 500-batch study measured 54,126 vs
  49,390 tasks/s (−8.7%, ten pairs). Profile submission, attach and pump
  separately. Preserve targeted delivery and cancellation checks.
- **Owner dispatch follow-up.** A separate Linux x64 Bun 1.5.0 comparison
  measured median sync `find(0n)` at 429 → 316 ns per call (8/8 pairs faster).
  With eight Workers, mixed throughput went from 45,683 to 47,765 tasks/s
  (500 batches, 6/10 pairs faster) and async-only from 50,828 to 48,435
  (200 batches, 5/10 faster). The latter p99 rose from 3.886 to 4.336 ms.
  Recheck async tails and submission costs on other hosts. These runs
  establish neither a general async gain nor recovery of the earlier gap.
- **BFFI-007, local baseline.** The [manual matrix](scripts/profiling/baseline/README.md)
  ran on Bun 1.5.0 Linux x64 across four rounds of direct, generated and
  generic JIT/AOT workers. Collect a representative application trace before
  setting thresholds or optimizing the wire path. Other hosts remain unverified.

## Local tooling

The [inspector](packages/bffi-cli/README.md#bffi-inspect), [bounded profiler](scripts/profiling/README.md)
and [build plugin](docs/BUN-PLUGIN.md) have Linux fixture coverage.
BFFI-012 exposes declaration paths for imported aliases, coordinates
writers per target and retains immutable snapshots for readers. Cache
maintenance is explicit and offline. The [Linux standalone lab](docs/BUN-STANDALONE-LAB.md)
exercises relocated sidecars and explicitly installed embedded generations
with a sequential Worker. Operator coordination is required. Automatic
cleanup and general extraction remain out of scope.
Verify additional hosts and recovery from interrupted writers.

The downstream enum fixes passed the 57-file examples check. Linux x64
GNU tests covered installed `createNative()` from another working directory
and diagnostics for a missing optional platform dependency. The
[pinned runner](scripts/distribution/README.md) also checks clean recovery
and eight console suites. Wry still requires Windows and WebView2. Before release,
verify clean installs and execution of this exact candidate on all eight targets. Track legacy runtimes under the [BE policy](docs/CI-CD.md#runtime-policy).
