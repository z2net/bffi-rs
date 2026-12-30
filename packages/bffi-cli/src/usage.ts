/** The top-level usage text (printed for --help and usage errors). */
export const USAGE = `bffi - CLI for bffi-rs native modules (Bun-only)

Usage:
  bffi init     [--root <dir>] [--module <m>] [--crate-dir <d>] [--crate-name <n>] [--binary <b>] [--abi 1|2] [--profile full-1|fast-1]
  bffi inspect  <manifest.json> [--compare <other.json>] [--library <trusted-cdylib>] [--json] [--abi 1|2] [--profile full-1|fast-1]
  bffi inspect  --v2 [--typed] <bounded-1.json> [--compare <v2.json> | --compare-v1 <v1.json>] [--library <trusted-cdylib>] [--json]
  bffi build    [--config <p>] [--skip-build] [--debug] [--abi 1|2] [--profile full-1|fast-1]
  bffi check    [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2] [--profile full-1|fast-1]
  bffi codegen  <input.json> (-o | --out) <out.ts> [--runtime <module>] [--abi 1|2] [--profile full-1|fast-1]
  bffi doctor   [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2] [--profile full-1|fast-1]
  bffi pack     --src <binary> [--triple <t>] [--name <base>] [--binary <b>] [--out <dir>] [--abi 1|2] [--profile full-1|fast-1]
  bffi fetch    --repo <owner/repo> --tag <v> --asset <file> [--sha256 <hex>] [--allow-unsigned] [--out <dir>]

Commands:
  init     scaffold .bffi/bffi.json + a minimal Rust crate
  inspect  inspect trusted local metadata, optionally load a trusted library
  build    full pipeline: cargo build -> loader JSON -> api.gen -> dlopen check
  check    validate the project: config, loader JSON, generated file, artifact
  codegen  render a typed TS module from a loader JSON
  doctor   environment + project diagnostics (bun, cargo, config, artifact)
  pack     assemble a platform npm package from a built binary
  fetch    download a prebuilt binary from a GitHub Release

Options:
  Default: ABI 2 with profile full-1. Select fast-1 with --profile fast-1.
  Use --abi 1 without --profile for legacy bindings. ABI and profile must agree with project config.
  pack --triple defaults to the host platform. Accepted values:
    win32-x64-msvc, win32-arm64-msvc, darwin-x64, darwin-aarch64,
    linux-x64-gnu, linux-arm64-gnu, linux-x64-musl, linux-arm64-musl
  fetch verifies SHA-256 using --sha256 (64 hex digits) or the <asset>.sha256 sidecar.
  --allow-unsigned skips verification only when no explicit digest is supplied.

Exit codes: 0 = ok, 1 = usage error, 2 = input/environment failure.
`;
