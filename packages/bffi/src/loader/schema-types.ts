// SPDX-License-Identifier: MIT

/** Schema version this loader accepts. */
export const SCHEMA_VERSION = 1;

/**
 * The runtime ABI version every current module binary reports through
 * `bffi_runtime_abi_version()`. The loader handshake compares it
 * (and the manifest's `abiVersion`) against this constant before any
 * user wrapper is built.
 */
export const BFFI_ABI_VERSION = 1;

/** The bun:ffi declaration spelling: the FFIType enum or one of its
 * runtime string names (`"u32"`, `"cstring"`, ...). */
export type FfiType = import("bun:ffi").FFITypeOrString;

/** The canonical ABI name of one parameter entry. */
export type AbiName =
  | "i8"
  | "i16"
  | "i32"
  | "u8"
  | "u16"
  | "u32"
  | "f32"
  | "f64"
  | "i64"
  | "u64"
  | "bool"
  | "cstring"
  | "ptr_len"
  | "opt_number"
  | "opt_i64"
  | "opt_u64"
  | "opt_ptr_len";

/** The out-slot name: a primitive width or the shared handle slot. */
export type OutName = Exclude<AbiName, "cstring" | "ptr_len" | `opt_${string}`> | "handle";

/** The return transport: a primitive width, a transient-buffer
 * handle, an async task handle, a stream handle, or the unit
 * return. */
export type RetAbiName = OutName | "buffer" | "stream" | "task" | "void";

/** The TypeScript type name as written by `bffi-dts`. Named record/
 * enum references (`Sample`) and their arrays (`Sample[]`) resolve
 * against the module's `records`/`enums` tables; the flat array
 * forms (`number[]`, ...) are part of the B1 matrix. */
export type TsName =
  | "number"
  | "bigint"
  | "boolean"
  | "string"
  | "Uint8Array"
  | "string | null"
  | "Uint8Array | null"
  | "number | null"
  | "bigint | null"
  | "boolean | null"
  | "void"
  | "number[]"
  | "bigint[]"
  | "boolean[]"
  | "string[]"
  | `Promise<${string}>`
  | (string & {});

/** Every valid `abi` parameter name (the codegen/CLI validator
 * consumes this set). */
export const ABI_NAMES: ReadonlySet<string> = new Set([
  "i8",
  "i16",
  "i32",
  "u8",
  "u16",
  "u32",
  "f32",
  "f64",
  "i64",
  "u64",
  "bool",
  "cstring",
  "ptr_len",
  "opt_number",
  "opt_i64",
  "opt_u64",
  "opt_ptr_len",
]);

const OUT_NAMES_MUTABLE = new Set<string>([
  "i8",
  "i16",
  "i32",
  "u8",
  "u16",
  "u32",
  "i64",
  "u64",
  "f32",
  "f64",
  "bool",
  "handle",
]);

/** The slot must have exactly the width the Rust shim writes. */
export function expectedOut(abi: RetAbiName): OutName | undefined {
  switch (abi) {
    case "void":
      return undefined;
    case "buffer":
    case "stream":
    case "task":
      return "handle";
    default:
      return abi;
  }
}

/** Every valid out-slot name (primitive widths + the handle slot). */
export const OUT_NAMES: ReadonlySet<string> = OUT_NAMES_MUTABLE;

const RET_ABI_NAMES_MUTABLE = new Set(OUT_NAMES_MUTABLE);
RET_ABI_NAMES_MUTABLE.add("buffer");
RET_ABI_NAMES_MUTABLE.add("stream");
RET_ABI_NAMES_MUTABLE.add("task");
RET_ABI_NAMES_MUTABLE.add("void");

/** Every valid return-transport name. */
export const RET_ABI_NAMES: ReadonlySet<string> = RET_ABI_NAMES_MUTABLE;

/** The TypeScript type names the `bffi-dts` renderer emits. Named
 * record/enum references (and their `[]` forms) validate as TS
 * identifiers against the module tables instead of this closed set. */
export const TS_NAMES: ReadonlySet<string> = new Set([
  "number",
  "bigint",
  "boolean",
  "string",
  "Uint8Array",
  "string | null",
  "Uint8Array | null",
  "void",
  "number[]",
  "bigint[]",
  "boolean[]",
  "string[]",
  "Uint8Array[]",
  "Promise<void>",
  "Promise<number>",
  "Promise<bigint>",
  "Promise<boolean>",
  "Promise<string>",
  "Promise<Uint8Array>",
]);

export interface ParamJson {
  name: string;
  ts: TsName;
  abi: AbiName;
}

export interface RetJson {
  ts: TsName;
  abi: RetAbiName;
}

export interface FunctionJson {
  name: string;
  export: string;
  docs: string[];
  params: ParamJson[];
  ret: RetJson;
  /** The out slot; absent for the unit return. */
  out?: OutName;
}

export interface FieldJson {
  name: string;
  export: string;
  docs: string[];
  ts: TsName;
  out: OutName;
}

export interface ClassJson {
  name: string;
  /** The generated release shim: `bffi_<name>_release`. */
  release: string;
  docs: string[];
  constructor: FunctionJson;
  fields: FieldJson[];
  methods: FunctionJson[];
}

/** One record field: its JS name, docs and TypeScript type (the
 * whole value crosses as one wire payload - fields carry no ABI of
 * their own). */
export interface RecordFieldJson {
  name: string;
  docs: string[];
  ts: TsName;
}

/** A `#[derive(BffiRecord)]` type of the module. */
export interface RecordJson {
  name: string;
  docs: string[];
  fields: RecordFieldJson[];
}

/** One unit-enum variant (wire-encoded as its name). */
/** One payload field of an enum variant (absent for unit variants:
 * the v1 schema carried unit enums only, and the emitter writes the
 * key only when the variant carries a payload). */
export interface EnumFieldJson {
  name: string;
  docs: string[];
  ts: string;
}

/** One variant of a `#[derive(BffiEnum)]` type. */
export interface EnumVariantJson {
  name: string;
  docs: string[];
  /** The payload fields (positionally after the variant name in the
   * kind envelope). Absent for unit variants. */
  fields?: EnumFieldJson[];
}

/** A `#[derive(BffiEnum)]` type of the module. Unit-only enums ride
 * the variant-name string; enums with payload variants use the
 * `{ kind, ... }` object form. */
export interface EnumJson {
  name: string;
  docs: string[];
  variants: EnumVariantJson[];
}

export interface ModuleJson {
  bffi: number;
  module: string;
  /** The ABI version the manifest was emitted for. Optional for the
   * handshake: absent (legacy manifests) reads as 1. */
  abiVersion?: number;
  /** FNV-1a64 over the module's exports, as a decimal `u64` string
   * (written by current emitters; absent in legacy manifests). When
   * present the handshake compares it against the binary's
   * `bffi_module_exports_hash()`. */
  exportsHash?: string;
  functions: FunctionJson[];
  classes: ClassJson[];
  /** The B1 record types (always present in freshly emitted JSON;
   * older JSON without the key reads as empty). */
  records?: RecordJson[];
  /** The B1 enum types. */
  enums?: EnumJson[];
  /** The B3 derived error enums (always present in freshly emitted
   * JSON; older JSON without the key reads as empty). */
  errors?: ErrorJson[];
}

/** One payload field of an error variant. */
export interface ErrorFieldJson {
  name: string;
  docs: string[];
  ts: string;
}

/** One variant of a derived error enum: its name, docs, the hex user
 * code and the payload fields. */
export interface ErrorVariantJson {
  name: string;
  docs: string[];
  code: string;
  fields: ErrorFieldJson[];
}

/** A derived error enum as carried by the loader JSON. */
export interface ErrorJson {
  name: string;
  docs: string[];
  variants: ErrorVariantJson[];
}
