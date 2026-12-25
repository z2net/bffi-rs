import { registerDisposer } from "#bffi/runtime/dispose.ts";
import type { FfiLib } from "#bffi/runtime/error.ts";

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

/** A decoded wire value. Composites decode positionally and error
 * items decode into Error instances. */
export type WireValue =
  undefined | number | bigint | boolean | string | Uint8Array | WireValue[] | { fields: WireValue[] } | Error;

export class CallbackBudget {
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

const wireTextEncoder = new TextEncoder();

// Each writer owns its cursor and has exclusive access to its backing buffer.
class ByteWriter {
  bytes: Uint8Array<ArrayBuffer>;
  view: DataView<ArrayBuffer> | undefined;
  used = 0;

  constructor(
    backing: ArrayBuffer,
    private readonly ceiling: number = 0xffffffff,
    private readonly probe?: ScratchCounters,
  ) {
    this.bytes = new Uint8Array(backing);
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
      if (this.probe) this.probe.growths++;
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
    payload(out, wireTextEncoder.encode(value.message));
  } else if (typeof value === "string") {
    out.push(TAG_STR);
    payload(out, wireTextEncoder.encode(value));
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
  // A single scalar or bytes record can start with its exact size.
  if (values.length === 1) {
    const value = values[0];
    const size = initialSize(value);
    const out = new ByteWriter(new ArrayBuffer(size <= 0xffffffff ? size : 64));
    write(out, value);
    return out.finish();
  }
  const out = new ByteWriter(new ArrayBuffer(64));
  for (const value of values) write(out, value);
  return out.finish();
}

// Use the existing value tags and primitive writer, but charge one budget
// across argument roots. Unlike encodeArgs, zero arguments occupy zero bytes.
function writeCallbackArgs(args: readonly WireValue[], writer: (capacity: number) => ByteWriter): ByteWriter {
  const count = args.length;
  if (count > wireBounds.children) throw new RangeError("callback arguments");
  const budget = new CallbackBudget();
  function append(out: ByteWriter, value: WireValue, depth: number) {
    budget.node();
    if (value && typeof value === "object" && !(value instanceof Uint8Array) && !(value instanceof Error)) {
      const seq = Array.isArray(value);
      const children = seq ? value : value.fields;
      const n = children.length;
      budget.container(depth, n);
      out.push(seq ? TAG_SEQ : TAG_RECORD);
      word(out, n);
      for (let i = 0; i < n; i++) append(out, children[i], depth + 1);
    } else if (typeof value === "string" || value instanceof Error) {
      const text = typeof value === "string" ? value : value.message;
      if (Buffer.byteLength(text) > wireBounds.bytes - out.used - 5) throw new RangeError("callback bytes");
      out.push(typeof value === "string" ? TAG_STR : TAG_ERROR);
      payload(out, wireTextEncoder.encode(text));
    } else write(out, value);
  }
  let out: ByteWriter | undefined;
  for (const arg of args) {
    // Only inspect the first root as it arrives. The public encoder also
    // accepts arrays with a custom iterator.
    if (!out) {
      const size = count === 1 && arg instanceof Uint8Array ? 5 + arg.byteLength : 64;
      out = writer(size <= wireBounds.bytes ? size : 64);
    }
    append(out, arg, 0);
  }
  return out ?? writer(0);
}

export function encodeCallbackArgs(args: readonly WireValue[]): Uint8Array {
  return writeCallbackArgs(
    args,
    (capacity) => new ByteWriter(new ArrayBuffer(capacity), wireBounds.bytes),
  ).finish();
}

function initialSize(value: WireValue): number {
  if (typeof value === "number") return fitsI32(value) ? 5 : 9;
  if (typeof value === "bigint") return 9;
  if (typeof value === "boolean") return 2;
  if (value === undefined || value === null) return 1;
  if (value instanceof Uint8Array) return 5 + value.byteLength;
  return 64;
}

const MAX_FREE_BUFFERS = 4;
const MAX_BUFFER_BYTES = 16 * 1024;
const MAX_FREE_BYTES = 64 * 1024;

interface ScratchCounters {
  hits: number;
  misses: number;
  growths: number;
  allocations: number;
  allocatedBytes: number;
}

export class WireScratchPool {
  private readonly free: ArrayBuffer[] = [];
  private freeBytes = 0;
  private closed = false;
  private probe?: ScratchCounters;

  run<T>(args: readonly WireValue[], consume: (bytes: Uint8Array) => T): T {
    let out: ByteWriter | undefined;
    try {
      const encoded = writeCallbackArgs(args, (capacity) => {
        out = new ByteWriter(this.acquire(capacity), wireBounds.bytes, this.probe);
        return out;
      });
      const { bytes, used } = encoded;
      return consume(used === bytes.length ? bytes : bytes.subarray(0, used));
    } finally {
      // Only the final backing buffer can be returned. The writer and its
      // cursor, DataView and other call-local references stay with this call.
      if (out) this.release(out.bytes.buffer);
    }
  }

  /** Rent a fixed-size view for synchronous use. Consumers cannot retain it. */
  withBytes<T>(size: number, use: (bytes: Uint8Array<ArrayBuffer>) => T): T {
    const buffer = this.acquire(size);
    try {
      return use(new Uint8Array(buffer, 0, size));
    } finally {
      this.release(buffer);
    }
  }

  close(): void {
    this.closed = true;
    this.free.length = 0;
    this.freeBytes = 0;
  }

  observe() {
    const counters = (this.probe ??= { hits: 0, misses: 0, growths: 0, allocations: 0, allocatedBytes: 0 });
    return () => ({
      ...counters,
      freeCapacities: this.free.map((buffer) => buffer.byteLength),
      freeBytes: this.freeBytes,
      closed: this.closed,
    });
  }

  private acquire(capacity: number): ArrayBuffer {
    let best: ArrayBuffer | undefined;
    for (const buffer of this.free) {
      if (buffer.byteLength >= capacity && (!best || buffer.byteLength < best.byteLength)) {
        best = buffer;
        if (buffer.byteLength === capacity) break;
      }
    }
    if (!best) {
      const buffer = new ArrayBuffer(capacity);
      if (this.probe) {
        this.probe.misses++;
        this.probe.allocations++;
        this.probe.allocatedBytes += capacity;
      }
      return buffer;
    }
    const index = this.free.indexOf(best);
    const last = this.free.pop();
    if (last && index < this.free.length) this.free[index] = last;
    this.freeBytes -= best.byteLength;
    if (this.probe) this.probe.hits++;
    return best;
  }

  private release(buffer: ArrayBuffer): void {
    const capacity = buffer.byteLength;
    if (
      this.closed ||
      capacity === 0 ||
      capacity > MAX_BUFFER_BYTES ||
      this.free.length >= MAX_FREE_BUFFERS ||
      this.freeBytes + capacity > MAX_FREE_BYTES
    )
      return;
    this.free.push(buffer);
    this.freeBytes += capacity;
  }
}

const pools = new WeakMap<FfiLib, WireScratchPool>();

function poolFor(lib: FfiLib): WireScratchPool {
  let pool = pools.get(lib);
  if (!pool) {
    const created = new WireScratchPool();
    registerDisposer(lib, () => created.close());
    pools.set(lib, created);
    pool = created;
  }
  return pool;
}

/** Internal. The consumer uses the view synchronously and cannot retain it. */
export function withCallbackScratch<T>(
  lib: FfiLib,
  args: readonly WireValue[],
  consume: (bytes: Uint8Array) => T,
): T {
  return poolFor(lib).run(args, consume);
}

/** Internal probe. Count leases and writer growth separately from timing. */
export function observeCallbackScratch(lib: FfiLib) {
  return poolFor(lib).observe();
}
