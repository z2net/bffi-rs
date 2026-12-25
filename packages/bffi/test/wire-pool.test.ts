import { expect, test } from "bun:test";
import { disposeLib } from "#bffi/runtime/dispose.ts";
import type { FfiLib } from "#bffi/runtime/error.ts";
import { encodeArgs, encodeCallbackArgs, type WireValue } from "#bffi/runtime/wire.ts";
import { observeCallbackScratch, withCallbackScratch } from "#bffi/runtime/wire-pool.ts";

test("callback scratch leases choose the smallest fit and isolate contexts", () => {
  const lib: FfiLib = {};
  const other: FfiLib = {};
  const stats = observeCallbackScratch(lib);
  const otherStats = observeCallbackScratch(other);
  const small = [new Uint8Array(64).fill(0x11)];
  const medium = [new Uint8Array(4096).fill(0x22)];
  withCallbackScratch(lib, small, (outer) => {
    expect(outer.buffer.byteLength).toBe(69);
    withCallbackScratch(lib, medium, (inner) => {
      expect(inner.buffer).not.toBe(outer.buffer);
      expect(inner.buffer.byteLength).toBe(4101);
      withCallbackScratch(other, small, (separate) => {
        expect(separate.buffer).not.toBe(outer.buffer);
        expect(separate.buffer).not.toBe(inner.buffer);
      });
    });
    expect(outer).toEqual(encodeCallbackArgs(small));
  });

  expect(stats().freeBytes).toBe(69 + 4101);
  expect(otherStats().freeBytes).toBe(69);
  withCallbackScratch(lib, small, (view) => {
    expect(view.buffer.byteLength).toBe(69);
    expect(stats().freeCapacities).toEqual([4101]);
  });
  withCallbackScratch(lib, medium, (view) => {
    expect(view.buffer.byteLength).toBe(4101);
    expect(view).toEqual(encodeCallbackArgs(medium));
  });
  expect(stats()).toMatchObject({ hits: 2, misses: 2, growths: 0, freeBytes: 4170 });
});

test("growth retains only the final backing and oversized scratch is discarded", () => {
  const lib: FfiLib = {};
  const stats = observeCallbackScratch(lib);
  const composite = [true, new Uint8Array(4096)];
  withCallbackScratch(lib, [true], () => {});
  withCallbackScratch(lib, composite, (view) => {
    expect(view.length).toBe(4103);
    expect(view.buffer.byteLength).toBe(4103);
  });
  expect(stats()).toMatchObject({ hits: 1, misses: 1, growths: 1, freeCapacities: [4103] });
  const large = [new Uint8Array(1024 * 1024)];
  withCallbackScratch(lib, large, (view) => {
    expect(view.length).toBe(1024 * 1024 + 5);
    expect(view.buffer.byteLength).toBe(view.length);
  });
  expect(stats()).toMatchObject({ hits: 1, misses: 2, growths: 1, freeBytes: 4103 });
});

test("deep active nesting retains at most four full backing buffers on unwind", () => {
  const lib: FfiLib = {};
  const stats = observeCallbackScratch(lib);
  const args = [new Uint8Array(16 * 1024 - 5)];
  const active = new Set<ArrayBufferLike>();
  function enter(depth: number): void {
    withCallbackScratch(lib, args, (view) => {
      expect(active.has(view.buffer)).toBe(false);
      active.add(view.buffer);
      if (depth > 1) enter(depth - 1);
    });
  }
  enter(6);
  expect(stats()).toMatchObject({
    hits: 0,
    misses: 6,
    growths: 0,
    freeCapacities: [16384, 16384, 16384, 16384],
    freeBytes: 65536,
  });
  withCallbackScratch(lib, [new Uint8Array(16384 - 4)], () => {});
  expect(stats().freeBytes).toBe(65536);
  expect(stats().freeCapacities).toHaveLength(4);
});

test("disposal clears idle buffers and discards active and later returns", () => {
  const lib: FfiLib = {};
  const stats = observeCallbackScratch(lib);
  withCallbackScratch(lib, [new Uint8Array(64)], () => {
    withCallbackScratch(lib, [new Uint8Array(4096)], () => {});
    expect(stats().freeBytes).toBe(4101);
    disposeLib(lib);
    expect(stats()).toMatchObject({ closed: true, freeBytes: 0 });
  });
  withCallbackScratch(lib, [true], () => {});
  disposeLib(lib);
  expect(stats()).toMatchObject({ closed: true, hits: 0, freeCapacities: [], freeBytes: 0 });
});

test("public and scoped encoders preserve exact wire bytes and public ownership", () => {
  const lib: FfiLib = {};
  const bytes = Uint8Array.of(9, 8, 7, 6).subarray(1, 3);
  const args: WireValue[] = [
    -2,
    -9223372036854775808n,
    18446744073709551615n,
    1.5,
    true,
    "hé",
    bytes,
    { fields: [undefined, [false, 42]] },
  ];
  const expected = Uint8Array.of(
    1,
    254,
    255,
    255,
    255,
    2,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    128,
    10,
    255,
    255,
    255,
    255,
    255,
    255,
    255,
    255,
    3,
    0,
    0,
    0,
    0,
    0,
    0,
    248,
    63,
    4,
    1,
    5,
    3,
    0,
    0,
    0,
    104,
    195,
    169,
    6,
    2,
    0,
    0,
    0,
    8,
    7,
    7,
    2,
    0,
    0,
    0,
    0,
    8,
    2,
    0,
    0,
    0,
    4,
    0,
    1,
    42,
    0,
    0,
    0,
  );
  const argsResult = encodeArgs(args);
  const callbackResult = encodeCallbackArgs(args);
  expect(argsResult.buffer).not.toBe(callbackResult.buffer);
  withCallbackScratch(lib, args, (view) => expect(view).toEqual(expected));
  bytes.fill(0);
  withCallbackScratch(lib, args, () => {});
  expect(argsResult).toEqual(expected);
  expect(callbackResult).toEqual(expected);
  expect(encodeArgs([])).toEqual(Uint8Array.of(0));
  expect(encodeCallbackArgs([])).toEqual(new Uint8Array(0));
});
