# BFFI-004 · experimental static metadata

For the default ABI 2 use [full-1](adr/ADR-W17-r2.md#contract).
Its schema discriminator is `bffi: 3`. Preserve canonical bytes and the
domain-separated SHA-256 over the body without contractHash. Sort tables
by ID but preserve argument, field and tuple order. Changing a capability,
route, receiver or ownership changes the contract. Config version 1 and
experimental metadata version 2 identify different formats.

## Historical static profile

`experimental-static-1` describes existing macro exports at source ABI 1.
It cannot be loaded. No native v2 ABI, capability, wire codec, error delivery
or resource budget is advertised. The JSON v1 emitter, loader, Inspector,
codegen and handshake remain explicit legacy entries. The separate [bounded-1 runtime](RUNTIME-V2.md) requires an explicit author binding and its own digest.

## Opt in

Use the paired descriptors from the same macro expansion as v1. A build
tool can return this string or write it verbatim to a private staging file.

```rust
use bffi::{build::loader_json::v2::contract_body, dts::v2::Contract};

#[derive(bffi::BffiRecord)]
pub struct Entry { pub samples: Vec<i16> }

#[bffi::bffi]
pub fn echo(entry: Entry) -> Entry { entry }

fn emit() -> Result<String, String> {
    contract_body(&Contract {
        module: "example", module_id: "org.example",
        types: &[Entry::BFFI_V2],
        functions: &[bffi_meta_echo::V2],
        classes: &[],
    })
}
```

Use `::BFFI_V2` on records, instantiated aliases, enums and errors.
Async and stream functions provide the same `::V2` as sync functions.
Use `bffi_meta_counter_impl::V2` for a class. The Rust result is the
**unsigned body**. Seal it before distribution. The package root exports the functions
below, `parseContractV2` and `validateContractV2`, and the types `ContractV2`,
`WireV2` and `InspectV2Options`. Use the same version of the facade and macros
when emitting metadata.

```ts
import { sealContractV2, inspectV2 } from "@z2net/bffi";

const body = await Bun.file("contract.body.json").text();
await Bun.write("contract.v2.json", sealContractV2(body));
const report = await inspectV2("contract.v2.json", { compare: "next.v2.json" });
console.log(report.comparison?.changes);
```

The CLI defaults to full-1. Its [`--v2` mode](ABI-INSPECTOR.md#experimental-bounded-1-report)
accepts bounded-1 and rejects experimental-static-1. The static reader
takes explicit regular files up to 16 MiB each. Any library option fails.
It reports unchecked, unknown transport fidelity, null negotiated capabilities
and null Rust signatures. Comparisons require the same moduleId and use
named entries except for positional fields and parameters. Equality only
covers the represented data.

## Format and evidence

See the [Rust fixture](../crates/bffi/tests/build-contract-v2.rs) and its
[exact body](../crates/bffi/tests/loader_json/v2-body.json).
All properties are required for their branch. Additional properties fail.

| Object | Properties and rules |
| --- | --- |
| Root | bffi = 2, sourceAbiVersion = 1, profile = experimental-static-1, module, moduleId, types, functions, classes and contractHash on the sealed form |
| Identity | moduleId is the author-supplied family. Local id is the public name. ASCII letters, digits, dot, dash, underscore, 1 to 128 bytes. No independent rename map. IDs unique within each table, including ordered lists |
| Type | kind = scalar with repr from AbiPrim, utf8, bytes, unit, ref with id, seq or option with item. Width and sign describe the logical type before JS projection and wire widening. Vec of u8 is bytes. Vec of byte arrays is seq of bytes |
| Declaration | id and kind. A record carries ordered fields of id and type. An enum or error carries variants of id and ordered fields. Error variants also carry a unique integer code 4096 through 65535 |
| Function | id, symbol, mode (sync, task, stream), fallible, params and result. Params carry id, type, abi and access. Result carries type, abi, out and resource. Unit out is null. Mode selects the successful task value or one stream item |
| Class | id, constructor, fields, methods and release symbol. Getter id, symbol and exact scalar out. Implicit self belongs to getters and methods. Constructor result is u64 with handle ABI and instance resource carrying classId |
| Resource | null for ordinary values, including numeric u64. Otherwise kind selects the caller obligation. Buffer requires types-free, task attach or discard, stream drop or terminal, instance class release. Obligations do not prove handle provenance or live state |
| Access | value for scalar slots, borrow-call for synchronous pointer inputs including encoded values, copy-before-return for owned async text and bytes. These concern the input memory at the C boundary |

`validateContractV2` validates parsed JSON data and returns a fresh normalized
object. It checks exact scalar and transport relationships and reuses the
existing WireTypes graph and [wire matrix](WIRE-VALIDATION.md) for projected
contexts, named references and inline cycles. No TS strings are parsed to
recover widths. References resolve only against record and enum IDs. Only
sequences interrupt inline layout cycles. Unresolved names, missing evidence,
unsupported wrappers and ambiguous handles block emission or sealing.
Use ordinary public spellings for references. Renamed imports, custom codecs
and arbitrary manual descriptor pairs have no attested Rust type identity.
The macros and facade must be built from matching versions.

`fallible` records a Result wrapper on the return or stream item. It does
not enumerate possible failures. A push producer context exposes its item
only. An error declaration does not prove that an Into conversion preserves
that error. No failures array, payload fidelity or terminal reason is inferred.

## Bytes and fingerprint

The file reader `parseContractV2` requires canonical compact UTF-8 JSON
without a BOM or final newline. This excludes duplicate keys. Parsed object
validation alone cannot detect repeated keys in the original text. Object
keys are ASCII sorted. Sort classes, functions, declarations, variants,
methods and getters by id. Preserve parameter, record and payload order.
There are no docs or arbitrary Unicode values in this profile.
Hash the ASCII domain `bffi.contract.v2`, one zero byte and the canonical
body without contractHash. Prefix lowercase SHA-256 hex with `sha256:`.
Bun performs the digest during sealing and recomputes it during validation.
This fingerprint neither authenticates metadata nor replaces exportsHash.
For the committed body the hex digest is
`a25a99cde40b6f91a1b24bb6fcbb149da83ce084f2ac63befcb525e9bcf2f9f9`.

## Runtime selection

Use [bounded-1](RUNTIME-V2.md) for its supported subset. It uses separate
metadata, error bindings, entry points and a native probe. Never reuse this
static digest for native verification. The separate
[typed aggregation](TYPE-SUPPORT.md) carries function and declaration
IDs. It supports sync-only or mixed sync, task and ready pull calls.
[Typed push](TYPE-SUPPORT.md#batched-pull-and-bounded-push) requires
owner-v1. Acknowledgement covers tracked context work. The shared
executor continues running.
