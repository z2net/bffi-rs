# Experimental 0.x developer preview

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

## Local tooling

The [inspector](packages/bffi-cli/README.md#bffi-inspect), [bounded profiler](scripts/profiling/README.md)
and [build plugin](docs/BUN-PLUGIN.md) have Linux fixture coverage.
Next verify additional hosts, packaged sidecars, concurrent builds and
repeatability before extending these experimental contracts. Single-file
extraction requires explicit lifecycle design. Rust source signatures would
need schema support. Track legacy runtimes under the [BE policy](docs/CI-CD.md#runtime-policy).
