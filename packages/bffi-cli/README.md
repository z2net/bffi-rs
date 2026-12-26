# @z2net/bffi-cli

ABI and schema v1 are the default stability candidate in the 0.x series.
For experimental profiles and their limits, see the [type evidence](https://github.com/z2net/bffi-rs/blob/dev/main/docs/TYPE-SUPPORT.md).

**Experimental 0.x.** Development uses Bun 1.5.0 and Rust 1.98.0. Bun 1.4.2 is the minimum runtime target. Run `bffi init`, `bffi build` and `bffi check` from the project directory. Regenerate bindings with the matching loader after an upgrade. Only build trusted Cargo projects.

Bun-only CLI for [bffi-rs](https://github.com/z2net/bffi-rs):
scaffold, inspect, build, validate, generate, package and fetch native modules
through the [`@z2net/bffi`](https://github.com/z2net/bffi-rs/blob/main/packages/bffi)
pipeline. **The CLI is a thin wrapper** - every command delegates to
the library; this document describes what each command actually does,
the flags, and the exit-code contract.

- **Bun only** (>= 1.4.2, enforced as the FIRST thing the binary does)
- single runtime dependency: `@z2net/bffi`
- License: MIT ([LICENSE](./LICENSE))

## Install

```sh
bun add -d @z2net/bffi-cli      # installs the `bffi` executable
bun bffi --help                 # run the local executable
```

The `bin` entry is `bin/bffi.ts` with a `#!/usr/bin/env bun` shebang -
npm/bun linking executes it with Bun (a runtime that cannot run
TypeScript sources will fail loudly at the shebang; that is the point
of a bun-only tool).

## Exit codes (the whole CLI lives by this contract)

| Code | Meaning | When |
| --- | --- | --- |
| `0` | success | the command completed |
| `1` | usage error | missing required flags, unknown command; also `--help` |
| `2` | input/environment failure | bad config, missing files, unsupported Bun, no cargo, HTTP/digest failures, unknown triples |

The Bun version gate runs before ANY command: an outdated runtime
prints `bffi requires Bun >= 1.4.2; found <version>` and exits `2` -
the same numeric check `@z2net/bffi` enforces at import.

## Command reference

### `bffi init` - scaffold a project

```
bffi init [--root <dir>] [--module <m>] [--crate-dir <d>] [--crate-name <n>] [--binary <b>]
```

Creates `.bffi/bffi.json` (defaults: `module = "native"`,
`crate.dir = <module>`, `crate.name = "bffi-<module>"`, `binary =
bffi-<module>` with dashes replaced by underscores) plus a minimal
Rust crate:

- `Cargo.toml` - `cdylib + rlib`, the `emit-json` binary
  (`<binary>_emit_json`), and a single crates.io dependency on
  `bffi` pinned to the CLI's runtime dependency version (the facade crate
  re-exports the macros and runtime ABI); the library name matches
  `crate.binary`;
- `src/lib.rs` - one sample `#[bffi::bffi]` function and the runtime ABI
  handshake generated from the same descriptor;
- `src/module_def.rs` - the single `ModuleDef` aggregation (THE
  source of the loader JSON);
- `src/bin/emit_json.rs` - writes loader JSON from the aggregation to the
  output path supplied by the pipeline; `crate.emitJsonBin` selects it;
- ignore files for the crate target and generated files under the project
  root's `.bffi/`. Existing ignore files stay unchanged.

Refuses to overwrite an existing config or Rust source (`2`). Run
`bun bffi build` from the project root after scaffolding.

### `bffi build` - compile the crate

```
bffi build [--config <p>] [--skip-build] [--debug]
```

Spawns `cargo build --release --manifest-path <crate.dir>/Cargo.toml
-p <crate.name>` from the project root, even if the root has no Cargo.toml.
Both Cargo and artifact resolution use `crate.targetDir` relative to the
project root, or `<crate.dir>/target` by default. When `crate.emitJsonBin`
is set, runs that binary after compilation, passing the absolute
`.bffi/<files[0]>` output path. Crates without it retain their own
`build.rs` or custom JSON-generation workflow. Generates the typed
module and probes the library via the runtime ABI handshake.
`--skip-build` skips both Cargo subprocesses. Output streams through. `debug: true` in the config forwards
`BFFI_DEBUG=1` to the subprocess (Rust debug shims skip the
`catch_unwind` boundary - panics abort instead of converting).
Non-zero cargo exit => `2`.

### bffi inspect

```sh
bffi inspect .bffi/bffi.api.json
bffi inspect before.json --compare after.json --json
bffi inspect .bffi/bffi.api.json --library ./trusted.so --json
bffi inspect --v2 --typed bounded.json --json
bffi inspect --v2 bounded.json --compare next.json
bffi inspect --v2 bounded.json --compare-v1 legacy.json
bffi inspect --v2 --typed bounded.json --library ./trusted.so --json
```

The experimental `--v2` reader accepts canonical bounded-1 files. Add
`--typed` to require typed entrypoints. Without `--library` runtime support
is unknown. A successful trusted probe verifies versions, capabilities and
the digest. Cross-schema comparisons cover only common function transports
and the module name. See the inspector contract below for details.

The default command reads trusted local schema v1 files to list exports, JS types, ABI slots,
version and optional hash. Native loading is disabled by default. Explicit
`--library` executes trusted code against the first manifest after validating
both files. A library can stay mapped. Never use it to authenticate a file.

JSON version 1 includes `command`, `ok`, `libraryCheck` (unchecked, abi-only
or abi-and-hash), `manifest`, `declarations`, `expected`, `features` and
`comparison`. A comparison keeps `equal` and display strings in `changes`
and adds `structuredChanges` with paths, values and review classifications.
`verification` mirrors `libraryCheck` on success. Failures have `stage`,
`verification` and `error`. Schema v1 has `rustSignatures: null`.
See the [inspector contract](https://github.com/z2net/bffi-rs/blob/dev/main/docs/ABI-INSPECTOR.md).
Classifications cannot establish binary compatibility. Exit 0 means success, 1 means usage and 2 means a
difference or failure. Reports can include user-supplied documentation.

### `bffi check` - validate WITHOUT building

```
bffi check [--config <p>] [--root <d>] [--json] [--diff]
```

Runs up to four checks, one line each (`ok   name - detail` / `FAIL ...`):

1. **config** - `.bffi/bffi.json` loads and passes schema validation;
2. **loader JSON** - `.bffi/<files[0]>` exists and validates
   (schema v1);
3. **api.gen.ts** - the generated module matches the current manifest (skipped with
   `generate.apiGen: false`);
4. **artifact** - the cdylib exists at the resolved path
   (`libraryPath` from the config, else
   `<targetDir>/release/[lib]<binary>.<ext>`).

Every check green => `0`; any failure => `2` with the failing
dimension printed.

### `bffi doctor` - check + environment

```
bffi doctor [--config <p>] [--root <d>] [--json] [--diff]
```

Everything `check` does, plus:

- **bun runtime** - the numeric `>= 1.4.2` comparison;
- **cargo** - `Bun.which` FIRST (a missing binary fails fast with
  "not found in PATH" instead of hanging), then `cargo --version`
  through `Bun.spawnSync` with a 15-second timeout (a hung toolchain
  reports "spawn timed out" instead of blocking CI forever).

### `bffi codegen` - loader JSON to typed TS

```
bffi codegen [--config <p>] [--root <d>] [--json] [--diff]
```

Renders `.bffi/api.gen.ts` from the loader JSON: a deterministic
renderer (fixed header, LF, canonicalized field order, schema
embedded as a `const ... satisfies ModuleJson` literal from which
`ApiOf<>` derives exact types). The write is skipped when
byte-identical. Malformed JSON and schema violations exit `2` with
path-precise diagnostics.

### `bffi pack` - assemble one platform package (napi-rs style)

```
bffi pack --src <binary> --triple <t> [--name <base>] [--binary <b>] [--out <dir>]
```

Turns a built cdylib into an npm platform package:

1. reads the CWD `package.json` for `version`/`license`;
2. derives the package name `<base>-<triple>` and the output
   directory `<out>/<scopeless-base>-<triple>`;
3. **renames the binary to the artifact convention**
   `[lib]<binary>.<ext>` (`--binary bffi_mylib`, default: the
   package base with dashes replaced) - this exact name is what
   `resolvePlatformBinary` looks up in `@z2net/bffi`;
4. writes `package.json` carrying `os` / `cpu` / (`libc`) so npm/Bun
   install it ONLY on matching platforms;
5. writes the CJS entry shim `index.js` exporting
   `{ path: __dirname + "/<file>" }` - plain string concat, no
   `node:` imports (the bun-only contract holds even in generated
   code).

Triples: `win32-x64-msvc`, `linux-x64-gnu`, `linux-arm64-gnu`,
`linux-x64-musl`, `linux-arm64-musl`, `darwin-aarch64`,
`darwin-x64`; anything else exits `2` with the shipped list. Missing
`--src` is a usage error (`1`).

A main package then pins every platform package EXACTLY in
`optionalDependencies` (one shared version; publish platform-first).
See [packages/native](https://github.com/z2net/bffi-rs/blob/main/packages/native)
for a published, installable reference and
[`resolvePlatformBinary`](https://github.com/z2net/bffi-rs/blob/main/packages/bffi/README.md)
for the consumer side.

### `bffi fetch` - download a prebuilt binary

```
bffi fetch --repo <owner/repo> --tag <v> --asset <file> [--out <dir>]
```

Downloads `https://github.com/<repo>/releases/download/<tag>/<asset>`
through the global `fetch`; when a `<asset>.sha256` sidecar exists,
the digest is verified with `Bun.CryptoHasher` (mismatch => `2`,
nothing is written). Default output directory: `target/bffi`.
The handler is named `fetchCmd` so it never shadows the global
`fetch` it uses.

## Standalone executable

`bffi` can be built as a **self-contained executable**: the bundled
CLI plus an embedded Bun runtime and a bytecode cache in one binary -
no installed Bun (or Node) is needed to run it on the target machine.

Build locally from the repo root:

```sh
bun run compile:cli              # current host target only (default)
bun run compile:cli --all # every shipped target
```

Output lands in `target/compiled/bffi-<triple>[.exe]` (gitignored),
one executable per bun compile target: `windows-x64`,
`windows-arm64`, `linux-x64`, `linux-x64-musl`, `linux-arm64`,
`linux-arm64-musl`, `darwin-x64`, `darwin-aarch64`. Building requires
Bun >= 1.4.2; older local runtimes print a SKIP message and build
nothing (bytecode cross-compilation needs 1.4.1+, the repo floor is
1.4.2).

Bytecode note: `--bytecode` requires bun 1.4.1+, and the bytecode
formats are identical across platforms - a cross-compiled executable
carries the same bytecode cache as a native build, so cross
compilation costs nothing at first run.

CI: the `release-compiled` workflow (manual, `workflow_dispatch`)
compiles every target on one ubuntu runner and uploads the
executables as build artifacts. Attaching them to the `v`-tag GitHub
release is a maintainer step (or future automation).

Smoke caveat: only the host-target executable can be executed where
it is built. The CI job compiles all targets but runs none of them;
locally, `bun run compile:cli` (host-only) plus a quick
`target/compiled/bffi-<host-triple> --help` is the smoke test -
cross targets stay unverified until they are run on their platform.

## Architecture notes

- `bin/bffi.ts` only routes: the Bun gate, a command table, try/catch
  -> exit codes. All logic lives in `src/` and `@z2net/bffi`.
- File operations are bun-only end to end: `Bun.file` / `Bun.write`
  (`Bun.write` copies from a `BunFile` and creates parent
  directories itself); path joining goes through the pure-string
  `joinOut` from `@z2net/bffi` - the CLI contains zero `node:` module
  imports.
- Tests: `bun test packages/bffi-cli` (arg parsing, check/doctor
  matrices over a temp project, pack assembly, exit codes).

## License

MIT - see [LICENSE](./LICENSE).

## Diagnostic contract

Run `bffi check --root . --json --diff` for a static check. An explicit
`--config` must point to `<project>/.bffi/bffi.json` for check, doctor and
build. Check reads files, verifies schema, ABI declarations, feature settings
and artifact presence. Actual symbol and hash comparison requires loading
a trusted library during build or import. Doctor executes the configured
Cargo version command. Run it only on trusted projects.

For check and doctor, `--json` writes one object to stdout on completed
diagnostics, including failed checks. Version 1 has this shape.

```ts
type Report = {
  version: 1
  command: "check" | "doctor"
  ok: boolean
  checks: {
    id: "bun" | "cargo" | "config" | "manifest" | "generated" | "artifact" | "project"
    name: string
    ok: boolean
    detail: string
  }[]
}
```

Branch on `version`, `id` and `ok`. Ignore additional keys. Order, labels
and detail text can change. Dependent checks can be absent when inputs
are invalid. Exit codes remain 0 for success, 1 for usage and 2 for
input or environment failure. Startup or usage errors can precede a report.

`--diff` prints the first changed line and up to five hunk coordinates
(current → expected) without source text. With over 4096 combined lines,
missing Bun.diff or a diff failure it prints just the line. Above 64 KiB
per input the comparison still works and the diff summary is omitted.

`bffi build --debug` traces stages and Cargo execution on stderr.
Debug mode forwards `BFFI_DEBUG=1` to build children. Common credentials
are masked in CLI diagnostics. Paths and module names remain visible.
Review logs before sharing, especially arbitrary tool output and native
messages. Never put credentials in project names or paths.
