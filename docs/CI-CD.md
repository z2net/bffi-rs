# CI and release delivery

0.3.0 is an unpublished stable candidate. Rust 1.88.0 is the source minimum.
Stable CI overrides the development pin for Rust and native subprocesses.
Keep diagnostic snapshots and formatting on the pin. The Linux MSRV job
checks both workspace feature slices and a fresh packaged consumer.

## Development

Use Bun 1.5.0 and Rust 1.98.0. Runtime compatibility with Bun 1.4.2
is a test target. Do not silently introduce a 1.5-only runtime API.

```sh
bun install --frozen-lockfile
bun run ci
bun run test:native
python3 .github/scripts/test-ci-plan.py
python3 .github/scripts/check-release.py --candidate-sha "$(git rev-parse HEAD)"
```

See the [root scripts](CONTRIBUTING.md#useful-commands). CI runs
debug tests on each planned OS and adds release, Tokio and feature checks on
Linux. The planner selects v1 and v2 independently.
The v1 step builds the reference cdylib, checks the full-1 outputs and legacy goldens,
builds the async fixture and runs the existing isolated suites. The plugin
suites share one process. The scaffold and plugin tests build temporary
trusted projects.

Locally, `bun run test:native` runs both ABI suites on Linux, Windows and
macOS. Run only v2 with `bun scripts/test-native.ts --v2-only`. It builds the
locked `packages/bffi/test/testdata/runtime-v2` manifest once per configuration.
CI schedules selected v2 profiles on Linux, Windows and macOS and selects v1 independently. The local v1 command is `bun run test:native --v1-only`.
Fixed, typed, mixed, push, classes and extended each have a separate release directory
under `target/`. The CLI comparison needs typed and classes together.
Registry tests use fixed, classes and push, plus a no-companion build.

The compatibility build reconstructs the Wave10 fixed fixture by omitting
the final registry export in a temporary copy. The runner checks the SHA256
of both Rust sources against tree `ff16c3cd757988f1ce149a1382e4464aa76de994`.
It uses current workspace dependencies to test the missing optional symbol.
If the source check fails, review the reference fixture before changing the
pins. Historical binary compatibility needs a separate release check.

All seven emitters and libraries must exist and be nonempty. Linux uses
`runtime-v2` and `libruntime_v2.so`, Windows uses `runtime-v2.exe` and
`runtime_v2.dll`, and macOS uses `runtime-v2` and `libruntime_v2.dylib`.
The runner sets
`BFFI_V2_E2E`, `BFFI_TYPED_E2E`, `BFFI_MIXED_E2E`, `BFFI_PUSH_E2E`,
`BFFI_CLASSES_E2E`, `BFFI_EXTENDED_E2E` and `BFFI_OLD_FIXTURE` for isolated
processes. The classes suite must run both the original Counter and the
[extended Reader and Filter](TYPE-SUPPORT.md#experimental-async-methods-and-native-callables).
Each suite must meet its JUnit test minimum with zero skips and failures.
The runtime-v2 suite requires at least nine tests, including owner rotation,
nested completion and opt-in activity. The previous-companion fixture omits
the registry macro on the same sources. It checks missing symbols only.
`bun scripts/test-native.ts --v2-reuse` runs against those same outputs
without Cargo. Reuse artifacts from the same candidate and native host.
The Linux BE step reuses only the selected artifacts.

The blocking `bun run deny` applies [deny.toml](../deny.toml) to the locked
workspace including optional features such as Tokio. RustSec vulnerabilities
fail the check. Unmaintained and unsound advisories use cargo-deny's direct
workspace dependency scope. Yanked crates and duplicate versions warn.
Unapproved licenses and unknown sources fail. Only the additional
`bun run audit:rust` is advisory. Both commands need their Cargo subcommands
and access to the advisory database. No ignore list is maintained.

[Bounded fuzzing](../fuzz/README.md) runs weekly or on manual dispatch
in its own nightly workspace. It is outside the PR gate.

### Candidate evidence

**0.3.0 at `02f6372b3a0536d661f98ecdef9a6225e6f3298b`**
(tree `c3f5a8827b1ae69da99746acca856343e01b4b5e`) remains unpublished.
Results below apply only to that checkout.

| Check | Result |
| --- | --- |
| Linux x64 GNU downstream | PASS full-1 67/67 and explicit ABI 1 67/67 |
| Linux installed checks and historical 0.2.3 consumer | PASS 6/6 installed and PASS historical |
| Linux Rust 1.88.0 | PASS source and packaged consumer |
| [Stable staging 52537095022](https://github.com/z2net/bffi-rs/actions/runs/52537095022) | FAIL. Nine jobs passed. Both macOS jobs (Rust and native) were cancelled before any steps ran. |
| Staging packaging | SKIPPED common npm, Cargo, standalone CLI and platform jobs |

These Linux results do not establish the local distribution runner or
eight-host acceptance. Track [examples PR #3](https://github.com/z2net/bffi-examples/pull/3)
separately. The [fast-1 reply-address test](../packages/bffi/test/full-sync.test.ts)
skips without a real matching `BFFI_FAST_LIBRARY`. Its execution remains
unverified. GP is inconclusive. G4 and G5 are **NOT RUN** (ASan fuzzing
and interactive WebView2 still lack evidence).

#### Release tooling after 02f6372

The [local runner](../scripts/distribution/README.md) now checks the installed
full-1 contract and both owner closures. It selects ABI 1 explicitly for
the pinned downstream examples. CLI help and scaffold comments changed,
and the standalone compiler now maps Apple silicon to `bun-darwin-arm64`.
The updated installation rehearsal, Bun CLI tests and native Apple silicon
build are **NOT RUN**. Repeat candidate checks and staging on the exact
reviewed revision. The owner still needs to confirm the
[security support matrix](../SECURITY.md#supported-versions).

#### Earlier revisions

[PR CI 52497102260](https://github.com/z2net/bffi-rs/actions/runs/52497102260)
passed all 11 jobs for PR head `fb24bafc9475b8926ce88e3aded562b170b87f0f`, including the Linux MSRV check.
On `adb8ca1b518a148010c19035370e7edf630c753e`, two macOS jobs in ordinary CI were cancelled.
[RC staging 52510857442](https://github.com/z2net/bffi-rs/actions/runs/52510857442)
for 0.3.0-rc.1 on that SHA had a cancelled Rust macOS job and skipped
platform jobs. Packaging was incomplete.

#### Staging requirements

Each SHA needs its own CI and platform receipts. Ordinary PR CI does
not establish ASan fuzz or [interactive WebView2](BINDING-GUI.md) coverage.

RC staging requires separate approval and actual W16 paired evidence.
The [Release staging workflow](../.github/workflows/release-staging.yml)
accepts only a non-deletion push in `z2net/bffi-rs` to one of these branches.
Run the matching preflight on a clean checkout of the exact candidate.

| Branch | Required version | Preflight |
| --- | --- | --- |
| `review/w17-rc1-stable-check` | `0.3.0-rc.1` | `python3 .github/scripts/check-release.py --candidate-sha "$(git rev-parse HEAD)" --rc` |
| `review/w17-stable-0.3.0-check` | `0.3.0` | `python3 .github/scripts/check-release.py --candidate-sha "$(git rev-parse HEAD)"` |

The workflow checks the version against the branch before full CI and
artifact-only packaging.
GP remains a separate review under the [approved protocol](adr/ADR-W17-r2.md#gates).

Require exact normalized facade → macros, fresh packaged consumer, two
.crate files, three common and eight platform tarballs, standalone CLI,
eight native install/load/execute/downstream receipts and two Linux
67-case example suites. Verify the historical 0.2.3 pair independently.
The [full gates](adr/ADR-W17-r2.md#gates) also require stable/MSRV,
sanitizer fuzz and interactive WebView2 evidence. Any missing or failed
row blocks acceptance. Preserve each SHA's evidence separately. No tag,
registry write or release is authorized by these checks.

Both modes target all eight platform packages without publication. Only
`linux-x64-gnu` runs the example matrices and historical 0.2.3 check.
Platform receipts distinguish build, install, load and execute. Staging
builds musl on matching Ubuntu architectures and runs installed checks in
native musl containers. Intel Mac staging uses `macos-15-intel`. See
[local acceptance](../scripts/distribution/README.md) for native v2, pinned
downstream examples, relocation and the interactive Windows WebView2 check.
A missing runner leaves the affected claim unverified.

For W14-V (`aad3e4c58e27fdc87af08428b90cacbcb7814d19`), [CI 51406020099](https://github.com/z2net/bffi-rs/actions/runs/51406020099)
passed Linux, Windows and macOS v1, Linux v2 and the Linux Bun 1.4.2 BE step.
Windows and macOS v2 were skipped by that workflow. The entire 1.4.x
range, Wry and full platform installation were unverified on that SHA.
W14-V also passed the local Linux GNU v2, installation and 500-replacement
Worker soak. W15 requires its own receipts.

### W17 performance

[Run 52108754410](https://github.com/z2net/bffi-rs/actions/runs/52108754410)
recorded 1,739–1,779 ns/op for the C2 getter. Both A/A checks were stable,
but M was invalid because the RSS W/H result was 5.518% against a 5% limit.
There were zero A/B pairs. Paired evidence is incomplete and GP remains open.

Freeze workloads and counts on W16.
On one Linux x64 host pin CPU, toolchains, features, flags, seed and JIT.
Verify checksums and errors before timing. Compare W16, full-1 and W17
legacy on matching functions, bytes, callbacks and 1/2/4/8 Workers.
Within W17 compare direct/frame, batch sizes 1/8/32 versus loops and
pool/fresh. Use two warmups per process and eight independent balanced
AB/BA block pairs of seven timed batches. Archive raw timings, operation
counts, throughput, block medians and fresh-process peak RSS. Only a
separate series of at least 10,000 individual timings supports p95/p99.

Check A/A noise first. For each row take the second and seventh sorted
paired ratios. Require upper bounds ≤1.05 for time and ≤1.10 for peak
RSS, and <1 for direct add, batch 32 and pooled time versus their controls.
A lower bound above budget fails. Overlap or missing observations block
acceptance. Separately check slots, copies, frames, dispatches, credits,
factory/reset/drop and heap counters. Scoped counts cannot measure all
allocations. See [the protocol](adr/ADR-W17-r2.md#gates). No speedup is claimed.

### Change-aware pull requests

The planner (`.github/scripts/ci-plan.py`) compares the PR head with
its merge base; mainline pushes use the before/after commit. It never
runs a path-filtered workflow that would leave a required check absent.

| Changes | Validation |
| --- | --- |
| Documentation only, including root `llm.txt` and `llm.md` | Planner, stable gate |
| JS mock tests, static-only inspector helpers, unrelated CLI commands | Bun lint, format check, typecheck, unit tests |
| Profiler code or fixture | JS with bounded Linux JIT smoke, plus Linux Rust for fixture changes |
| Plugin registry, aliases and plugin fixtures | JS plus single and multi-crate E2E in the native plan |
| Feature check runner | JS and Rust |
| V2 fixture, gated v2 suites, diagnostics and bounded Inspector | JS and Linux, Windows and macOS v2 within native E2E |
| Shared native test runner | JS, v1 native matrix and Linux, Windows and macOS v2 |
| Loader benchmark | JS and v1 native smoke |
| Distribution runner | JS checks only, installation rehearsal stays manual |
| Fuzz runner TypeScript | JS checks only, fuzzing stays scheduled or manual |
| Rust tests only | Rust lint/tests, feature checks and MSRV on Linux |
| Rust core, macros and shared ABI | Rust, JS, v1 native on Linux and Windows, v2 on Linux, Windows and macOS |
| JS loader, runtime, generator or root barrel | JS, v1 native on Linux and Windows, v2 on Linux, Windows and macOS |
| Reference wrapper, v1 fixture or CLI build path | JS and v1 native on Linux and Windows |
| Dependency/config/workflow or unknown paths | Full checks, including dependency policy |
| Code push to main/dev/main; release | Full Linux, Windows, macOS matrix |

The Rust and native matrices cover Linux and Windows. Full plans, including
release calls with `force-full: true`, request one `macos-latest` runner for
**macOS ARM64**. Clippy, debug tests and both native suites share setup.
A Rust check failure still allows native checks to run. Partial plans request
that runner only for v2 and its two-Worker check, even when Linux and Windows
also run v1. The 60-minute full and 30-minute partial budgets cover execution.
GitHub can still cancel a job while it waits for a runner.

Unknown paths or missing git refs fail open to the full plan. The
**CI gate** on PRs, pushes and staging fails if a selected job fails, is cancelled, or skips.
It also rejects missing or inconsistent full/macOS/v2 flags. The macOS job
requires successful outcomes for each selected check, including v1 smoke.
In branch protection for `dev/main` and `main`, require this stable
check and the review policy in AGENTS.md. Do not require dynamic
matrix job names that are deliberately absent on unrelated changes.

## Local package acceptance

Run the [pinned downstream rehearsal](../scripts/distribution/README.md) on
each native host before claiming an installation result. It uses fresh Cargo
output directories, a temporary loopback registry and a copy of the examples.
Its JSON records the candidate tree, native execution through the installed
packages, including a separate ABI v2 consumer, and downstream results.
The manual rehearsal and platform upload are separate from the CI gate.

## Release

This section applies only to a future owner-approved stable release.

1. Land feature PRs in `dev/main`, then the owner's PR into `main`.
2. Before release, update Cargo and npm family versions and locks,
   exact internal dependencies, eight platform pins, changelog and
   registry-rendered README files. Create an annotated tag `vX.Y.Z`
   pointing to `main` and publish a corresponding GitHub Release.
3. `release.yml` gates the exact tagged commit against the version
   checks and full CI plan below, then builds all eight platform npm packages. Only after all downloads
   pass manifest and SHA-256 checks does publication start with Rust crates in dependency
   order, followed by platform packages,
   then the JS loader, native base, and CLI. Standalone CLI artifacts
   are attached only after the registry stages succeed.
4. Check the release workflow and downstream `bffi-examples` CI (if
   configured). A registry publication can partially complete if the
   network fails; rerun the same tagged workflow to fill missing
   versions rather than changing the released tag.

### Release-only macOS capacity policy

The tagged release still requests macOS ARM64 runtime checks. If GitHub
cancels that job before assigning a hosted runner, both the CI gate and
release eligibility job must confirm the same attempt, empty steps, absent
runner assignment and GitHub Actions annotations for failed allocation
and ARM64 capacity. They record **SKIP_INFRA** and preserve the cancelled
job. Only successful execution counts as **PASS**. Missing evidence, a
started job cancellation, workflow cancellation or any other mandatory
failure blocks publication. All ten other gate jobs must succeed, including
the full plan, Linux and Windows matrices and MSRV proof.

The release builds both Darwin packages on one `macos-15-intel` host with
Xcode and Rust targets. It checks Mach-O architecture, macOS load commands,
dependencies, ABI exports and integrity, then runs a loader smoke test on
x64. Execution of the cross-built ARM64 library is **NOT RUN**. Staging
continues to require each native host. An unavailable Intel host or a
missing package blocks publication.

Configure `CRATES_TOKEN` and `NPM_TOKEN` under repository Actions secrets.
Never put these credentials in files. Manual artifact-only native builds
remain available without publication. No workflow should publish from a PR.

## Declaration smoke check

The JS job runs `bun run check:library` on Bun 1.5.0. It checks eight
TypeScript entries (root, runtime, loader, pipeline, codegen, inspect, legacy and plugin), declarations, AOT sources and a shared disposal registry
in a temporary build. Changing `scripts/check-library.ts` alone selects JS.
This step needs no Rust build and has no publication side effects.
`bun run check:aot` is a local CLI compatibility probe.

## Runtime policy

bffi designates Bun 1.5.x as its LTS line for active development.
Bun 1.5.0 is pinned for development, required CI and releases. Bun 1.4.x
from 1.4.2 is best effort (BE). Keep existing fallbacks without a separate
legacy implementation or dependencies. These labels describe bffi policy
and imply no upstream LTS designation or guarantee for untested versions.

| Tested on Linux x64 | Role | Local evidence |
| --- | --- | --- |
| 1.5.0 | LTS, required | Developer checks, fixtures, CLI, plugin, JIT and AOT profiling |
| 1.4.2 | BE | JS tests, mixed native, callbacks, inspector, plugin, JIT profile and scaffold |
| 1.4.3, 1.4.4, 1.4.5 | BE | Mixed native, callbacks, inspector, plugin and JIT profile |

The minimum remains 1.4.2. Native PRs add an advisory Linux x64 smoke
on 1.4.2. Mainline and release checks include all four listed 1.4 builds.
They reuse the selected native outputs and any relocated JS bundle, without an
OS-by-version matrix. The required 1.5.0 build and tests run independently
of legacy results. Legacy failures produce warnings. The trusted v1 inspector
test uses the same mixed fixture. Plugin
E2E runs on selected native hosts. Linux checks standalone sidecars.
Windows and macOS are planned checks, pending actual execution.

Changes to the shared runtime, generator and Rust producers also select
the profile smoke. The planner sets `profile` only with `js`. The existing
CI gate checks the JS job, including the selected profile steps. The short
test checks counters and output integrity with five operations per batch.
There are no performance thresholds. The manual bench workflow runs the
full measurements and paired JIT/AOT test.

Use `bun run fmt` for authored JS/TS and rustfmt, `bun run fmt:check` for
verification, and `bun run test` for Rust plus JS. `test:rust` and `test:js`
keep CI jobs separate. Bun lint reads .oxlintrc.json directly. The pinned
tools use `--no-script` to avoid recursion. Generated types and committed
declaration snapshots are checked through their generators. The optional
`bun lint --no-script --type-aware` rules extend the historical baseline
and are outside the required lint gate.
