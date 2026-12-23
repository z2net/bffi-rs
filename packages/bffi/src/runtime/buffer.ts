/**
 * Transient-buffer reading over the runtime ABI
 * (CALLING-CONVENTION.md §5): a returned byte payload lives behind a
 * `u64` handle; the bytes are copied out BEFORE `bffi_types_free`
 * releases the slot (the copy-by-default policy, mirrored on the JS
 * side).
 */
import type { FfiLib } from "#bffi/runtime/error.ts";
import { readPointer, sym } from "#bffi/runtime/error.ts";

/**
 * Builds the `readBuffer()` accessor over `lib`: copies the bytes
 * behind a handle into a fresh `Uint8Array` and releases the slot. A
 * null handle (`0n`) or an empty payload yields an empty array.
 */
export function makeReadBuffer(
  lib: FfiLib,
  maxBytes = Number.MAX_SAFE_INTEGER,
): (handle: bigint) => Uint8Array {
  return (handle: bigint) => {
    if (handle === 0n) return new Uint8Array(0);
    try {
      const len = Number(sym(lib, "bffi_buffer_length")(handle));
      if (!Number.isSafeInteger(len) || len < 0 || len > maxBytes)
        throw new RangeError("invalid native buffer length");
      const raw = sym(lib, "bffi_buffer")(handle);
      if (len === 0) return new Uint8Array(0);
      if (typeof raw !== "number" || raw === 0) throw new Error("null native buffer pointer");
      // Copy before freeing even if decoding will happen later.
      return new Uint8Array(readPointer(raw, len));
    } finally {
      sym(lib, "bffi_types_free")(handle);
    }
  };
}

/** The shared UTF-8 decoder of the runtime (buffer string returns). */
const decoder = new TextDecoder();

/** Decodes a returned byte payload as canonical UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
