/**
 * Callback surface tests over a mock implementation of the generic
 * callback ABI: the mock encodes/decodes the same wire protocol as
 * the Rust side (`bffi_callback::abi`), so the JS wrapper's protocol
 * conformance is exercised without dlopen. Most tests feed decoded
 * arguments through `queueArgs`. Scratch lifecycle tests read the live
 * byte range synchronously as the native callee would.
 *
 * Run with `bun test packages/bffi`.
 */
import { decodeCallbackResult, encodeCallbackArgs } from "#bffi/runtime/wire.ts";
import { describe, expect, test } from "bun:test";
import { CFunction, JSCallback, ptr, toArrayBuffer } from "bun:ffi";

import {
  bindJsCallback,
  type CallbackSig,
  type CbValue,
  invokeCallback,
  revokeCallback,
  setJsThread,
  TAG_BOOL,
  TAG_I32,
  TAG_I64,
  TAG_STR,
  TAG_U64,
  type WireValue,
} from "#bffi";
import { disposeLib, makeLibDisposer, manageSession } from "#bffi/runtime/dispose.ts";
import { observeCallbackScratch } from "#bffi/runtime/wire-pool.ts";
import type { FfiLib } from "#bffi/runtime/error.ts";

/** Mock-side wire encoder: a `WireValue` into the transient buffer
 * bytes, mirroring the Rust `bffi_callback::abi` encoding for the
 * primitive kinds the mock exercises. */
const encode = (value: WireValue): Uint8Array => {
  const bytes: number[] = [];
  if (value === undefined) {
    bytes.push(0);
  } else if (typeof value === "number") {
    bytes.push(TAG_I32);
    const view = new DataView(new ArrayBuffer(4));
    view.setInt32(0, value, true);
    for (let i = 0; i < 4; i++) {
      bytes.push(view.getUint8(i));
    }
  } else if (typeof value === "bigint") {
    bytes.push(TAG_I64);
    const view = new DataView(new ArrayBuffer(8));
    view.setBigInt64(0, value, true);
    for (let i = 0; i < 8; i++) {
      bytes.push(view.getUint8(i));
    }
  } else if (typeof value === "boolean") {
    bytes.push(TAG_BOOL, value ? 1 : 0);
  } else {
    // Strings/bytes/composites are outside the ValueType matrix.
    throw new Error("mock: unsupported callback value kind");
  }
  return new Uint8Array(bytes);
};

/** Builds the mock native side: a JS re-implementation of the four
 * callback exports with the same status contract. */
function makeCallbackMock(observeArgs?: (pointer: number | null, length: number) => void) {
  const natives = new Map<bigint, { body: (args: WireValue[]) => WireValue }>();
  const jsBinds = new Map<bigint, { retTag: number; jsPtr: bigint }>();
  const buffers: { bytes: Uint8Array; pointer: number }[] = [];
  const pending: { args?: WireValue[] } = {};
  let nextHandle = 100n;

  const store = (bytes: Uint8Array): bigint => {
    buffers.length = 0;
    buffers.push({ bytes, pointer: ptr(bytes) });
    return 1n;
  };

  const lib = {
    bffi_error_take_last: () => null,
    bffi_error_name: () => 0,
    bffi_error_message_len: () => 0,
    bffi_error_message_ptr: () => null,
    bffi_error_cause_len: () => 0,
    bffi_error_cause_ptr: () => null,
    bffi_error_free: () => 0,
    bffi_buffer_length: () => buffers[0]?.bytes.length ?? 0,
    bffi_buffer: () => buffers[0]?.pointer ?? null,
    bffi_types_free: () => 0,
    bffi_callback_set_thread: () => 0,
    bffi_callback_bind: (
      retTag: number,
      _paramsPtr: unknown,
      len: number,
      jsPtr: number | bigint,
      out: BigUint64Array,
    ) => {
      void _paramsPtr;
      void len;
      const handle = nextHandle++;
      jsBinds.set(handle, { retTag, jsPtr: BigInt(jsPtr) });
      out[0] = handle;
      return 0;
    },
    bffi_callback_invoke: (handle: bigint, pointer: number | null, length: number, out: BigUint64Array) => {
      observeArgs?.(pointer, length);
      const native = natives.get(handle);
      if (!native) {
        return 4; // InvalidHandle
      }
      const encoded = encode(native.body(pending.args ?? []));
      pending.args = undefined;
      out[0] = store(encoded);
      return 0;
    },
    bffi_callback_revoke: (handle: bigint) => (natives.delete(handle) || jsBinds.delete(handle) ? 0 : 4),
  } as unknown as FfiLib;

  return {
    lib,
    /** Registers a mock native body (emulates Rust `register`). */
    registerNative(body: (args: WireValue[]) => WireValue): bigint {
      const handle = nextHandle++;
      natives.set(handle, { body });
      return handle;
    },
    /** Queues the decoded arguments the next invoke feeds the body. */
    queueArgs(args: WireValue[]): void {
      pending.args = args;
    },
    /** The bound JS slots: handle -> (return tag, pointer token). */
    jsBinds,
  };
}

describe("callbacks over the mock ABI", () => {
  test("setJsThread returns void on Ok", () => {
    const mock = makeCallbackMock();
    expect(() => setJsThread(mock.lib)).not.toThrow();
  });

  test("invokeCallback round-trips arguments and the result", () => {
    const mock = makeCallbackMock();
    const handle = mock.registerNative((args) => {
      expect(args).toEqual([2, 3n, true]);
      return 10n;
    });
    mock.queueArgs([2, 3n, true]);
    expect(invokeCallback(mock.lib, handle, 2, 3n, true)).toBe(10n);
  });

  test("invokeCallback surfaces dead handles as a thrown error", () => {
    const mock = makeCallbackMock();
    expect(() => invokeCallback(mock.lib, 999n)).toThrow("bffi_callback_invoke failed: 4");
  });

  test("nested getter and synchronous native reentry preserve the outer bytes", () => {
    let inside = false;
    const mock = makeCallbackMock((pointer, length) => {
      if (pointer === null) throw new Error("expected argument pointer");
      const live = new Uint8Array(toArrayBuffer(pointer, 0, length));
      if (inside) {
        expect(Array.from(live)).toEqual(Array.from(encodeCallbackArgs([123n])));
        return;
      }
      const snapshot = live.slice();
      reenter();
      expect(live).toEqual(snapshot);
      expect(Array.from(snapshot)).toEqual(Array.from(encodeCallbackArgs([false, { fields: [true] }])));
    });
    const stats = observeCallbackScratch(mock.lib);
    const handle = mock.registerNative(() => 1);
    function reenter(): void {
      inside = true;
      try {
        expect(invokeCallback(mock.lib, handle, 123n)).toBe(1);
      } finally {
        inside = false;
      }
    }
    let getters = 0;
    const record = {
      get fields(): WireValue[] {
        getters++;
        reenter();
        return [true];
      },
    };
    expect(invokeCallback(mock.lib, handle, false, record)).toBe(1);
    expect(getters).toBe(1);
    expect(stats()).toMatchObject({ hits: 1, misses: 2, freeBytes: 128 });
  });

  test("invokeCallback returns scratch on encoding failures and native rejection", () => {
    let reject = false;
    const mock = makeCallbackMock(() => {
      if (reject) throw new Error("native call failed");
    });
    const stats = observeCallbackScratch(mock.lib);
    const handle = mock.registerNative(() => 9);
    const badRecord = {
      get fields(): WireValue[] {
        throw new Error("getter failed");
      },
    };
    expect(() => invokeCallback(mock.lib, handle, true, badRecord)).toThrow("getter failed");
    expect(() => invokeCallback(mock.lib, 999n, true)).toThrow("bffi_callback_invoke failed: 4");
    reject = true;
    expect(() => invokeCallback(mock.lib, handle, true)).toThrow("native call failed");
    reject = false;
    expect(invokeCallback(mock.lib, handle, true)).toBe(9);
    expect(stats()).toMatchObject({ hits: 3, misses: 1, freeBytes: 64 });
  });

  test("disposal inside the native call leaves the argument lease live through return", () => {
    const mock = makeCallbackMock((pointer, length) => {
      if (pointer === null) throw new Error("expected argument pointer");
      disposeLib(mock.lib);
      const live = new Uint8Array(toArrayBuffer(pointer, 0, length));
      expect(Array.from(live)).toEqual(Array.from(encodeCallbackArgs([true])));
    });
    const stats = observeCallbackScratch(mock.lib);
    const handle = mock.registerNative(() => 2);
    expect(invokeCallback(mock.lib, handle, true)).toBe(2);
    expect(stats()).toMatchObject({ closed: true, freeBytes: 0, freeCapacities: [] });
  });

  test("bindJsCallback stores the pointer under a handle and revokes", () => {
    const mock = makeCallbackMock();
    const sig: CallbackSig = { ret: "i32", params: ["i32", "bool"] };
    const bound = bindJsCallback(mock.lib, sig, (a: CbValue, b: CbValue) => {
      void b;
      return (a as number) * 2;
    });
    expect(bound.handle).toBe(100n);

    const bind = mock.jsBinds.get(bound.handle);
    expect(bind).toBeDefined();
    expect(bind?.retTag).toBe(TAG_I32);
    expect(bind?.jsPtr).toBeGreaterThan(0n);

    bound.revoke();
    expect(() => bound.revoke()).toThrow("bffi_callback_revoke failed: 4");
  });

  test("bindJsCallback records the extended u64 and string tags", () => {
    const mock = makeCallbackMock();

    const u64Bound = bindJsCallback(mock.lib, { ret: "u64", params: [] }, () => 1n);
    expect(mock.jsBinds.get(u64Bound.handle)?.retTag).toBe(TAG_U64);
    u64Bound.revoke();

    const strBound = bindJsCallback(
      mock.lib,
      { ret: "string", params: ["string"] },
      (s: CbValue) => `hi ${String(s)}`,
    );
    expect(mock.jsBinds.get(strBound.handle)?.retTag).toBe(TAG_STR);
    strBound.revoke();
  });
});

test("explicit revoke, handle revoke and library disposal share retirement", () => {
  const mock = makeCallbackMock();
  const first = bindJsCallback(mock.lib, { ret: "i32", params: [] }, () => 1);
  first.revoke();
  expect(() => first[Symbol.dispose]()).not.toThrow();
  const second = bindJsCallback(mock.lib, { ret: "i32", params: [] }, () => 2);
  revokeCallback(mock.lib, second.handle);
  expect(() => second[Symbol.dispose]()).not.toThrow();
  const third = bindJsCallback(mock.lib, { ret: "i32", params: [] }, () => 3);
  expect(mock.lib.bffi_callback_revoke?.(third.handle)).toBe(0);
  expect(() => disposeLib(mock.lib)).not.toThrow();
  expect(() => third[Symbol.dispose]()).not.toThrow();
  expect(mock.jsBinds.size).toBe(0);
});

test("self-revoke leaves the trampoline executable until return", async () => {
  const mock = makeCallbackMock();
  const bound = bindJsCallback(mock.lib, { ret: "i32", params: [] }, () => {
    bound.revoke();
    return 42;
  });
  const pointer = Number(mock.jsBinds.get(bound.handle)?.jsPtr) as ReturnType<typeof ptr>;
  const call = CFunction({ ptr: pointer, args: [], returns: "i32" });
  try {
    expect(call()).toBe(42);
    expect(mock.jsBinds.has(bound.handle)).toBe(false);
    expect(() => bound[Symbol.dispose]()).not.toThrow();
    const session = manageSession(makeLibDisposer(mock.lib));
    expect(await session.close({ timeoutMs: 0 })).toBe("pending");
    expect(await session.close({ pump: () => 0, timeoutMs: 1000 })).toBe("closed");
  } finally {
    call.close();
  }
});

test("a failed bind closes the JS trampoline", () => {
  const mock = makeCallbackMock();
  mock.lib.bffi_callback_bind = () => 12;
  const original = JSCallback.prototype.close;
  let closed = 0;
  JSCallback.prototype.close = function () {
    closed++;
    original.call(this);
  };
  try {
    expect(() => bindJsCallback(mock.lib, { ret: "i32", params: [] }, () => 1)).toThrow();
    expect(closed).toBe(1);
  } finally {
    JSCallback.prototype.close = original;
  }
});

test("bounded callback composites share the argument budget and return exactly one root", () => {
  let value: WireValue = true;
  for (let i = 0; i < 64; i++) value = [value];
  const bytes = encodeCallbackArgs([value]);
  expect(decodeCallbackResult(bytes)).toEqual(value);
  expect(() => encodeCallbackArgs([[value]])).toThrow("depth");
  expect(() => decodeCallbackResult(encodeCallbackArgs([value, 1]))).toThrow("trailing data");
  expect(encodeCallbackArgs([])).toHaveLength(0);
});
