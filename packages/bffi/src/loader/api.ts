/**
 * The typed API factory: builds the JS-facing object from the loader
 * schema. The generic `ApiOf` mapping derives the TypeScript types
 * from the JSON literal itself, so the generated module (a `const`
 * object literal) ships exact signatures without hand-written types.
 */
import { dlopen, ptr } from "bun:ffi";
import { ErrorCode, symOptional, type FfiLib, makeTakeError, sym } from "#bffi/runtime/error.ts";
import { makeReadBuffer } from "#bffi/runtime/buffer.ts";
import {
  assertSchema,
  BFFI_ABI_VERSION,
  buildDeclarations,
  type BuiltinFeatures,
  type FieldJson,
  type FunctionJson,
  type ModuleJson,
  type OutName,
  type RetAbiName,
  type TsName,
} from "#bffi/loader/loader.ts";
import { wrapTask } from "#bffi/runtime/async.ts";
import { openStreamLib, streamItemTs, wrapStream } from "#bffi/runtime/stream.ts";
import { isCompositeTs, jsToWire, tablesOf, wireToJs } from "#bffi/loader/composite.ts";
import { decodeAt, encodeArgs } from "#bffi/runtime/wire.ts";
import { makeLibDisposer } from "#bffi/runtime/dispose.ts";
import type { ApiOf } from "#bffi/loader/api-types.ts";

const decoder = new TextDecoder();
const numericArgs: ReadonlySet<string> = new Set([
  "i8",
  "i16",
  "i32",
  "i64",
  "u8",
  "u16",
  "u32",
  "u64",
  "f32",
  "f64",
]);

/**
 * Opens the native library at `libraryPath` with the dlopen
 * declarations derived from the schema, then builds the typed API.
 * Types come from the `const` literal in the generated module - pass
 * the schema through `as const` in codegen.
 *
 * This is the explicit low-level API: dlopen on a raw binary path is
 * a trust decision. The pipeline (`bffi()`) resolves platform
 * packages by default and gates raw paths behind `trust: "explicit"`.
 */
export function createApi<J extends ModuleJson>(
  json: J,
  libraryPath: string,
  features: BuiltinFeatures = {},
): ApiOf<J> {
  return buildApi(json, initializeLib(json, libraryPath, features));
}

/** Resolve ABI groups without loading or executing native code. */
export function resolveFeatures(json: ModuleJson, features: BuiltinFeatures = {}): BuiltinFeatures {
  const functions = [...json.functions, ...json.classes.flatMap((cls) => cls.methods)];
  const tasks = functions.some((fn) => fn.ret.abi === "task");
  const streams = functions.some((fn) => fn.ret.abi === "stream");
  if ((tasks && features.async === false) || (streams && features.stream === false)) {
    const group = tasks && features.async === false ? "async" : "stream";
    throw new Error(
      `disabled ABI group: ${json.module} needs features.${group}. Enable it and expand bffi_${group}_abi!()`,
    );
  }
  return {
    ...features,
    async: features.async ?? tasks,
    stream: features.stream ?? streams,
  };
}

/** Shared initialization for generic and generated wrappers. */
export function initializeLib(json: ModuleJson, libraryPath: string, features: BuiltinFeatures = {}): FfiLib {
  assertSchema(json);
  const selected = resolveFeatures(json, features);
  const declarations = buildDeclarations(json, selected);
  let lib: FfiLib;
  try {
    lib = selected.stream
      ? openStreamLib(libraryPath, declarations)
      : (dlopen(libraryPath, declarations).symbols as unknown as FfiLib);
  } catch (cause) {
    throw new Error(
      `dlopen ${libraryPath} (${process.platform}-${process.arch}): ${String(cause)}. Check target and *_abi!() exports`,
      { cause },
    );
  }
  try {
    return initializeSymbols(json, lib);
  } catch (cause) {
    throw new Error(`ABI handshake ${libraryPath}: ${String(cause)}`, { cause });
  }
}

/**
 * The loader handshake: the manifest's `abiVersion` (absent reads as
 * 1 for legacy manifests) and the binary's `bffi_runtime_abi_version()`
 * must both match [`BFFI_ABI_VERSION`], and a manifest `exportsHash`,
 * when present, must match the binary's `bffi_module_exports_hash()`.
 * Runs BEFORE any user wrapper is built - a stale manifest/binary
 * pair fails loudly instead of silently calling the wrong ABI.
 */
function runHandshake(json: ModuleJson, lib: FfiLib): void {
  const manifestVersion = json.abiVersion ?? 1;
  if (manifestVersion !== BFFI_ABI_VERSION) {
    throw new Error(
      `ABI version mismatch: manifest ${String(manifestVersion)} != runtime ${String(BFFI_ABI_VERSION)} - ` +
        "rebuild the module (bun bffi build) and regenerate api.gen.ts",
    );
  }
  const binaryVersion = lib.bffi_runtime_abi_version;
  if (typeof binaryVersion === "function") {
    const reported = Number(binaryVersion());
    if (reported !== BFFI_ABI_VERSION) {
      throw new Error(
        `ABI version mismatch: binary ${String(reported)} != runtime ${String(BFFI_ABI_VERSION)} - ` +
          "rebuild the module (bun bffi build)",
      );
    }
  }
  const exportsHash = json.exportsHash;
  if (exportsHash === undefined) {
    return; // legacy manifest: no hash check
  }
  const binaryHash = lib.bffi_module_exports_hash;
  if (typeof binaryHash !== "function") {
    throw new Error("binary predates the ABI handshake exports - rebuild with the current bffi version");
  }
  const actual = binaryHash();
  if (BigInt(exportsHash) !== actual) {
    throw new Error(
      `exports hash mismatch: ${json.module} manifest ${exportsHash}, binary ${String(actual)}. Run bffi build ` +
        "(stale .bffi/bffi.api.json vs the built cdylib)",
    );
  }
}

/**
 * Registers the CALLING thread as a JS thread when the module ships
 * the callback surface (multi-isolate: every JS isolate that loads a
 * module binds itself - the manual `setJsThread()` ritual is gone;
 * idempotent, so an explicit later call is still fine). Modules
 * without the callback exports skip silently.
 */
function autoBindJsThread(lib: FfiLib): void {
  const setThread = symOptional(lib, "bffi_callback_set_thread");
  if (setThread === undefined) {
    return;
  }
  const status = Number(setThread());
  if (status !== ErrorCode.Ok) {
    throw new Error(`bffi_callback_set_thread failed: ${String(status)}`);
  }
}

/**
 * The pure factory over an already-loaded symbol table: the
 * testable half of [`createApi`] (mock libraries in unit tests).
 *
 * This is the explicit low-level API (no dlopen, no trust gate); the
 * ABI handshake still runs against the manifest and the symbol table.
 */
export function createApiFromLib<J extends ModuleJson>(json: J, lib: FfiLib): ApiOf<J> {
  assertSchema(json);
  return buildApi(json, initializeSymbols(json, lib));
}

function initializeSymbols(json: ModuleJson, lib: FfiLib): FfiLib {
  runHandshake(json, lib);
  autoBindJsThread(lib);
  return lib;
}

function buildApi<J extends ModuleJson>(json: J, lib: FfiLib): ApiOf<J> {
  const takeError = makeTakeError(lib);
  const readBuffer = makeReadBuffer(lib);

  const makeCall = (exportName: string, outName: OutName | undefined, retAbi?: RetAbiName) => {
    // Task and stream starts keep their per-call slots.
    const primary =
      outName !== undefined && retAbi !== "task" && retAbi !== "stream" ? allocOut(outName) : undefined;
    let busy = false;
    return (args: unknown[] | undefined, getterHandle?: bigint): unknown => {
      const ownsPrimary = primary !== undefined && !busy;
      if (ownsPrimary) busy = true;
      try {
        const symbol = sym(lib, exportName);
        const out = ownsPrimary ? primary : outName === undefined ? undefined : allocOut(outName);
        // Getters pass their handle directly. Longer lists are private to this call.
        let status: number;
        if (args === undefined) status = Number(symbol(getterHandle, out));
        else if (out === undefined) status = Number(symbol(...args));
        else if (args.length === 0) status = Number(symbol(out));
        else if (args.length === 1) status = Number(symbol(args[0], out));
        else if (args.length === 2) status = Number(symbol(args[0], args[1], out));
        else {
          args.push(out);
          status = Number(symbol(...args));
        }
        if (status !== ErrorCode.Ok) {
          throw takeError(status) ?? new Error(`${exportName} failed: ${String(status)}`);
        }
        return readOut(outName, out);
      } finally {
        // A reentrant call's temporary slot never releases the outer slot.
        if (ownsPrimary) busy = false;
      }
    };
  };

  const callFunction = (fn: FunctionJson): ((...args: unknown[]) => unknown) => {
    // Numeric parameters already have the native argument layout. Decide
    // once, after schema validation. Other shapes need the full encoder.
    const { name, export: exportName, out, params } = fn;
    const arity = params.length;
    const passThrough = params.every(({ abi }) => numericArgs.has(abi));
    const call = makeCall(exportName, out, fn.ret.abi);
    return (...jsArgs: unknown[]) => {
      if (passThrough) checkArity(name, arity, jsArgs.length);
      const args = passThrough ? jsArgs : encodeNativeArgs(params, jsArgs, name, json);
      const raw = call(args);
      return decodeReturn(fn, raw, readBuffer, lib, json);
    };
  };

  /** Class methods: the instance handle is prepended by the wrapper,
   * NOT counted in the descriptor's own parameter list. */
  const callMethod = (method: FunctionJson): ((handle: bigint, ...jsArgs: unknown[]) => unknown) => {
    const call = makeCall(method.export, method.out, method.ret.abi);
    return (handle, ...jsArgs) => {
      const args = encodeNativeArgs(method.params, jsArgs, method.name, json);
      const raw = call([handle, ...args]);
      return decodeReturn(method, raw, readBuffer, lib, json);
    };
  };

  const makeGetter = (field: FieldJson): ((this: NativeInstance) => unknown) => {
    const call = makeCall(field.export, field.out);
    return function (this: NativeInstance) {
      return call(undefined, this.handle);
    };
  };

  const api: Record<string, unknown> = {};
  for (const fn of json.functions) {
    api[fn.name] = callFunction(fn);
  }
  for (const cls of json.classes) {
    api[cls.name] = makeClass(cls, callFunction, callMethod, makeGetter, lib, takeError);
  }
  // The Api carries the JS-side dispose surface: `using api = ...`
  // retires every JSCallback trampoline created against this library.
  return Object.assign(api, makeLibDisposer(lib)) as unknown as ApiOf<J>;
}

function checkArity(fnName: string, expected: number, actual: number): void {
  if (actual !== expected) {
    throw new Error(`${fnName}: expected ${String(expected)} argument(s), got ${String(actual)}`);
  }
}

/**
 * Encodes JS arguments onto the ABI: booleans coerce to `0`/`1`
 * (dlopen `"u8"`), an empty `Uint8Array` passes a null data pointer
 * with `len == 0` (bun:ffi rejects empty TypedArrays as pointers),
 * strings travel as cstrings verbatim, composite (record/enum/array)
 * parameters wire-encode into one `Uint8Array` crossing as a
 * borrowed `(ptr, len)` pair, everything else passes through
 * (numbers, bigints).
 */
export function encodeNativeArgs(
  params: readonly { name: string; ts: TsName; abi: string }[],
  jsArgs: readonly unknown[],
  fnName: string,
  json: ModuleJson,
): unknown[] {
  checkArity(fnName, params.length, jsArgs.length);
  const tables = tablesOf(json);
  const args: unknown[] = [];
  for (const [index, param] of params.entries()) {
    const value = jsArgs[index];
    /** Rejects `null` for a parameter whose TS type is not nullable. */
    const rejectNull = (): void => {
      if (!param.ts.endsWith("| null")) {
        throw new TypeError(`${fnName}(${param.name}): expected ${String(param.ts)}`);
      }
    };
    switch (param.abi) {
      case "bool": {
        if (typeof value !== "boolean") {
          throw new TypeError(`${fnName}(${param.name}): expected boolean`);
        }
        args.push(value ? 1 : 0);
        break;
      }
      case "cstring": {
        if (value === null) {
          rejectNull();
          args.push(null);
          break;
        }
        if (typeof value !== "string" || value.includes("\0")) {
          throw new TypeError(`${fnName}(${param.name}): expected a string without NUL`);
        }
        args.push(value);
        break;
      }
      case "ptr_len": {
        if (value === null) {
          rejectNull();
          args.push(null, 0);
          break;
        }
        const bare = param.ts.replace(/ \| null$/, "");
        if (isCompositeTs(bare, tables)) {
          const wire = jsToWire(tables, bare, value, `${fnName}(${param.name})`);
          const bytes = encodeArgs([wire]);
          args.push(bytes.length > 0 ? bytes : null);
          args.push(bytes.length);
          break;
        }
        if (!(value instanceof Uint8Array)) {
          throw new TypeError(`${fnName}(${param.name}): expected ${String(param.ts)}`);
        }
        args.push(value.length > 0 ? ptr(value) : null);
        args.push(value.length);
        break;
      }
      case "opt_number": {
        if (value === null) {
          rejectNull();
          args.push(0, 0);
          break;
        }
        if (typeof value === "boolean") {
          args.push(value ? 1 : 0, 1);
          break;
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new TypeError(`${fnName}(${param.name}): expected ${String(param.ts)}`);
        }
        args.push(value, 1);
        break;
      }
      case "opt_i64":
      case "opt_u64": {
        if (value === null) {
          rejectNull();
          args.push(0n, 0);
          break;
        }
        if (typeof value !== "bigint") {
          throw new TypeError(`${fnName}(${param.name}): expected ${String(param.ts)}`);
        }
        const exact = param.abi === "opt_i64" ? BigInt.asIntN(64, value) : BigInt.asUintN(64, value);
        if (exact !== value) throw new RangeError(`${fnName}(${param.name}): outside ${param.abi} range`);
        args.push(value, 1);
        break;
      }
      case "opt_ptr_len": {
        if (value === null) {
          rejectNull();
          args.push(null, 0, 0);
          break;
        }
        if (!(value instanceof Uint8Array)) {
          throw new TypeError(`${fnName}(${param.name}): expected ${String(param.ts)}`);
        }
        args.push(value.length > 0 ? ptr(value) : null, value.length, 1);
        break;
      }
      default:
        args.push(value);
        break;
    }
  }
  return args;
}

/** The TypedArray union an out slot allocates. */
type OutSlot =
  | Int8Array
  | Int16Array
  | Int32Array
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

/** Allocates the out slot TypedArray for an out name. */
function allocOut(out: string): OutSlot {
  switch (out) {
    case "i8":
      return new Int8Array(1);
    case "i16":
      return new Int16Array(1);
    case "i32":
      return new Int32Array(1);
    case "u8":
    case "bool":
      return new Uint8Array(1);
    case "u16":
      return new Uint16Array(1);
    case "u32":
      return new Uint32Array(1);
    case "f32":
      return new Float32Array(1);
    case "f64":
      return new Float64Array(1);
    case "i64":
      return new BigInt64Array(1);
    case "u64":
    case "handle":
      return new BigUint64Array(1);
    default:
      throw new Error(`unknown out slot: ${out}`);
  }
}

/** Reads the out slot back into the JS value it carries. */
function readOut(outName: string | undefined, out: OutSlot | undefined): unknown {
  if (outName === undefined || out === undefined) {
    return undefined;
  }
  const raw = out[0];
  if (outName === "bool") {
    return (raw ?? 0) !== 0;
  }
  if (outName === "handle" || outName === "u64" || outName === "i64") {
    return raw ?? 0n;
  }
  return raw ?? 0;
}

/**
 * Transports a successful raw return into the JS-visible value:
 * nonzero buffer handles become `Uint8Array`/`string` even if empty.
 * Zero represents None for nullable results. Task handles
 * wrap into promises, primitives pass through.
 */
function decodeReturn(
  fn: { ret: { ts: TsName; abi: string }; name: string },
  raw: unknown,
  readBuffer: (handle: bigint) => Uint8Array,
  lib: FfiLib,
  json: ModuleJson,
): unknown {
  if (fn.ret.abi === "void") {
    return undefined;
  }
  if (fn.ret.abi === "task") {
    if (typeof raw !== "bigint") {
      throw new TypeError(`${fn.name}: expected a task handle, got ${typeof raw}`);
    }
    return wrapTask(lib, raw, fn.ret.ts, json);
  }
  if (fn.ret.abi === "stream") {
    if (typeof raw !== "bigint") {
      throw new TypeError(`${fn.name}: expected a stream handle, got ${typeof raw}`);
    }
    const itemTs = streamItemTs(fn.ret.ts);
    if (itemTs === null) {
      throw new Error(`${fn.name}: stream return type must be AsyncIterableIterator<T>, got ${fn.ret.ts}`);
    }
    return wrapStream(lib, raw, itemTs, json);
  }
  if (fn.ret.abi === "buffer") {
    if (typeof raw !== "bigint") {
      throw new TypeError(`${fn.name}: expected a buffer handle, got ${typeof raw}`);
    }
    // A `0` handle is the documented null marker of the nullable
    // (`| null`) return forms.
    if (raw === 0n && fn.ret.ts.endsWith(" | null")) {
      return null;
    }
    const bytes = readBuffer(raw);
    const tables = tablesOf(json);
    if (isCompositeTs(fn.ret.ts, tables)) {
      const ts = fn.ret.ts.endsWith(" | null") ? fn.ret.ts.slice(0, -" | null".length) : fn.ret.ts;
      return wireToJs(tables, ts, decodeAt(bytes, 0).value, `${fn.name}()`);
    }
    if (fn.ret.ts === "string" || fn.ret.ts === "string | null") {
      return decoder.decode(bytes);
    }
    return bytes;
  }
  // `handle` (the constructor's instance handle) and every primitive
  // width pass through as-is.
  return raw;
}

interface NativeInstance {
  handle: bigint;
}

/**
 * Builds the early-release wrapper of one class: calls the release
 * export and treats a duplicate release (`InvalidHandle`, raced with
 * the GC finalizer) as success - every other non-zero status throws
 * the drained error.
 */
export function makeRelease(
  lib: FfiLib,
  exportName: string,
  takeError: (status?: number) => Error | null,
): (handle: bigint) => void {
  const releaseExport = sym(lib, exportName);
  return (handle: bigint): void => {
    const status = Number(releaseExport(handle));
    if (status === ErrorCode.InvalidHandle) {
      return;
    }
    if (status !== ErrorCode.Ok) {
      throw takeError(status) ?? new Error(`${exportName} failed: ${String(status)}`);
    }
  };
}

/**
 * Builds the class wrapper: the constructor allocates the instance
 * handle, every member prepends it, and a FinalizationRegistry runs
 * the release shim on GC (the documented JS contract); `release()`
 * unregisters and releases early.
 */
function makeClass(
  cls: ModuleJson["classes"][number],
  callFunction: (fn: FunctionJson) => (...args: unknown[]) => unknown,
  callMethod: (method: FunctionJson) => (handle: bigint, ...jsArgs: unknown[]) => unknown,
  makeGetter: (field: FieldJson) => (this: NativeInstance) => unknown,
  lib: FfiLib,
  takeError: (status?: number) => Error | null,
): new (...args: unknown[]) => unknown {
  const ctor = callFunction(cls.constructor);
  const release = makeRelease(lib, cls.release, takeError);
  const finalizers = new FinalizationRegistry((handle: bigint) => {
    release(handle);
  });

  const Wrapper = class {
    handle: bigint;
    constructor(...args: unknown[]) {
      this.handle = (ctor(...args) as bigint) ?? 0n;
      finalizers.register(this, this.handle, this);
    }
    release(): void {
      finalizers.unregister(this);
      release(this.handle);
    }
    [Symbol.dispose](): void {
      this.release();
    }
  };

  for (const field of cls.fields) {
    Object.defineProperty(Wrapper.prototype, field.name, {
      get: makeGetter(field),
    });
  }
  for (const method of cls.methods) {
    const bound = callMethod(method);
    Object.defineProperty(Wrapper.prototype, method.name, {
      value: function (this: NativeInstance, ...args: unknown[]) {
        return bound(this.handle, ...args);
      },
      writable: true,
      configurable: true,
    });
  }
  return Wrapper as new (...args: unknown[]) => unknown;
}
