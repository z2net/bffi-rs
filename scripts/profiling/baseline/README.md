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

## W16 review and runner gates

Run these commands only after the owner authorizes prepared GH runner
capacity. Use one Linux x64 host for the paired series, Bun 1.5.0 and
Rust 1.98.0, prepared dependencies and the supplied review bundle. Use
the same release flags throughout. Keep run logs and raw JSON in an
absolute output location outside every checkout. Preserve the result of
each gate, including skipped tests and any unavailable host. Native
cross-platform checks need separate prepared Windows and macOS hosts.

### Set up independent sources and review the manifest

Set `INPUT` to the absolute directory containing the extracted review
bundle. Start in a fresh directory and use Bash. The bundle contains
`inputs/` with the original ADR, sources and reports and `review/` with
the combined, rollback and measurement harness patches. The manifest
records the verified independent and combined source trees.

```bash
set -euo pipefail
: "${INPUT:?Set INPUT to the extracted review bundle}"
export INPUT="$(realpath "$INPUT")"
export W16_ROOT="$PWD/w16-run"
export EVIDENCE="$W16_ROOT/evidence"
mkdir "$W16_ROOT" "$EVIDENCE"
cd "$INPUT"
sha256sum -c SHA256SUMS
cd "$W16_ROOT"
mkdir seed
unzip -q "$INPUT/inputs/base/bffi-W15-G.zip" -d seed
git -C seed init -q
git -C seed add -Af
test "$(git -C seed write-tree)" = 092b68e1b0dce5d53cc21e45708bc86b255a6dd1
git -C seed -c user.name=Reviewer -c user.email=reviewer@localhost commit -qm 'Local W15 source reconstruction'
for lane in W15 W15-repeat W15-probe A B C D BC ABCD ABD; do
  git clone --quiet --no-hardlinks seed "$lane"
done
git -C A apply --index "$INPUT/inputs/a/W16-A.patch"
git -C B apply --index "$INPUT/inputs/b/W16-B.patch"
git -C C apply --index "$INPUT/inputs/c/w16-c.patch"
git -C D apply --index "$INPUT/inputs/d/W16-D.patch"
git -C BC apply --index "$INPUT/inputs/b/W16-B.patch"
git -C BC apply --index "$INPUT/inputs/c/w16-c.patch"
git -C ABCD apply --index "$INPUT/review/W16-review.patch"
git -C ABD apply --index "$INPUT/review/W16-review.patch"
git -C ABD apply --index "$INPUT/review/W16-without-C.patch"
git -C W15-probe apply --index "$INPUT/inputs/probe/w15-c-counter-probe.patch"
for lane in W15 W15-repeat W15-probe A B C D BC ABCD ABD; do
  git -C "$lane" diff --cached --check
  printf '%s %s\n' "$lane" "$(git -C "$lane" write-tree)"
done | tee "$EVIDENCE/source-trees.txt"
{
  uname -a
  lscpu
  bun --version
  bun --revision
  rustc -vV
  cargo -V
  printf 'RUSTFLAGS=%s\nCARGO_ENCODED_RUSTFLAGS=%s\n' "${RUSTFLAGS-}" "${CARGO_ENCODED_RUSTFLAGS-}"
} > "$EVIDENCE/host.txt"
cp "$INPUT/SHA256SUMS" "$INPUT/review/W16-manifest.txt" "$EVIDENCE/"
unset CARGO_TARGET_DIR
```

### Functional and mechanism gates

Run from `$W16_ROOT`. Keep a separate log and exit status for each command.
Inspect Bun's test output for skips, particularly the two env-gated
native compatibility tests.

```bash
(cd A && bun test packages/bffi/test/loader.test.ts)
(cd W15 && cargo build --locked --release -p bffi-native)
for lane in B ABCD ABD; do
  (
    cd "$lane"
    cargo test --locked -p bffi --test build-abi
    cargo test --locked --release -p bffi --test build-abi
    cargo build --locked --release -p bffi-native
    if [[ "$lane" != B ]]; then
      BFFI_CODEGEN_OVERWRITE=1 bun test packages/bffi/test/generate.test.ts -t 'golden matches'
      git diff --exit-code -- packages/bffi/test/testdata/golden.gen.ts
    fi
    bun run build:api
    bun run check:generated
    BFFI_W16_B_OLD_BINARY="$W16_ROOT/W15/target/release/libbffi_native.so" \
      BFFI_W16_B_NEW_BINARY="$PWD/target/release/libbffi_native.so" \
      bun test packages/bffi/test/buffer-copy-release.test.ts packages/bffi/test/generate.test.ts \
        packages/bffi/test/lifetime.test.ts packages/bffi/test/stream-lifecycle.test.ts
  )
done
(cd W15-probe && cargo test --locked -p bffi --lib registry_buffer_lifecycles_count_catalog_reads)
for lane in C BC ABCD; do
  (
    cd "$lane"
    cargo test --locked -p bffi --lib registry_
    cargo test --locked -p bffi --test registry-hot-tables
  )
done
for lane in D ABCD ABD; do
  (
    cd "$lane"
    bun test packages/bffi/test/wire-pool.test.ts packages/bffi/test/callbacks.test.ts \
      packages/bffi/test/wire.test.ts
    cargo test --locked -p bffi --lib wire
  )
done
(cd ABCD && bun test packages/bffi/test/loader.test.ts && bun run typecheck)
(cd ABCD && cargo fmt --all --check && bun run check:profile)
(cd ABCD && BFFI_E2E=1 bun test packages/bffi/test/e2e-string-return.test.ts)
(cd ABCD && BFFI_E2E=1 bun test packages/bffi/test/e2e-workers.test.ts)
```

The W15 and C assertions cover the same lookup lifecycles. Expected
post-declaration catalog reads for pointer transport, copy-release
transport, and erased remove are 4/3/2 on W15 and 0/0/0 on C for tag
`0x0401`. Other tags retain ordinary catalog access. A's tests check slot
identity and reentrancy. B's tests check typed errors, live and empty
payloads, invalid handles, both macro forms and the handshake. D's tests
check the wire bytes and pool retention through errors and disposal.

### Paired performance observations

Use the same measurement overlay on each independent source. The overlay
adds only the existing comparison driver and the fixture registration
required for a real JS-to-Rust callback. It is present in ABCD and ABD.
Run the C counter probe in its independent checkout before timing. The
handles benchmark file supplied by C is also overlaid on W15 and B to
get identical Rust operations without including C's registry change.

```bash
cd "$W16_ROOT"
for lane in W15 W15-repeat A B C D BC; do
  git -C "$lane" apply "$INPUT/review/W16-profile-harness.patch"
done
for lane in W15 W15-repeat B; do
  git -C "$lane" apply --include=crates/bffi/benches/handles_bench.rs "$INPUT/inputs/c/w16-c.patch"
done
for lane in W15 W15-repeat A B C D BC ABCD ABD; do
  (
    cd "$lane"
    cargo build --locked --release --features comparison \
      --manifest-path scripts/profiling/fixture/Cargo.toml --target-dir target/profile
    target/profile/release/profile-fixture > target/profile/module.json
    sha256sum target/profile/release/libprofile_fixture.so target/profile/module.json \
      > "$EVIDENCE/$lane-profile-sha.txt"
  )
done

profile() (
  lane="$1"
  mode="$2"
  cd "$W16_ROOT/$lane"
  BFFI_BUFFER_COPY_RELEASE="$mode" BFFI_COMPARE_COUNTERS=1 \
    bun scripts/profiling/baseline/compare.ts > "$EVIDENCE/$lane-$mode-mechanisms.json"
  BFFI_BUFFER_COPY_RELEASE="$mode" BFFI_COMPARE_JIT_ONLY=1 BFFI_COMPARE_CALLBACK=1 \
    bun scripts/profiling/baseline/compare.ts > "$EVIDENCE/$lane-$mode-timing.json"
)
for lane in W15 A B C D BC ABCD ABD W15-repeat; do
  profile "$lane" 0
  case "$lane" in B|BC|ABCD|ABD) profile "$lane" 1 ;; esac
done

# Interleave the four Rust rounds and reverse the lane order on alternate rounds.
for round in 1 2 3 4; do
  order=(W15 C B BC W15-repeat)
  if (( round % 2 == 0 )); then order=(W15-repeat BC B C W15); fi
  for lane in "${order[@]}"; do
    (
      cd "$lane"
      timeout 25m cargo bench --locked -p bffi --bench handles_bench -- buffers/ --save-baseline "w16-$round" \
        2>&1 | tee "$EVIDENCE/$lane-handles-$round.log"
      cp -a target/criterion "$EVIDENCE/$lane-handles-$round"
    )
  done
done
for lane in D ABCD; do
  (cd "$lane" && cargo bench --locked -p bffi --bench wire_bench -- wire/ 2>&1) \
    | tee "$EVIDENCE/$lane-wire.log"
done
for lane in W15 W15-repeat ABCD ABD; do
  (
    cd "$lane"
    cargo build --locked --release --manifest-path packages/bffi/test/testdata/runtime-v2/Cargo.toml \
      --target-dir target/runtime-v2
    sha256sum target/runtime-v2/release/libruntime_v2.so target/runtime-v2/release/runtime-v2 \
      > "$EVIDENCE/$lane-owner-sha.txt"
    for n in 1 2 4 8; do
      bun packages/bffi/test/testdata/owner-scale.ts owned "$n" 100 > "$EVIDENCE/$lane-owner-$n.json"
    done
  )
done
```

Record execution order and failures. The timing JSON carries through
Bun revision, fixture provenance, ABI, exports hash, manifest and cdylib
digests, four ordered rounds and individual batch observations. On each
B-bearing binary compare pointer-free and copy-release-v1. The direct
path shares the buffer reader. `BFFI_COMPARE_JIT_ONLY=1` skips both AOT
compilation and its rows and omits the AOT digest. `BFFI_COMPARE_CALLBACK=1`
adds only the direct worker's `invokeCallback` diagnostic rows. Native
registration and revocation bracket those rows outside the clock.
The default comparison still includes AOT. To collect mechanisms only,
use `BFFI_COMPARE_COUNTERS=1` in a separate process. That output records
generic add slot identities, generic echo transport calls and callback
pool snapshots. W15 has no scratch pool observer and reports null
snapshots. The workload records payload bytes separately from any
inference about explicit copies. The copy-and-release source shows one
explicit destination write for a nonempty result. Bun-internal copies
and actual allocator movement are unmeasured.

Compare per-row `durationMs * 1e6 / operations` and throughput across
paired rounds, using the row's batch median and spread. Nearest-rank P90
and P95 are both the maximum of seven batches. The sample unit is a
batch. For the Worker run also record close, generation uniqueness, and
`throughput(N) / throughput(1)`. Keep it in `owned` mode. Apply the ADR
criterion to increases and regressions. Require the same direction in
at least three of four pairs and a median change outside the relative
spread of the two W15 runs. Evaluate C on W15 versus C and B versus B+C
under load, with the corresponding direct HandleTable control. Owner
wait times describe ticket delivery. Keep C out of the accepted
combination while the load result remains unconfirmed. Use ABD for the
same candidate with C removed. For a B rollback, disable the option in
all enabled clients before replacing the binary.
