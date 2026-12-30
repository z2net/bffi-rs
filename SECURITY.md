# Security Policy

[English](SECURITY.md) | [Русский](docs/i18n/ru/SECURITY.md) | [简体中文](docs/i18n/zh-CN/SECURITY.md)

## Supported versions

0.2.3 is published. 0.3.0 is an unpublished stable candidate. The previous
policy covered the latest 0.1.x patch. The owner still needs to confirm
the updated security support matrix. Include the exact release or commit
in reports.

## Reporting a Vulnerability

- Preferred: GitHub **private vulnerability reporting**
  (Security tab -> Report a vulnerability).
- Email: **contact@z2net.com**

Please include: description, steps to reproduce, potential impact,
affected version.

We aim to acknowledge within 72 hours (24h for reports rated
Critical). Fixes are released as coordinated disclosures - please do
not disclose publicly until a fix ships. Credit is given on request.

## Scope

- Memory safety bugs in the FFI boundary
- Handle table corruption / type confusion
- Cross-module handle confusion (registry identity)
- Panic propagation issues / the `catch_unwind` boundary policy
- Codegen bugs in the generated shims (`bffi-macros`) that could
  hide `unsafe`
- **Loader manifest integrity**: a tampered `.bffi/bffi.api.json`
  vs a built cdylib (ABI handshake bypass), platform-package
  integrity verification bypass
- **Path traversal** in artifact resolution (`libraryPath`,
  `crate.dir`, platform package resolution)
- Malformed wire payloads: integer overflow, allocation DoS via
  declared lengths, unbounded nesting
- Race conditions, use-after-free, callback deadlocks (including
  re-entrant `invoke_wait`)
- Artifact substitution or provenance gaps in the release pipeline.
  `release.yml` coordinates publication via `release-crates.yml` and
  `release-npm.yml`. `release-native.yml` only builds artifacts.

Out of scope:
- Bugs in Bun itself (report to oven-sh/bun)
- Bugs in the Rust toolchain
- A native module behaving maliciously once loaded: loading a
  cdylib is arbitrary code execution BY DESIGN - the loader
  handshake protects against accidental staleness and tampered
  manifests, not against a hostile binary you chose to load

## Trust model (short version)

- The `.bffi/` config and manifest are TRUSTED INPUT: never commit
  or load a `.bffi/bffi.json` you did not review. `libraryPath`
  bypasses platform resolution and is an explicit trust decision
  (`trust: "explicit"`).
- bffi provides **panic containment** (release shims convert Rust
  panics into JS errors where possible), NOT **process isolation**:
  a native module runs inside the Bun process. Memory corruption,
  `abort`, segfaults or allocator damage in native code can take
  down the host regardless.
- `e.nativeStack` is gated behind `RUST_BACKTRACE` - keep it off in
  production (it leaks paths and code structure).
- The release `panic = "unwind"` profile is REQUIRED: `panic =
  "abort"` in a module's `[profile.release]` breaks the
  containment policy and aborts the host. Verify the effective Cargo profile manually.
  `bffi doctor` does not check panic strategy.

## Runtime hardening

- Hosts that execute untrusted JavaScript can start Bun with
  `--no-ffi-cc` (or `--no-addons`) to forbid runtime C compilation
  and loading via `bun:ffi`'s `cc()` (flag available since Bun
  1.4.1). bffi itself never calls `cc()`.
