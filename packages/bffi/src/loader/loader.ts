/**
 * The loader-schema types (version 1, emitted by
 * `bffi_build::loader_json`) and the dlopen declaration builder that
 * turns the ABI view back into `bun:ffi` shapes.
 *
 * Canonical ABI names vs `bun:ffi` spellings differ in exactly two
 * places: `bool` crosses dlopen as `"u8"` (JS coerces `0`/`1`), and a
 * `ptr_len` parameter expands into the `("ptr", "u64")` pair.
 */
import { validateModule } from "#bffi/codegen/schema.ts";
import type { AbiName, FfiType, ModuleJson, OutName } from "./schema-types.ts";

export * from "./schema-types.ts";

/** Applies the same v1 contract as codegen and inspection. Legacy
 * descriptors may still omit handshake fields and composite tables. */
export function assertSchema(json: ModuleJson): void {
  validateModule(json);
}

/** The `bun:ffi` argument spelling of one ABI parameter. The FFIType
 * enum members carry these literal names, so the literals type-check
 * contextually. */
function ffiArg(abi: AbiName): FfiType[] {
  switch (abi) {
    case "i8":
      return ["i8"];
    case "i16":
      return ["i16"];
    case "i32":
      return ["i32"];
    case "u8":
      return ["u8"];
    case "u16":
      return ["u16"];
    case "u32":
      return ["u32"];
    case "f32":
      return ["f32"];
    case "f64":
      return ["f64"];
    case "i64":
      return ["i64"];
    case "u64":
      return ["u64"];
    case "bool":
      return ["u8"];
    case "cstring":
      return ["cstring"];
    case "ptr_len":
      return ["ptr", "u64"];
    case "opt_number":
      return ["f64", "u8"];
    case "opt_i64":
      return ["i64", "u8"];
    case "opt_u64":
      return ["u64", "u8"];
    case "opt_ptr_len":
      return ["ptr", "u64", "u8"];
  }
}

/** Which built-in export groups to append. A group missing from the
 * actual cdylib (the crate did not expand the matching `*_abi!()`)
 * MUST be disabled: `bun:ffi` throws at `dlopen` on any declared
 * symbol the library does not export. */
export interface BuiltinFeatures {
  /** `bffi_runtime_abi!()` exports (error drain + buffer pair).
   * Default: true. */
  runtime?: boolean;
  /** Versioned transient-buffer copy and release. Requires runtime.
   * Default: false. */
  bufferCopyRelease?: boolean;
  /** `bffi_async_abi!()` exports (attach/cancel). Default: false. */
  async?: boolean;
  /** `bffi_callback_abi!()` exports. Default: false. */
  callbacks?: boolean;
  /** `bffi_stream_abi!()` exports (next/drop). Default: false. */
  stream?: boolean;
}

const RUNTIME_DECLARATIONS: Record<string, { args: FfiType[]; returns: FfiType }> = {
  bffi_error_take_last: { args: [], returns: "u64" },
  bffi_error_name: { args: ["u64"], returns: "u32" },
  bffi_error_message_ptr: { args: ["u64"], returns: "ptr" },
  bffi_error_message_len: { args: ["u64"], returns: "u64" },
  bffi_error_cause_ptr: { args: ["u64"], returns: "ptr" },
  bffi_error_cause_len: { args: ["u64"], returns: "u64" },
  bffi_error_free: { args: ["u64"], returns: "u32" },
  bffi_error_user_code: { args: ["u64"], returns: "u32" },
  bffi_error_variant_ptr: { args: ["u64"], returns: "ptr" },
  bffi_error_variant_len: { args: ["u64"], returns: "u64" },
  bffi_error_payload_ptr: { args: ["u64"], returns: "ptr" },
  bffi_error_payload_len: { args: ["u64"], returns: "u64" },
  bffi_error_stack_ptr: { args: ["u64"], returns: "ptr" },
  bffi_error_stack_len: { args: ["u64"], returns: "u64" },
  bffi_buffer: { args: ["u64"], returns: "ptr" },
  bffi_buffer_length: { args: ["u64"], returns: "u64" },
  bffi_types_free: { args: ["u64"], returns: "u32" },
  // The ABI handshake pair (part of the runtime ABI group): the
  // version constant and the FNV-1a64 exports hash.
  bffi_runtime_abi_version: { args: [], returns: "u32" },
  bffi_module_exports_hash: { args: [], returns: "u64" },
};

const ASYNC_DECLARATIONS: Record<string, { args: FfiType[]; returns: FfiType }> = {
  bffi_async_attach: {
    args: ["u64", "u64", "u64", "pointer"],
    returns: "u32",
  },
  bffi_async_cancel: { args: ["u64"], returns: "u32" },
};

const CALLBACK_DECLARATIONS: Record<string, { args: FfiType[]; returns: FfiType }> = {
  bffi_callback_set_thread: { args: [], returns: "u32" },
  bffi_callback_unset_thread: { args: [], returns: "u32" },
  bffi_callback_bind: {
    args: ["u8", "ptr", "u64", "u64", "pointer"],
    returns: "u32",
  },
  bffi_callback_invoke: {
    args: ["u64", "ptr", "u64", "pointer"],
    returns: "u32",
  },
  bffi_callback_revoke: { args: ["u64"], returns: "u32" },
};

const STREAM_DECLARATIONS: Record<string, { args: FfiType[]; returns: FfiType }> = {
  bffi_stream_next: {
    args: ["u64", "u32", "pointer"],
    returns: "u32",
  },
  bffi_stream_drop: { args: ["u64"], returns: "u32" },
};

/** Built-in declarations selected by [`BuiltinFeatures`]. */
export function builtinDeclarations(
  features: BuiltinFeatures = {},
): Record<string, { args: FfiType[]; returns: FfiType }> {
  const out: Record<string, { args: FfiType[]; returns: FfiType }> = {};
  if (features.runtime ?? true) {
    Object.assign(out, RUNTIME_DECLARATIONS);
  }
  if (features.bufferCopyRelease) {
    if (features.runtime === false) {
      throw new Error("features.bufferCopyRelease requires features.runtime");
    }
    out.bffi_buffer_copy_release_v1 = { args: ["u64", "pointer", "u64"], returns: "u32" };
  }
  if (features.async) {
    Object.assign(out, ASYNC_DECLARATIONS);
  }
  if (features.callbacks) {
    Object.assign(out, CALLBACK_DECLARATIONS);
  }
  if (features.stream) {
    Object.assign(out, STREAM_DECLARATIONS);
  }
  return out;
}

/**
 * Builds the `dlopen` declarations object for a module: every export
 * keyed by symbol name, `args` derived from the ABI parameter view
 * (the receiver handle of class members prepended by the caller) and
 * the trailing out-parameter, `returns` always the `u32` ErrorCode -
 * plus the built-in export groups selected by `features`.
 */
export function buildDeclarations(
  json: ModuleJson,
  features: BuiltinFeatures = {},
): Record<
  string,
  {
    args: FfiType[];
    returns: FfiType;
  }
> {
  assertSchema(json);
  const declarations: Record<string, { args: FfiType[]; returns: FfiType }> = {};
  const add = (exportName: string, abi: { params: { abi: AbiName }[] }, out: OutName | undefined): void => {
    if (exportName in declarations) {
      throw new Error(`duplicate export symbol: ${exportName}`);
    }
    const args = abi.params.flatMap((param) => ffiArg(param.abi));
    if (out !== undefined) {
      args.push("pointer");
    }
    declarations[exportName] = { args, returns: "u32" };
  };
  for (const fn of json.functions) {
    add(fn.export, fn, fn.out);
  }
  for (const cls of json.classes) {
    // Class members receive the instance handle first: one `u64`
    // argument prepended by the caller (CALLING-CONVENTION.md §7).
    if (cls.release in declarations) throw new Error(`duplicate export symbol: ${cls.release}`);
    declarations[cls.release] = { args: ["u64"], returns: "u32" };
    add(cls.constructor.export, cls.constructor, cls.constructor.out);
    for (const field of cls.fields) {
      if (field.export in declarations) {
        throw new Error(`duplicate export symbol: ${field.export}`);
      }
      declarations[field.export] = { args: ["u64", "pointer"], returns: "u32" };
    }
    for (const method of cls.methods) {
      if (method.export in declarations) {
        throw new Error(`duplicate export symbol: ${method.export}`);
      }
      const args = ["u64" as FfiType].concat(method.params.flatMap((param) => ffiArg(param.abi)));
      if (method.out !== undefined) {
        args.push("pointer");
      }
      declarations[method.export] = { args, returns: "u32" };
    }
  }
  for (const [name, declaration] of Object.entries(builtinDeclarations(features))) {
    if (name in declarations) throw new Error(`duplicate export symbol: ${name}`);
    declarations[name] = declaration;
  }
  return declarations;
}
