/**
 * The wire codec shared by every byte-carrying payload crossing the
 * boundary: `[tag: u8][payload]`, little-endian, one table for the
 * whole framework (the Rust side is `bffi_types::wire`, mirrored by
 * `bffi-async` and the callback ABI; CALLING-CONVENTION.md).
 *
 * - `Str` payloads are UTF-8 with a `u32` length prefix;
 * - `Bytes` payloads are raw bytes with a `u32` length prefix;
 * - every integer payload is LE, `i64`/`u64` without `f64` narrowing;
 * - `Record` (7) is a `u32` field count + one value record per field,
 *   positional - the field names come from the module descriptor, not
 *   the wire;
 * - `Seq` (8) is a `u32` item count + one value record per item.
 *
 * Tags are ABI: never renumber, the Rust mirror must agree forever.
 */

import {
  CallbackBudget,
  MAX_WIRE_DEPTH,
  MAX_WIRE_PAYLOAD,
  TAG_BOOL,
  TAG_BYTES,
  TAG_ERROR,
  TAG_F64,
  TAG_I32,
  TAG_I64,
  TAG_RECORD,
  TAG_SEQ,
  TAG_STR,
  TAG_U64,
  TAG_UNIT,
  wireBounds,
  type WireValue,
} from "#bffi/runtime/wire-pool.ts";

export {
  encodeArgs,
  encodeCallbackArgs,
  encodeValue,
  MAX_WIRE_DEPTH,
  MAX_WIRE_PAYLOAD,
  TAG_BOOL,
  TAG_BYTES,
  TAG_ERROR,
  TAG_F64,
  TAG_I32,
  TAG_I64,
  TAG_RECORD,
  TAG_SEQ,
  TAG_STR,
  TAG_U64,
  TAG_UNIT,
  wireBounds,
  type WireValue,
} from "#bffi/runtime/wire-pool.ts";

let maxWirePayload = MAX_WIRE_PAYLOAD;
const wireTextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Overrides the declared-payload ceiling for the decoder (mirrors
 * the Rust-side setter). `limit` must be an integer in
 * `1..=0xFFFFFFFF`. */
export function setMaxWirePayload(limit: number): void {
  if (!Number.isInteger(limit) || limit <= 0 || limit > 0xffffffff) {
    throw new Error(`invalid max wire payload: ${limit} (must be an integer between 1 and 4294967295)`);
  }
  maxWirePayload = limit;
}

/**
 * Decodes one `[tag][payload]` record into a JS value. The bytes view
 * MUST be a subarray starting at the record; `Bytes` payloads are
 * copied out (the source buffer is transient by contract). Records
 * decode as `{ fields: [...] }` (positional - the descriptor names
 * them) and sequences as arrays.
 */
export function decodeValue(bytes: Uint8Array): WireValue {
  return decodeAt(bytes, 0).value;
}

/** One decoded record plus the offset past it. */
export interface Decoded {
  value: WireValue;
  next: number;
}

/** The decoded rich-error envelope (TAG_ERROR): code + variant +

/** Decodes one record at `offset`. `depth` is internal: nested
 * records/sequences increment it past `MAX_WIRE_DEPTH`. */
export function decodeAt(bytes: Uint8Array, offset: number, depth = 0): Decoded {
  return readValue(bytes, offset, depth);
}
/** Callback results have exactly one root. Legacy stream decoding stays incremental. */
export function decodeCallbackResult(bytes: Uint8Array) {
  if (bytes.length > wireBounds.bytes) throw new RangeError("callback bytes");
  const { value, next } = readValue(bytes, 0, 0, new CallbackBudget());
  if (next !== bytes.length) throw new RangeError("callback trailing data at byte " + next);
  return value;
}
function readValue(bytes: Uint8Array, offset: number, depth: number, budget?: CallbackBudget): Decoded {
  budget?.node();
  if (depth > MAX_WIRE_DEPTH) {
    throw new Error(`wire nesting deeper than ${MAX_WIRE_DEPTH}`);
  }
  const tag = bytes[offset];
  if (tag === undefined) {
    throw new Error(`truncated wire payload at offset ${offset}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (tag) {
    case TAG_UNIT:
      return { value: undefined, next: offset + 1 };
    case TAG_I32:
      return { value: view.getInt32(offset + 1, true), next: offset + 5 };
    case TAG_I64:
      return { value: view.getBigInt64(offset + 1, true), next: offset + 9 };
    case TAG_F64:
      return { value: view.getFloat64(offset + 1, true), next: offset + 9 };
    case TAG_BOOL:
      requireHeader(bytes, offset, 2);
      return { value: bytes[offset + 1] !== 0, next: offset + 2 };
    case TAG_STR: {
      requireHeader(bytes, offset, 5);
      const len = view.getUint32(offset + 1, true);
      if (len > maxWirePayload) {
        throw tooLarge(len, offset, "bytes");
      }
      const start = offset + 5;
      if (start + len > bytes.byteLength) {
        throw truncated(len, offset, bytes.byteLength);
      }
      const value = wireTextDecoder.decode(bytes.subarray(start, start + len));
      return { value, next: start + len };
    }
    case TAG_BYTES: {
      requireHeader(bytes, offset, 5);
      const len = view.getUint32(offset + 1, true);
      if (len > maxWirePayload) {
        throw tooLarge(len, offset, "bytes");
      }
      const start = offset + 5;
      if (start + len > bytes.byteLength) {
        throw truncated(len, offset, bytes.byteLength);
      }
      const value = bytes.slice(start, start + len);
      return { value, next: start + len };
    }
    case TAG_U64:
      return { value: view.getBigUint64(offset + 1, true), next: offset + 9 };
    case TAG_ERROR: {
      requireHeader(bytes, offset, 5);
      const len = view.getUint32(offset + 1, true);
      if (len > maxWirePayload) {
        throw tooLarge(len, offset, "bytes");
      }
      const start = offset + 5;
      if (start + len > bytes.byteLength) {
        throw truncated(len, offset, bytes.byteLength);
      }
      const message = wireTextDecoder.decode(bytes.subarray(start, start + len));
      return { value: new Error(message), next: start + len };
    }
    case TAG_RECORD: {
      requireHeader(bytes, offset, 5);
      const count = view.getUint32(offset + 1, true);
      budget?.container(depth, count);
      if (count > maxWirePayload) {
        throw tooLarge(count, offset, "items");
      }
      let at = offset + 5;
      const fields: WireValue[] = [];
      for (let i = 0; i < count; i++) {
        const decoded = readValue(bytes, at, depth + 1, budget);
        fields.push(decoded.value);
        at = decoded.next;
      }
      return { value: { fields }, next: at };
    }
    case TAG_SEQ: {
      requireHeader(bytes, offset, 5);
      const count = view.getUint32(offset + 1, true);
      budget?.container(depth, count);
      if (count > maxWirePayload) {
        throw tooLarge(count, offset, "items");
      }
      let at = offset + 5;
      const items: WireValue[] = [];
      for (let i = 0; i < count; i++) {
        const decoded = readValue(bytes, at, depth + 1, budget);
        items.push(decoded.value);
        at = decoded.next;
      }
      return { value: items, next: at };
    }
    default:
      throw new Error(`unknown wire value tag: ${tag}`);
  }
}

/** Throws when the fixed-size record header runs past the buffer. */
function requireHeader(bytes: Uint8Array, offset: number, size: number): void {
  if (offset + size > bytes.byteLength) {
    throw truncated(size, offset, bytes.byteLength);
  }
}

/** Builds the truncated-payload error (`declared N bytes at offset X,
 * have M`). */
function truncated(declared: number, offset: number, have: number): Error {
  return new Error(`wire payload truncated: declared ${declared} bytes at offset ${offset}, have ${have}`);
}

/** Builds the over-ceiling error for a declared length/count. */
function tooLarge(declared: number, offset: number, kind: "bytes" | "items"): Error {
  return new Error(
    `wire payload too large: declared ${declared} ${kind} at offset ${offset}, limit is ${maxWirePayload}`,
  );
}
