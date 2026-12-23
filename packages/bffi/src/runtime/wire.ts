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

export const TAG_UNIT = 0;
export const TAG_I32 = 1;
export const TAG_I64 = 2;
export const TAG_F64 = 3;
export const TAG_BOOL = 4;
export const TAG_STR = 5;
export const TAG_BYTES = 6;
export const TAG_RECORD = 7;
export const TAG_SEQ = 8;
export const TAG_U64 = 10;
export const TAG_ERROR = 11;

/** Ceiling on any declared payload length/count the decoder accepts
 * (mirrors the Rust-side `MAX_WIRE_PAYLOAD`); adjustable at runtime
 * via `setMaxWirePayload`. */
export const MAX_WIRE_PAYLOAD = 64 * 1024 * 1024;

/** Maximum record/seq nesting the decoder walks before refusing
 * (mirrors the Rust-side `MAX_WIRE_DEPTH`). */
export const MAX_WIRE_DEPTH = 64;

export const wireBounds = Object.freeze({
  bytes: MAX_WIRE_PAYLOAD,
  nodes: 1 << 20,
  children: 1 << 18,
  depth: MAX_WIRE_DEPTH,
});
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

/** A decoded wire value: composites decode positionally, an error
 * item decodes into an `Error` instance. */
export type WireValue =
  undefined | number | bigint | boolean | string | Uint8Array | WireValue[] | { fields: WireValue[] } | Error;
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
class CallbackBudget {
  remaining: number = wireBounds.nodes;
  node() {
    if (!this.remaining) throw new RangeError("callback nodes");
    this.remaining--;
  }
  container(depth: number, n: number) {
    if (depth >= wireBounds.depth) throw new RangeError("callback depth");
    if (n > wireBounds.children) throw new RangeError("callback children");
    if (n > this.remaining) throw new RangeError("callback nodes");
  }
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

// One private buffer per argument list. A getter can re-enter the encoder
// while an outer call is still writing. Never share its bytes or cursor.
class ByteWriter {
  bytes: Uint8Array<ArrayBuffer>;
  view: DataView<ArrayBuffer> | undefined;
  used = 0;

  constructor(
    capacity: number,
    private readonly ceiling: number = 0xffffffff,
  ) {
    this.bytes = new Uint8Array(capacity);
  }

  reserve(size: number): number {
    const offset = this.used;
    const needed = offset + size;
    if (needed > this.bytes.length) {
      // Preserve the old number[] length ceiling. Grow geometrically for
      // many small writes, but jump directly to a large payload's end.
      if (needed > this.ceiling)
        throw new RangeError(this.ceiling === wireBounds.bytes ? "callback bytes" : "Invalid array length");
      const next = new Uint8Array(Math.min(this.ceiling, Math.max(needed, this.bytes.length * 2)));
      next.set(this.bytes.subarray(0, offset));
      this.bytes = next;
      this.view = undefined;
    }
    this.used = needed;
    return offset;
  }

  push(byte: number): void {
    const offset = this.reserve(1);
    this.bytes[offset] = byte;
  }

  finish(): Uint8Array {
    // Keep the public buffer exactly as long as the encoding.
    return this.used === this.bytes.length ? this.bytes : this.bytes.slice(0, this.used);
  }
}

type Sink = number[] | ByteWriter;

function word(out: Sink, value: number): void {
  const a = value & 255,
    b = (value >>> 8) & 255,
    c = (value >>> 16) & 255,
    d = value >>> 24;
  if (Array.isArray(out)) {
    out.push(a, b, c, d);
    return;
  }
  const at = out.reserve(4);
  out.bytes[at] = a;
  out.bytes[at + 1] = b;
  out.bytes[at + 2] = c;
  out.bytes[at + 3] = d;
}

function wide(out: Sink, value: bigint | number, tag: number): void {
  const at = Array.isArray(out) ? 0 : out.reserve(8);
  const view = Array.isArray(out)
    ? new DataView(new ArrayBuffer(8))
    : (out.view ??= new DataView(out.bytes.buffer));
  if (typeof value === "number") view.setFloat64(at, value, true);
  else if (tag === TAG_U64) view.setBigUint64(at, value, true);
  else view.setBigInt64(at, value, true);
  if (Array.isArray(out)) {
    for (let i = 0; i < 8; i++) out.push(view.getUint8(i));
  }
}

function payload(out: Sink, bytes: Uint8Array): void {
  word(out, bytes.length);
  if (Array.isArray(out)) {
    for (const byte of bytes) out.push(byte);
    return;
  }
  const at = out.reserve(bytes.length);
  out.bytes.set(bytes, at);
}

/**
 * Encodes one JS value into the `[tag][payload]` record. `null` and
 * `undefined` encode as the `Unit` record (the `None` of optional
 * record fields); numbers encode as `I32` when they are integral and
 * fit `i32`, otherwise `F64`; bigints encode as `I64` within the signed range and `U64` above
 * it (exactness preserved). Arrays encode as `Seq` of their items; `{ fields }`
 * objects encode as records.
 */
export function encodeValue(out: number[], value: WireValue): void {
  write(out, value);
}

function fitsI32(value: number): boolean {
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

function write(out: Sink, value: WireValue): void {
  if (value === undefined || value === null) {
    out.push(TAG_UNIT);
  } else if (typeof value === "number") {
    if (fitsI32(value)) {
      out.push(TAG_I32);
      word(out, value);
    } else {
      out.push(TAG_F64);
      wide(out, value, TAG_F64);
    }
  } else if (typeof value === "bigint") {
    if (value < -9223372036854775808n) {
      throw new Error(`i64 value out of range: ${value}`);
    }
    if (value > 18446744073709551615n) {
      throw new Error(`u64 value out of range: ${value}`);
    }
    // Exact carriers: I64 below i64::MAX (signed view agrees), U64
    // above it (an i64 record would show a negative value).
    if (value > 9223372036854775807n) {
      out.push(TAG_U64);
      wide(out, value, TAG_U64);
    } else {
      out.push(TAG_I64);
      wide(out, value, TAG_I64);
    }
  } else if (typeof value === "boolean") {
    out.push(TAG_BOOL);
    out.push(value ? 1 : 0);
  } else if (value instanceof Error) {
    out.push(TAG_ERROR);
    payload(out, new TextEncoder().encode(value.message));
  } else if (typeof value === "string") {
    out.push(TAG_STR);
    payload(out, new TextEncoder().encode(value));
  } else if (value instanceof Uint8Array) {
    out.push(TAG_BYTES);
    payload(out, value);
  } else if (Array.isArray(value)) {
    out.push(TAG_SEQ);
    word(out, value.length);
    for (const item of value) {
      write(out, item);
    }
  } else {
    out.push(TAG_RECORD);
    word(out, value.fields.length);
    for (const field of value.fields) {
      write(out, field);
    }
  }
}

/**
 * Encodes an argument list into one record: the concatenation of each
 * value's `[tag][payload]` record, in order. An empty list produces
 * the single-byte Unit record (`[TAG_UNIT]`).
 */
export function encodeArgs(values: readonly WireValue[]): Uint8Array {
  if (values.length === 0) return Uint8Array.of(TAG_UNIT);
  // A single scalar needs neither spare capacity nor a final trim.
  if (values.length === 1) {
    const value = values[0];
    const out = new ByteWriter(initialSize(value));
    write(out, value);
    return out.finish();
  }
  const out = new ByteWriter(64);
  for (const value of values) write(out, value);
  return out.finish();
}

// Use the existing value tags and primitive writer, but charge one budget
// across argument roots. Unlike encodeArgs, zero arguments occupy zero bytes.
export function encodeCallbackArgs(args: readonly WireValue[]) {
  const budget = new CallbackBudget();
  const out = new ByteWriter(64, wireBounds.bytes);
  function append(value: WireValue, depth: number) {
    budget.node();
    if (value && typeof value === "object" && !(value instanceof Uint8Array) && !(value instanceof Error)) {
      const seq = Array.isArray(value);
      const children = seq ? value : value.fields;
      const n = children.length;
      budget.container(depth, n);
      out.push(seq ? TAG_SEQ : TAG_RECORD);
      word(out, n);
      for (let i = 0; i < n; i++) append(children[i], depth + 1);
    } else if (typeof value === "string" || value instanceof Error) {
      const text = typeof value === "string" ? value : value.message;
      if (Buffer.byteLength(text) > wireBounds.bytes - out.used - 5) throw new RangeError("callback bytes");
      out.push(typeof value === "string" ? TAG_STR : TAG_ERROR);
      payload(out, new TextEncoder().encode(text));
    } else write(out, value);
  }
  if (args.length > wireBounds.children) throw new RangeError("callback arguments");
  for (const arg of args) append(arg, 0);
  return out.finish();
}

function initialSize(value: WireValue): number {
  if (typeof value === "number") return fitsI32(value) ? 5 : 9;
  if (typeof value === "bigint") return 9;
  if (typeof value === "boolean") return 2;
  if (value === undefined || value === null) return 1;
  return 64;
}
