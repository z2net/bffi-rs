/**
 * Hardening tests for the JS wire decoder: bounds on declared
 * lengths/counts, the configurable payload ceiling and the nesting
 * depth limit (mirrors the Rust-side MAX_WIRE_PAYLOAD / MAX_WIRE_DEPTH).
 *
 * Run with `bun test packages/bffi`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
  MAX_WIRE_DEPTH,
  MAX_WIRE_PAYLOAD,
  decodeValue,
  encodeArgs,
  encodeValue,
  setMaxWirePayload,
  type WireValue,
} from "#bffi";
import { TAG_BYTES, TAG_ERROR, TAG_RECORD, TAG_SEQ, TAG_STR, TAG_UNIT } from "#bffi/runtime/wire.ts";

/** u32 LE bytes for `n`. */
function u32(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

const nest = (depth: number): Uint8Array => {
  const out: number[] = [];
  for (let i = 0; i < depth; i++) {
    out.push(TAG_RECORD, ...u32(1));
  }
  out.push(TAG_UNIT);
  return new Uint8Array(out);
};

describe("wire decoder hardening", () => {
  afterEach(() => {
    setMaxWirePayload(MAX_WIRE_PAYLOAD);
  });

  test("truncated length field throws the wire truncation error", () => {
    // [TAG_STR][len: only 1 of 4 bytes present]
    expect(() => decodeValue(new Uint8Array([TAG_STR, 5]))).toThrow(
      /wire payload truncated: declared 5 bytes at offset 0, have 2/,
    );
  });

  test("declared length beyond the buffer throws before slicing", () => {
    const str = new Uint8Array([TAG_STR, ...u32(100), 0x68, 0x65, 0x79]);
    expect(() => decodeValue(str)).toThrow(/wire payload truncated: declared 100 bytes at offset 0, have 8/);

    const bytes = new Uint8Array([TAG_BYTES, ...u32(9), 1]);
    expect(() => decodeValue(bytes)).toThrow(/wire payload truncated: declared 9 bytes/);

    const error = new Uint8Array([TAG_ERROR, ...u32(1 << 20)]);
    expect(() => decodeValue(error)).toThrow(/wire payload truncated: declared 1048576 bytes/);
  });

  test("record/seq headers and counts are bounded", () => {
    expect(() => decodeValue(new Uint8Array([TAG_RECORD, 3, 0, 0]))).toThrow(
      /wire payload truncated: declared 5 bytes at offset 0, have 4/,
    );
    expect(() => decodeValue(new Uint8Array([TAG_SEQ, 3, 0, 0]))).toThrow(
      /wire payload truncated: declared 5 bytes at offset 0, have 4/,
    );
    const seq = new Uint8Array([TAG_SEQ, ...u32(0x7fffffff)]);
    expect(() => decodeValue(seq)).toThrow(
      /wire payload too large: declared 2147483647 items at offset 0, limit is 67108864/,
    );
  });

  test("declared length above the default maximum throws", () => {
    expect(MAX_WIRE_PAYLOAD).toBe(64 * 1024 * 1024);
    const bytes = new Uint8Array([TAG_STR, ...u32(MAX_WIRE_PAYLOAD + 1)]);
    expect(() => decodeValue(bytes)).toThrow(
      /wire payload too large: declared 67108865 bytes at offset 0, limit is 67108864/,
    );
  });

  test("setMaxWirePayload enforces a custom limit and restores", () => {
    setMaxWirePayload(16);
    const bytes = new Uint8Array([TAG_STR, ...u32(20), ...new Uint8Array(20)]);
    expect(() => decodeValue(bytes)).toThrow(
      /wire payload too large: declared 20 bytes at offset 0, limit is 16/,
    );
    setMaxWirePayload(MAX_WIRE_PAYLOAD);
    expect(decodeValue(new Uint8Array([TAG_STR, ...u32(20), ...new Uint8Array(20)]))).toBe("\0".repeat(20));
  });

  test("setMaxWirePayload rejects invalid limits", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 0x1_0000_0000]) {
      expect(() => setMaxWirePayload(bad)).toThrow(/invalid max wire payload/);
    }
  });

  test("nesting deeper than 64 throws; 64 passes", () => {
    expect(MAX_WIRE_DEPTH).toBe(64);

    let expected: WireValue = undefined;
    for (let i = 0; i < 64; i++) {
      expected = { fields: [expected] };
    }
    expect(decodeValue(nest(64))).toEqual(expected);
    expect(() => decodeValue(nest(65))).toThrow(/wire nesting deeper than 64/);
  });

  test("well-formed payloads still decode", () => {
    const out: number[] = [];
    encodeValue(out, "hey");
    expect(decodeValue(new Uint8Array(out))).toBe("hey");
  });
});

describe("wire v1 encoding", () => {
  // Frozen bytes from the pre-writer encoder. Neither output path is the
  // oracle for the other, including at integer tag boundaries.
  const vectors: [WireValue[], string][] = [
    [[], "00"],
    [
      [-2147483648, 2147483647, -0, 2147483648, -2147483649, 1.25, Infinity, -Infinity],
      "010000008001ffffff7f010000000003000000000000e04103000020000000e0c103000000000000f43f03000000000000f07f03000000000000f0ff",
    ],
    [
      [-9223372036854775808n, 9223372036854775807n, 9223372036854775808n, 18446744073709551615n],
      "02000000000000008002ffffffffffffff7f0a00000000000000800affffffffffffffff",
    ],
    [
      [true, false, undefined, "", "é\0🦀", new Error("é\0"), new Uint8Array(), [], { fields: [] }],
      "040104000005000000000507000000c3a900f09fa6800b03000000c3a900060000000008000000000700000000",
    ],
    [
      [{ fields: [-7, [new Uint8Array([0, 128, 255]), new Uint8Array()], null as unknown as WireValue] }],
      "070300000001f9ffffff080200000006030000000080ff060000000000",
    ],
  ];
  test("fixed bytes, exact length and number[] append contract", () => {
    for (const [args, hex] of vectors) {
      const bytes = encodeArgs(args);
      expect(Buffer.from(bytes).toString("hex")).toBe(hex);
      expect(bytes.buffer.byteLength).toBe(bytes.length);
      if (args.length) {
        const out = [123];
        for (const arg of args) encodeValue(out, arg);
        expect(Buffer.from(out).toString("hex")).toBe("7b" + hex);
      }
    }
    expect(Number.isNaN(decodeValue(encodeArgs([NaN])))).toBeTrue();
  });

  test("growth preserves wide values and copy ownership in nested sequences", () => {
    const source = Uint8Array.from({ length: 8192 }, (_, i) => i & 255);
    const view = source.subarray(1, 4097);
    const packet = { fields: [1.25, [view, source], -2n, 18446744073709551615n] };
    const first = encodeArgs([packet]);
    const second = encodeArgs([packet]);
    expect(first.buffer).not.toBe(second.buffer);
    expect(first.byteLength).toBe(first.buffer.byteLength);
    expect(decodeValue(first)).toEqual(packet);
    const snapshot = second.slice();
    source.fill(0);
    first.fill(0);
    expect(second).toEqual(snapshot);
  });

  test("nested encode and rejected bigint leave the outer writer intact", () => {
    const fields: WireValue[] = [1.25, undefined, 2n];
    Object.defineProperty(fields, 1, {
      get() {
        expect(() => encodeArgs([[1n, 1n << 64n]])).toThrow("u64 value out of range: 18446744073709551616");
        return encodeArgs([new Uint8Array(512), 3.5]);
      },
    });
    const outer = encodeArgs([{ fields }]);
    expect(decodeValue(outer)).toEqual({ fields: [1.25, encodeArgs([new Uint8Array(512), 3.5]), 2n] });
    const out = [123];
    expect(() => encodeValue(out, [true, -9223372036854775809n])).toThrow(
      "i64 value out of range: -9223372036854775809",
    );
    expect(out).toEqual([123, TAG_SEQ, 2, 0, 0, 0, 4, 1]);
  });
});
