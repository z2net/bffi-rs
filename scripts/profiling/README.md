# Local bffi profile

Run from the root of a trusted checkout. The profiler executes the local
fixture and worker. Rebuild after changing sources. The ABI handshake detects
drift but cannot authenticate code. Use Rust 1.98.0 and Bun 1.5.0. Regular
Bun 1.4.x runs from 1.4.2 are best effort under the project policy.

For a manual [direct vs generated vs generic comparison](baseline/README.md)
use `bun run profile:compare` from the repository root on Linux. It builds
the opt-in fixture in target/profile and prints comparisonSchema 1 JSON. The comparison supports JIT-only runs, buffer
transport selection and a separately collected mechanism report.
See [the W16 runner procedure](baseline/README.md#w16-review-and-runner-gates).
Keep results outside Git. Restore the normal fixture with `bun run build:profile`
before using the schema 2 profiler. CI smoke runs the regular fixture only.

## Prepare and run on Linux

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build:profile
bun run profile
bun run profile --scenario all --mode jit --iterations 1000 --warmup 3 --repeats 10
bun run profile --scenario buffer --sizes 64,4096,1048576 --mode jit
bun run profile --scenario async --concurrency 8 --timeout-ms 30000
BFFI_PROFILE_E2E=1 bun test scripts/profiling
```

The 1000-iteration example moves about 13 GiB of payload. Start with the
defaults on constrained hosts. Build the optional experimental machine-code
worker using the same Bun 1.5 installation as the supervisor.

```sh
bun build --compile --aot scripts/profiling/worker.ts --outfile target/profile/worker-aot
bun run profile --scenario all --mode aot --json > target/profile/aot.json
bun run profile --aot --json > target/profile/paired.json
BFFI_PROFILE_E2E=1 BFFI_PROFILE_AOT=1 bun test scripts/profiling
```

## Contract

Options accept both `--key value` and `--key=value`. Duplicate flags,
irrelevant sizes or concurrency, invalid integers and excess work fail
before launching any worker.

| Parameter | Default | Accepted values |
|---|---|---|
| --scenario | all | sync, buffer, callback, async, stream, all |
| --mode | jit | jit or aot, one worker |
| --aot | off | legacy paired run, JIT then AOT, excludes --mode |
| --iterations | 16 | 1–1000000 operations per batch per scenario |
| --warmup | 1 | 1–10 discarded batches |
| --repeats | 7 | 1–100 measured batches, alias --repetitions |
| --sizes | 64,4096,1048576 | 1–16 distinct sizes of 1–4194304 bytes, in order |
| --concurrency | 8 | 1–64 async tasks in flight |
| --timeout-ms | 30000 | 1–120000 ms across the whole worker sequence |
| --json | off | emit one JSON document on stdout |

The planner counts iterations × (warmup + repeats) for every selected
case, buffer size and worker. Each stream also consumes 64 element units.
Limits are 5 million work units and 16 GiB of total echo payload. These
are cumulative workload limits. They do not impose a process memory cap.
The supervisor terminates and reaps its worker on timeout, SIGINT or
SIGTERM. Workers do not launch children. Build and emission run separately.

## What a batch includes

The same runner calls the typed API created through bffi declarations,
the standard loader handshake and the shared fixture in both modes.
Resource preparation, registration and disposal stay outside timed batches.

- **sync** checks each Rust addition.
- **buffer** reuses deterministic input per size and compares every returned
  copy with a reference. Bytes count one payload per call. Validation time
  is included, so the rate describes the checked round trip.
- **callback** counts full calls through Rust to a pre-bound JS callback
  and back on the same thread. The binding is revoked after the series.
- **async** submits groups up to concurrency with a possibly smaller last
  group. Each group settles via the explicit pump before the next starts.
  Scheduling and delivery are included.
- **stream** counts complete pull streams. Each must yield 64 ordered
  values and terminate. Both stream and element rates are reported.

## Reading schema 2

This experimental report was exercised on Linux x64. Windows and macOS
have not been verified. Rebuild the fixture, manifest and any AOT worker
together. For v1 readers, switch from `schema` to `schemaVersion` and from
`runs[].rows` to `runs[].scenarios`. Read `options.mode` per run and
`samples[].durationMs` per batch. Check the scenario status before using
statistics. The native ABI and loader schema are unchanged.

Schema 1 used per-case multipliers and counted stream items as operations.
Schema 2 uses the requested operation count directly. Keep these datasets
separate. The root contains `schemaVersion`, planned `budget` and ordered
`runs`. Each run contains effective `options`, `environment`, `scenarios`,
timings and memory when available. The environment identifies the host,
Bun revision, Rust compiler, locked bffi version, ABI, exports hash and
SHA256 of the loaded cdylib. A failed worker can have a null environment.

Each scenario includes its name, operation unit, status and completed
samples with monotonic `durationMs`, `operations` and applicable `bytes`
or `elements`. Statistics use batch times. The median averages the middle
pair for even counts. P90 and P95 select sorted rank ceil(p × count)
starting at 1. Both equal the maximum at seven samples. Min and max are
included. Amortized ns/op, operations/s, bytes/s, elements/s and ns/element
use the median batch. Individual latency percentiles are not measured.

Worker entry is elapsed runtime time at the first worker statement after
imports. Load covers declarations, native open, handshake and wrapper
creation. End-to-end time spans spawn through exit and output collection,
including warmup and teardown. Process RSS and JS heapUsed are byte
snapshots with signed deltas per series after warmup and across the run.
Run memory also includes post-disposal snapshots and subprocess lifetime
peak RSS. Missing readings are `"unavailable"`. RSS includes native memory.
These observations cannot establish Rust allocations or rule out leaks.

Diagnostics go to stderr. Invalid flags exit 1 without a report. Valid
requests retain failed or unavailable rows with stage and reason, exit 1
on failure and 130 on handled interruption. A failed batch contributes no
sample. Earlier complete batches may have statistics on a failed row.
A killed worker loses its in-process samples. AOT never falls back to JIT.

Compare only successful matching workloads. Paired runs check the worker
revision, options, scenario order, counts, library hash and build metadata.
Rebuild the worker after JS changes as the checks cannot identify every
stale executable. For comparisons across versions vary one component at a
time and keep the host and workload fixed. Repeat runs to account for GC,
file caches, fixed ordering and CPU load. Keep raw outputs under target/.
