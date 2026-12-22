# Inspect a local bffi contract

Use trusted loader JSON from your build. Static inspection reads the named
files only. It does not run Cargo, the emitter, a consumer module or native code.
The [shared schema validator](WIRE-VALIDATION.md) checks nested declarations
before comparison or native verification. For an invalid field, follow the
reported JSON path to the manifest entry and correct the Rust declaration
or regenerate stale metadata.

```sh
bun bffi inspect .bffi/bffi.api.json
bun bffi inspect old.json --compare next.json --json
bun bffi inspect module.json --library ./trusted.so --json
```

```ts
import { inspect } from "@z2net/bffi";

const report = await inspect("old.json", { compare: "next.json" });
for (const change of report.comparison?.structuredChanges ?? []) {
  console.log(change.path, change.classification, change.before, change.after);
}
```

The first canonical manifest supplies TS names, nullable unions, ordered
parameters, ABI transports, return slots, class members, record and variant
payloads, and typed errors. Legacy ABI defaults to 1. Unknown JSON keys are
discarded. Schema v1 contains no Rust source signatures (`rustSignatures:
null`) or generic instantiation history. A named alias appears as emitted.
The validator cannot prove every semantic type combination or binary layout.

Read `declarations` by C symbol for the actual loader declaration. A method's
first argument is the receiver handle. A trailing pointer carries a non-void
out slot. For example an optional signed 64-bit argument expands to i64 and
a presence byte. A nullable string uses a nullable C string. The return of
a user shim is its status. `features` describes loader selection including
task and stream groups, not every capability a binary may contain. In
particular, disabled callback selection does not establish symbol absence.

## Review a diff

JSON v1 keeps the inspection fields at the top level alongside `command`
and `ok`. Without a second path, `comparison` is null. Otherwise its
`changes` array contains display strings and `structuredChanges` contains
the corresponding objects sorted by path. Each has a kind (added, removed
or modified), a path, before and after values (null for absence) and a
classification. Paths refer to the comparison view, e.g.
`$.exports["bffi_get"].c.args[0]` and `$.records["Item"].fields[0].ts`.
Class names and named types are matched within their categories. Symbols
are matched across owners by C export name. A symbol rename removes one
and adds another. Duplicate identities prevent reliable comparison.

An added C export is marked `added`. A removal or change to a C signature,
transport, receiver or out slot is `potentially-breaking`. Documentation
edits are `metadata-only`. Review `unknown` changes manually, including
TS names, payloads, declared hash and feature selection. Parameter and
record field order matters. JSON object key order is ignored. Relative
declaration order among surviving entries appears under `$.order`.
Hash drift alone says nothing about which signatures changed. Even equal
metadata cannot guarantee binary compatibility.

Human output warns at 65,536 UTF-16 code units. JSON retains all entries
and can include documentation. Exit 0 means success with no differences,
1 means usage, and 2 means differences or failure. A difference returns a
report with `ok: false`. A failure returns `error` and `stage` instead.
Stages include usage, read, parse, schema-version, missing-field, schema,
abi, compare, library and mismatch. The API rejects on failure.

## Explicit native verification

Only use `--library` or the API's `library` option for a trusted local
cdylib. Both manifests are validated before checking the first against the
library. Loading executes code in your process. There is no sandbox.
The runtime can leave the library mapped. The handshake calls runtime
exports, without invoking user functions. It cannot authenticate a binary,
enumerate arbitrary DLL symbols or recover types.

The CLI's `verification` mirrors `libraryCheck` on success. Static means
`unchecked`. A successful `abi-only` confirms ABI version with no manifest
hash. With `abi-and-hash` the reported ABI and exports hash match
`expected`. The inspector never rereads symbols to obtain a second result.
A `mismatch` includes the loader's diagnostic or a manifest/runtime version
conflict detected before loading. A library failure is `error`.
`runtimeAbiVersion` always describes the loader.
