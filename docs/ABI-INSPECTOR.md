# Inspect a local bffi contract

## Full-1 default

Use `inspectContract(path)` or `bun bffi inspect module.json --json`.
Static verification is unchecked and runs neither Cargo nor native code.
Use `--compare next.json` to review stable IDs, ordered slots, failure,
ownership, route and capabilities. Regenerate even for additive digest
drift. Only add `--library ./trusted.so` after checking origin and integrity.
Native initializers execute during loading. A successful probe reports
`probe-and-contract` without calling application code or opening an owner.
It cannot establish prototype correctness. Use `--abi 1` for legacy files.
Never mix `--abi` with experimental `--v2` flags.

## Legacy ABI 1

Use trusted loader JSON from your build. Static inspection reads the named
files only. It does not run Cargo, the emitter, a consumer module or native code.
The [shared schema validator](WIRE-VALIDATION.md) checks nested declarations
before comparison or native verification. For an invalid field, follow the
reported JSON path to the manifest entry and correct the Rust declaration
or regenerate stale metadata.

```sh
bun bffi inspect --abi 1 .bffi/bffi.api.json
bun bffi inspect --abi 1 old.json --compare next.json --json
bun bffi inspect --abi 1 module.json --library ./trusted.so --json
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

## Experimental bounded-1 report

The default reader expects full-1. Select the negotiated contract
format explicitly. Use the exact canonical file emitted by the Rust module.
Pretty printing or adding a newline changes the input accepted by the reader.

```sh
bffi inspect --v2 module.json --json
bffi inspect --v2 --typed module.json --compare next.json
bffi inspect --v2 module.json --compare-v1 legacy.json --json
bffi inspect --v2 --typed module.json --library ./trusted.so --json
```

The first three commands read local metadata only. The last one loads
trusted local code in this process. No command builds a crate, discovers
a native file or falls back to another reader. The library option checks
the **first** input after all metadata passes validation. A library can
stay mapped. The probe does not call application functions or open an owner
session. Matching the contract digest establishes agreement with the probe,
without authenticating the file or proving behavior.

The API entry is `inspectRuntimeV2(path, { typed: true })`. Omit the
`library` property for static inspection. The runtime reader and CLI
use the same bounded parser, normalization, canonical digest and native
negotiation as the loaders. The independent experimental-static-1 schema
remains available via `inspectV2` and cannot be negotiated. The CLI
rejects that profile on the bounded path.

| Report field | Static | Successful library probe |
| --- | --- | --- |
| metadataEvidence | Validated module, versions, digest, requirements and descriptor summary | Same |
| support / supportedProfile | unknown / null | verified / bounded-1 |
| negotiatedCapabilities | null | Recognized bits returned by this probe |
| verification | unchecked | abi-capabilities-and-hash |
| transportFidelity | unchecked | E1 negotiated |
| rustSignatures | null | null |

The CLI emits a version 2 summary. The in-process API also keeps the
validated manifest, libraryCheck and detailed comparison. Surface
`fixed` covers the original bounded entrypoints. Surface `typed` follows
the shared descriptor predicate. The additional `--typed` flag requires
that surface for the first file. The typed-wire bit alone cannot distinguish
them. Read required capabilities and modes per module. Task, stream, push
and class availability vary. Push and classes require owner-v1 for use.
The [extended fixture](TYPE-SUPPORT.md#experimental-async-methods-and-native-callables)
describes async methods and registered native handlers. A handler's
synchronous JS-to-Rust invocation is distinct from legacy JS callbacks.
E1 negotiation does not observe an actual error delivery. No native stack,
arbitrary callback signature, callback error family or general Rust type
support is inferred.

### Comparing reports

Choose one comparison option. Both run from the first file to the second.
`--compare` validates two bounded-1 contracts of one moduleId family.
Top-level function, class and type additions are labelled added. Name
changes are source-facing. Other changes are conservatively marked
potentially-breaking. Positional fields keep their order. A changed
contract still requires an exactly matching library, even for an addition.

`--compare-v1` uses the existing static v1 reader. Only the module name
and top-level functions by logical name, ordered ABI parameters, return
transport and out slot participate. Ambiguous names fail. The report uses
projectionEqual. Compatibility and v1 error fidelity remain unknown.
This projection omits classes, error bindings, ownership and hidden slots.
A v1 manifest cannot establish whether a delivery was legacy-rich, partial
or text-only. Hashes from the two schemes are never compared.

Exit 0 means success with no reported differences. Exit 1 indicates usage.
Exit 2 means drift or failure. A drift report can have a successful probe.
A failure carries input role, stage, reason and a descriptor path or option.
Stages include shape, semantics, canonical-hash, load, probe and negotiate.
Unsupported profiles or versions are explicit. CLI summaries omit raw
diff values, exception causes, native paths, addresses and stack traces.
Human output is bounded at 65,536 UTF-16 code units.

## Optional fast-1 profile

Select `profile = "fast-1"` in the Rust aggregate and `profile: "fast-1"` in the ABI 2 client or project. The CLI accepts `--profile fast-1`. Keep full-1 as the default. See [binding, shutdown and rollback](FAST-1.md).
