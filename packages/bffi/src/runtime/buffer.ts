/**
 * Transient-buffer reading over the runtime ABI
 * (CALLING-CONVENTION.md §5): a returned byte payload lives behind a
 * `u64` handle. Both transports copy into JS-owned storage. The opt-in
 * transport takes ownership of the handle when native copying begins.
 */
import { ptr } from "bun:ffi";
import { ErrorCode, type FfiLib, makeTakeError, readPointer, sym, symOptional } from "#bffi/runtime/error.ts";

/**
 * Builds the `readBuffer()` accessor over `lib`: copies the bytes
 * behind a handle into a fresh `Uint8Array` and releases the slot. A
 * null handle (`0n`) or an empty payload yields an empty array.
 */
export function makeReadBuffer(
  lib: FfiLib,
  maxBytes = Number.MAX_SAFE_INTEGER,
): (handle: bigint) => Uint8Array {
  const copyRelease = symOptional(lib, "bffi_buffer_copy_release_v1");
  return (handle: bigint) => {
    if (handle === 0n) return new Uint8Array(0);
    let release = true;
    try {
      const len = Number(sym(lib, "bffi_buffer_length")(handle));
      if (!Number.isSafeInteger(len) || len < 0 || len > maxBytes)
        throw new RangeError("invalid native buffer length");
      if (copyRelease) {
        const result = new Uint8Array(len);
        const destination = len === 0 ? null : ptr(result);
        const capacity = BigInt(len);
        // Native owns the handle upon entry, including error returns.
        // An FFI throw leaves the outcome unknown, so never try again.
        release = false;
        const status = Number(copyRelease(handle, destination, capacity));
        if (status !== ErrorCode.Ok) {
          const error = makeTakeError(lib)(status);
          throw (
            error ??
            Object.assign(new Error(`bffi_buffer_copy_release_v1 failed: ${String(status)}`), {
              code: status,
            })
          );
        }
        return result;
      }
      const raw = sym(lib, "bffi_buffer")(handle);
      if (len === 0) return new Uint8Array(0);
      if (typeof raw !== "number" || raw === 0) throw new Error("null native buffer pointer");
      // Copy before freeing even if decoding will happen later.
      return new Uint8Array(readPointer(raw, len));
    } finally {
      if (release) sym(lib, "bffi_types_free")(handle);
    }
  };
}

/** The shared UTF-8 decoder of the runtime (buffer string returns). */
const decoder = new TextDecoder();

/** Decodes a returned byte payload as canonical UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
