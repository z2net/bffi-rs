# Loader schema and wire validation

The default is full-1 (ABI 2). [Fast-1](FAST-1.md) requires an explicit
matching ABI 2 image with schema and wire 4 and error version 3.

## Full-1 validation before native entry

Read the original canonical schema 3 bytes (8 MiB, depth 64, 8192 rows).
Reject unknown fields, duplicate IDs, invalid references and noncanonical
order. Wire 3 uses tagged little-endian values. Bound each direction to
64 MiB, 64 containers deep and 1,048,576 nodes. Validate complete frames
and encoded key order. Preserve empty values separately from null.
See [V11 shapes](TYPE-SUPPORT.md#exact-values).

E2 carries a BFER header and one bounded error record (1 MiB total).
Check status, category, stage, declared family and payload. Converted
errors lack a static family. Preserve status if detail is unavailable.
Transient copy-release consumes a live ticket on entry even on capacity
failure. Free before handoff on allocation failure. Never repeat an
ambiguous copy or free. See the [wire specification](adr/ADR-W17-r2.md#values).

## Legacy ABI 1

`validateModule` in @z2net/bffi checks local JSON as data. Codegen and
Inspector reach it through `canonModule`. The pipeline and CLI project
checks call it directly. The low-level loader's `assertSchema` checks ABI
slots on typed inputs separately. Use `validateModule` for parsed input.

## Evidence and limits

The type names below are the exact spellings emitted by
[TsType](../crates/bffi/src/dts/ir.rs). [loader_json](../crates/bffi/src/build/loader_json.rs)
emits one TS string per value, a transport per parameter and return, and
an out slot for non-unit returns and getters. A named value resolves only
against the record and enum tables. In this table T denotes a scalar,
string, byte array or declared name. S denotes T or one sequence T[].

| Wire value | Manifest TS | ABI or location | Nested rules and evidence |
|---|---|---|---|
| Small integers, floats, boolean | number, boolean | i8/i16/i32/u8/u16/u32/f32/f64, bool | Exact slot at the boundary, no field widths. See support/abi.rs |
| Wide integers | bigint | i64 or u64 | Sign available at boundary only |
| Borrowed text, bytes | string, Uint8Array | cstring, ptr_len | Nullable text retains cstring. Nullable bytes require opt_ptr_len |
| Optional scalar | number, boolean or bigint followed by ` \| null` | opt_number, opt_i64 or opt_u64 | Single presence flag, signedness from ABI |
| Record, enum or flat sequence | name or T[] | ptr_len argument, buffer result | Nullable outer value allowed. Vec of bytes uses Uint8Array, sequence of byte arrays uses Uint8Array[] |
| Text or bytes result | string or Uint8Array, optionally nullable | buffer, out handle | No nullable primitive return |
| Record field, enum payload | S, optionally nullable | TS only, positional | derive.rs FieldKind. Nested declarations resolve recursively |
| Typed error payload | T | TS only | error_derive.rs uses FieldKind plus BffiStreamItem. Built-in encoders in stream/mod.rs exclude Option and general sequences |
| Unit | void | void, no out | No void field or argument |
| Task | Promise of a valid result | task, out handle | One wrapper, including void and nullable buffer forms. See async_fn.rs |
| Stream | AsyncIterableIterator of T or T union Error | stream, out handle | stream_fn.rs StreamItem. No sequence, nullable or void item |
| Class | bigint constructor result, getters carry their TS and out | constructor handle, primitive getters | class/meta.rs and loader/api.ts. A raw handle reads as bigint. Only the constructor context identifies an instance |

A sequence introduces indirection. A tree containing a sequence of trees
has a finite Rust layout. A cycle of inline record or variant fields does
not, even through Option. Derived fields have no Box or reference syntax.
The validator resolves every declaration, including unreachable ones, and
checks the inline graph iteratively. Error fields reference declarations
without declaring a new wire type.

SchemaIssue paths point to the TS string or declaration that failed. A
path stops at the string because its inner type has no separate JSON node.
The validator checks representable contracts. A field marked number does
not reveal its original Rust width, a bigint field does not encode sign,
and a handle does not identify its target, ownership or live state.
Metadata cannot attest custom codec implementations, indicate whether
a parameter was originally borrowed or owned, or prove a binary matches.
The async macro accepts a narrower Rust input syntax than the loader.
Parameter transports are validated independently of macro provenance.
A stronger field-level check would require versioned per-field wire type
descriptors, including scalar tags and explicit reference and handle kinds.

For example, the IR can describe `AsyncIterableIterator<Shape | Error>`.
This establishes the item shape only. A Rust stream of `Result<Shape, E>`
also needs a suitable `BffiStreamItem` implementation for Shape. Deriving
BffiEnum alone does not supply that implementation. The same trait
requirement applies to named error fields. No trait evidence is serialized.

The declaration table rejects duplicate wire type names, duplicate fields
and variants, and enum payloads shadowing the JS `kind` discriminant.
Unit enum variants can omit fields. Error variants carry a fields array,
empty for a unit error, as used by both loader_json and canonErrorVariant.
