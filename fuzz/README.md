# Fuzzing (cargo-fuzz)

libFuzzer targets for the safety-critical byte-level surfaces of the
`bffi` facade.

This directory is a **self-contained cargo workspace**, deliberately
detached from the repository workspace: cargo-fuzz requires a **nightly**
Rust toolchain, while the repository workspace is pinned to 1.98.0 via
`rust-toolchain.toml` at the repo root (which this directory never
touches). `fuzz/rust-toolchain.toml` pins `channel = "nightly-2026-08-21"`, and
rustup resolves the closest toolchain file - so every command below,
run from inside `fuzz/`, automatically uses nightly and leaves the
repository pin alone.

## Layout

- `Cargo.toml` - workspace root (single `bffi-fuzz` crate, empty
  `[workspace]` table for isolation) + path dependency on
  `../crates/bffi` (default features);
- `rust-toolchain.toml` - nightly for this directory only;
- `fuzz_targets/` - one `[[bin]]` per target.

## Targets

| Target | Public surface exercised | Invariant |
| ------ | ------------------------ | --------- |
| `wire_decode` | `bffi::types::wire` decoders (`decode_i32`, `decode_i64`, `decode_f64`, `decode_bool`, `decode_str`, `decode_bytes`, `decode_u64`, `decode_u64_lenient`, `decode_number`, `decode_error`, `decode_error_rich`, `decode_record_header`, `decode_seq_header`, `decode_variant`) | never panics, never reads out of bounds, every successful decode advances the offset; decode errors on malformed input are expected and fine |
| `utf8_validate` | `bffi::types::bytes_to_string` (the public entry of the SIMD validator) | the verdict must agree with `std::str::from_utf8` on every input |
| `handle_ops` | `bffi::core::{Handle, HandleTable}` and `bffi::ObjectWrap` (fixed tag) | a deterministic op program of insert/get/remove/contains/wrap/get/release never panics; released handles never resolve again, double release is a clean error |
| `callback_args` | `bffi::bffi_callback::abi::decode_args` (the callback argument decoder, incl. the composite `Wire` walker) | malformed argument buffers surface as clean errors - never a panic, never an out-of-bounds read |

## Run locally

From the repository root on a supported host with rustup and Bun 1.5.0,
install [cargo-fuzz](https://rust-fuzz.github.io/book/cargo-fuzz.html) once.
The runner selects the detached nightly and its actual Rust host triple,
including when the cargo-fuzz executable was built for another libc.

```sh
cargo install cargo-fuzz --locked
bun run fuzz:smoke
```

Each of the four targets gets seed 1, a ten-second input timeout and up to
1,000 executions or ten seconds of fuzzing, whichever comes first. Build
time is separate. The runner stops on failure. Sanitizers require a compatible
host. Treat a sanitizer startup failure as a failed run and retry on a host
that supports it. Keep sanitizer checks enabled.

Crashing inputs land in `artifacts/<target>/`, the growing corpus in
`corpus/<target>/` (both gitignored).

## CI

`.github/workflows/fuzz.yml` uses `bun run fuzz:smoke --scheduled` for up to 120 seconds per target on a
weekly schedule (plus manual dispatch) as a smoke/continuity check and
uploads crash artifacts on failure. The workflow is intentionally
separate from `ci.yml` and not wired into it, because it needs nightly
while the main workspace stays on the 1.98.0 pin.
