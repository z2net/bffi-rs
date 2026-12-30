import { ptr, toArrayBuffer } from "bun:ffi";
import { expect, test } from "bun:test";
import { createApiFromJson, moduleJson } from "../../../crates/bffi-native/.bffi/api.gen.ts";
import { createApi, createApiFromLib } from "#bffi/loader/api.ts";
import { builtinDeclarations, type ModuleJson } from "#bffi/loader/loader.ts";
import { makeReadBuffer } from "#bffi/runtime/buffer.ts";
import { ErrorCode, type FfiLib } from "#bffi/runtime/error.ts";

const copySymbol = "bffi_buffer_copy_release_v1";
const noError = {
  bffi_error_take_last: () => 0n,
  bffi_error_name: () => 0,
  bffi_error_message_len: () => 0n,
  bffi_error_message_ptr: () => null,
  bffi_error_cause_len: () => 0n,
  bffi_error_cause_ptr: () => null,
  bffi_error_free: () => ErrorCode.Ok,
};

test("copy-release is declared only by explicit opt-in with the runtime", () => {
  expect(builtinDeclarations()[copySymbol]).toBeUndefined();
  expect(builtinDeclarations({ bufferCopyRelease: false })[copySymbol]).toBeUndefined();
  expect(builtinDeclarations({ bufferCopyRelease: true })[copySymbol]).toEqual({
    args: ["u64", "pointer", "u64"],
    returns: "u32",
  });
  expect(() => builtinDeclarations({ bufferCopyRelease: true, runtime: false })).toThrow(
    "features.bufferCopyRelease requires features.runtime",
  );
});

test("the shared reader selects once and transfers each live handle in two calls", () => {
  const bytes = new Uint8Array([0xc3, 0xa9, 0, 255]);
  const buffers = new Map([
    [1n, bytes],
    [2n, new Uint8Array()],
  ]);
  const calls: string[] = [];
  let probes = 0;
  const lib: FfiLib = {
    get bffi_buffer_copy_release_v1() {
      probes++;
      return (handle: unknown, destination: unknown, capacity: unknown) => {
        calls.push(`copy ${String(handle)}`);
        const payload = buffers.get(handle as bigint);
        if (!payload) throw new Error("missing live test buffer");
        expect(capacity).toBe(BigInt(payload.length));
        buffers.delete(handle as bigint);
        if (payload.length === 0) {
          expect(destination).toBeNull();
        } else {
          expect(typeof destination).toBe("number");
          new Uint8Array(toArrayBuffer(destination as number, 0, payload.length)).set(payload);
        }
        return ErrorCode.Ok;
      };
    },
    bffi_buffer_length: (handle) => {
      calls.push(`length ${String(handle)}`);
      return BigInt(buffers.get(handle as bigint)?.length ?? 0);
    },
    bffi_buffer: () => {
      throw new Error("unexpected native buffer pointer request");
    },
    bffi_types_free: () => {
      throw new Error("unexpected JS release");
    },
  };

  const read = makeReadBuffer(lib);
  expect(read(0n)).toEqual(new Uint8Array());
  expect(calls).toEqual([]);
  const result = read(1n);
  expect(result).toEqual(new Uint8Array([0xc3, 0xa9, 0, 255]));
  bytes.fill(42);
  expect(result).toEqual(new Uint8Array([0xc3, 0xa9, 0, 255]));
  expect(read(2n)).toEqual(new Uint8Array());
  expect(calls).toEqual(["length 1", "copy 1", "length 2", "copy 2"]);
  expect(buffers.size).toBe(0);
  expect(probes).toBe(1);
});

test("the legacy reader copies before its single release", () => {
  const payload = new Uint8Array([1, 2]);
  const calls: string[] = [];
  const lib: FfiLib = {
    bffi_buffer_length: () => {
      calls.push("length");
      return 2n;
    },
    bffi_buffer: () => {
      calls.push("pointer");
      return ptr(payload);
    },
    bffi_types_free: () => {
      calls.push("free");
      payload.fill(0);
      return ErrorCode.Ok;
    },
  };
  expect(makeReadBuffer(lib)(1n)).toEqual(new Uint8Array([1, 2]));
  expect(calls).toEqual(["length", "pointer", "free"]);
});

test("the JS owner releases when length validation fails before transfer", () => {
  const calls: string[] = [];
  for (const length of [3n, -1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n]) {
    const lib: FfiLib = {
      bffi_buffer_length: () => length,
      bffi_buffer_copy_release_v1: () => {
        throw new Error("unexpected transfer");
      },
      bffi_types_free: (handle) => {
        calls.push(`free ${String(handle)}`);
        return ErrorCode.Ok;
      },
    };
    expect(() => makeReadBuffer(lib, 2)(7n)).toThrow(RangeError);
  }
  expect(calls).toEqual(["free 7", "free 7", "free 7"]);
});

test("transferred handles are never freed by JS or retried after a native error or a thrown call", () => {
  const message = new TextEncoder().encode("output buffer is too small");
  const calls: string[] = [];
  const lib: FfiLib = {
    ...noError,
    bffi_error_take_last: () => 42n,
    bffi_error_name: () => 3,
    bffi_error_message_len: () => BigInt(message.length),
    bffi_error_message_ptr: () => ptr(message),
    bffi_error_free: (handle) => {
      calls.push(`error free ${String(handle)}`);
      return ErrorCode.Ok;
    },
    bffi_buffer_length: () => 1n,
    bffi_buffer_copy_release_v1: (handle) => {
      calls.push(`copy ${String(handle)}`);
      if (handle === 2n) throw new Error("FFI call interrupted");
      return ErrorCode.BufferTooSmall;
    },
    bffi_buffer: () => {
      throw new Error("unexpected fallback");
    },
    bffi_types_free: () => {
      throw new Error("unexpected JS release");
    },
  };
  const read = makeReadBuffer(lib);
  let caught: unknown;
  try {
    read(1n);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RangeError);
  expect(caught).toMatchObject({ code: ErrorCode.BufferTooSmall, message: "output buffer is too small" });
  expect(() => read(2n)).toThrow("FFI call interrupted");
  expect(calls).toEqual(["copy 1", "error free 42", "copy 2"]);
});

test("generic nullable returns preserve None, present empty bytes, and UTF-8", () => {
  const manifest = {
    bffi: 1,
    module: "buffers",
    abiVersion: 1,
    exportsHash: "123",
    functions: [
      {
        name: "maybeBytes" as const,
        export: "bffi_maybe_bytes",
        docs: [],
        params: [{ name: "present", ts: "boolean", abi: "bool" }],
        ret: { ts: "Uint8Array | null", abi: "buffer" },
        out: "handle",
      },
      {
        name: "text" as const,
        export: "bffi_text",
        docs: [],
        params: [],
        ret: { ts: "string", abi: "buffer" },
        out: "handle",
      },
    ],
    classes: [],
  } satisfies ModuleJson;
  const utf8 = new TextEncoder().encode("héllo");
  const calls: bigint[] = [];
  const lib: FfiLib = {
    ...noError,
    bffi_runtime_abi_version: () => 1,
    bffi_module_exports_hash: () => 123n,
    bffi_maybe_bytes: (present, out) => {
      (out as BigUint64Array)[0] = present ? 1n : 0n;
      return ErrorCode.Ok;
    },
    bffi_text: (out) => {
      (out as BigUint64Array)[0] = 2n;
      return ErrorCode.Ok;
    },
    bffi_buffer_length: (handle) => (handle === 1n ? 0n : BigInt(utf8.length)),
    bffi_buffer_copy_release_v1: (handle, destination) => {
      calls.push(handle as bigint);
      if (handle === 2n) {
        new Uint8Array(toArrayBuffer(destination as number, 0, utf8.length)).set(utf8);
      }
      return ErrorCode.Ok;
    },
  };
  const api: { maybeBytes: (present: boolean) => Uint8Array | null; text: () => string } = createApiFromLib(
    manifest,
    lib,
  );
  if (typeof api.maybeBytes !== "function" || typeof api.text !== "function") {
    throw new Error("expected the maybeBytes and text exports");
  }
  expect(api.maybeBytes(false)).toBeNull();
  expect(calls).toEqual([]);
  expect(api.maybeBytes(true)).toEqual(new Uint8Array());
  expect(api.text()).toBe("héllo");
  expect(calls).toEqual([1n, 2n]);
  expect(() => createApiFromLib({ ...manifest, exportsHash: "124" }, lib)).toThrow("exports hash mismatch");
});

// Point these at isolated release builds of the same reference crate, before and after B.
const oldBinary = process.env.BFFI_W16_B_OLD_BINARY;
const newBinary = process.env.BFFI_W16_B_NEW_BINARY;

test.skipIf(!oldBinary)("the W15 library loads by default and diagnoses an explicit opt-in", () => {
  const path = oldBinary ?? "";
  for (const api of [createApiFromJson(path), createApi(moduleJson, path)]) {
    expect(api.shout("héllo")).toBe("HELLO héllo!");
  }
  expect(() => createApiFromJson(path, { bufferCopyRelease: true })).toThrow(copySymbol);
  expect(() => createApi(moduleJson, path, { bufferCopyRelease: true })).toThrow(copySymbol);
});

test.skipIf(!newBinary)("the B library supports default and opt-in generic and generated loaders", () => {
  const path = newBinary ?? "";
  for (const bufferCopyRelease of [false, true]) {
    const options = { bufferCopyRelease };
    for (const api of [createApiFromJson(path, options), createApi(moduleJson, path, options)]) {
      expect(api.add(1, 2)).toBe(3);
      expect(api.shout("héllo")).toBe("HELLO héllo!");
    }
  }
  expect(() => createApi({ ...moduleJson, exportsHash: "0" }, path, { bufferCopyRelease: true })).toThrow(
    "exports hash mismatch",
  );
});
