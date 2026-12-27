/** The top-level usage text (printed for --help and usage errors). */
export const USAGE = `bffi - CLI for bffi-rs native modules (Bun-only)

Usage:
  bffi init     [--root <dir>] [--module <m>] [--crate-dir <d>] [--crate-name <n>] [--binary <b>] [--abi 1|2]
  bffi inspect  <manifest.json> [--compare <other.json>] [--library <trusted-cdylib>] [--json] [--abi 1|2]
  bffi inspect  --v2 [--typed] <bounded-1.json> [--compare <v2.json> | --compare-v1 <v1.json>] [--library <trusted-cdylib>] [--json]
  bffi build    [--config <p>] [--skip-build] [--debug] [--abi 1|2]
  bffi check    [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2]
  bffi codegen  <input.json> -o <out.ts> [--runtime <module>] [--abi 1|2]
  bffi doctor   [--config <p>] [--root <d>] [--json] [--diff] [--abi 1|2]
  bffi pack     --src <binary> --triple <t> [--name <base>] [--out <dir>] [--abi 1|2]
  bffi fetch    --repo <owner/repo> --tag <v> --asset <file> [--out <dir>]

Commands:
  init     scaffold .bffi/bffi.json + a minimal Rust crate
  inspect  inspect trusted local metadata, optionally load a trusted library
  build    full pipeline: cargo build -> loader JSON -> api.gen -> dlopen check
  check    validate the project: config, loader JSON, generated file, artifact
  codegen  render a typed TS module from a loader JSON
  doctor   environment + project diagnostics (bun, cargo, config, artifact)
  pack     assemble a platform npm package from a built binary
  fetch    download a prebuilt binary from a GitHub Release (+ sha256)

Exit codes: 0 = ok, 1 = usage error, 2 = input/environment failure.
`;
