import { describe, expect, test } from "bun:test";
import { ptr } from "bun:ffi";
import { makeReadBuffer } from "#bffi/runtime/buffer.ts";
import { makeTakeError, type FfiLib } from "#bffi/runtime/error.ts";

const zero = () => 0;
const nil = () => null;

describe("transient handle lifetime", () => {
  test("copies the buffer and frees exactly once, including errors", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const freed: bigint[] = [];
    let size = bytes.length;
    const lib = {
      bffi_buffer_length: () => size,
      bffi_buffer: () => ptr(bytes),
      bffi_types_free: (h: bigint) => {
        freed.push(h);
        return 0;
      },
    } as unknown as FfiLib;
    const read = makeReadBuffer(lib);
    expect(read(0n)).toEqual(new Uint8Array());
    const copy = read(7n);
    bytes[0] = 9;
    expect(copy).toEqual(new Uint8Array([1, 2, 3]));
    size = Number.POSITIVE_INFINITY;
    expect(() => read(8n)).toThrow(/invalid native buffer length/);
    expect(freed).toEqual([7n, 8n]);
  });

  test("frees an error handle even when its rich payload fails decoding", () => {
    const malformed = new Uint8Array([255]);
    const freed: bigint[] = [];
    const lib = {
      bffi_error_take_last: () => 42n,
      bffi_error_name: () => 1,
      bffi_error_message_ptr: nil,
      bffi_error_message_len: zero,
      bffi_error_cause_ptr: nil,
      bffi_error_cause_len: zero,
      bffi_error_user_code: zero,
      bffi_error_variant_ptr: nil,
      bffi_error_variant_len: zero,
      bffi_error_payload_ptr: () => ptr(malformed),
      bffi_error_payload_len: () => malformed.length,
      bffi_error_stack_ptr: nil,
      bffi_error_stack_len: zero,
      bffi_error_free: (h: bigint) => {
        freed.push(h);
        return 0;
      },
    } as unknown as FfiLib;
    expect(() => makeTakeError(lib)()).toThrow(/unknown wire value tag/);
    expect(freed).toEqual([42n]);
  });
});
