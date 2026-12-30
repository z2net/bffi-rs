import { fullLimits, type FullContract } from "../codegen/full.ts";

type Type = FullContract["functions"][number]["result"];
type Declaration = FullContract["types"][number];
type Field = Extract<Declaration, { kind: "record" }>["fields"][number];
type Repr = Extract<Type, { kind: "scalar" }>["repr"];
type Integer = Extract<Type, { kind: "nonzero" }>["repr"];
type Plan = { size: number; write(view: DataView, offset: number): number };
type Rent = <T>(size: number, consume: (bytes: Uint8Array<ArrayBuffer>) => T) => T;

export interface FullFrameCopies {
  snapshots: number;
  snapshotBytes: number;
  writes: number;
  writeBytes: number;
}
type FrameDirection = "input" | "output";
type ValidateHandle = (ticket: unknown, target: string, path: string) => bigint;

const TAG = {
  unit: 0,
  i32: 1,
  i64: 2,
  f64: 3,
  bool: 4,
  utf8: 5,
  bytes: 6,
  record: 7,
  seq: 8,
  u64: 10,
  fixed: 12,
  tuple: 13,
  map: 14,
  set: 15,
  nonzero: 16,
  duration: 17,
  handle: 18,
} as const;
const U64_MAX = (1n << 64n) - 1n;
const NAN = 0x7ff8000000000000n;
const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const widths = {
  i8: Int8Array,
  i16: Int16Array,
  i32: Int32Array,
  i64: BigInt64Array,
  u8: Uint8Array,
  u16: Uint16Array,
  u32: Uint32Array,
  u64: BigUint64Array,
  f32: Float32Array,
  f64: Float64Array,
};
const limits = {
  i8: [-128, 127],
  i16: [-32768, 32767],
  i32: [-2147483648, 2147483647],
  u8: [0, 255],
  u16: [0, 65535],
  u32: [0, 4294967295],
} as const;
type Branded<N extends Integer, T> = T & { readonly __nonzero: N };
type Numeric<N extends Integer> = N extends "i64" | "u64" ? bigint : number;

function invalid(path: string, reason: string): never {
  throw Object.assign(new TypeError(`${path} ${reason}`), { path, reason });
}
function range(path: string, reason: string, limit?: number): never {
  throw Object.assign(new RangeError(`${path} ${reason}`), { path, reason, limit });
}
const at = (path: string, position: number) => `${path}[${position}]`;

type ScalarCheck = (value: unknown, path: string) => number | bigint | boolean;
function scalarCheck(repr: Repr): ScalarCheck {
  switch (repr) {
    case "bool":
      return (value, path) => (typeof value === "boolean" ? value : invalid(path, "expected boolean"));
    case "i64":
    case "u64": {
      const min = repr === "i64" ? -(1n << 63n) : 0n;
      const max = repr === "i64" ? (1n << 63n) - 1n : U64_MAX;
      return (value, path) => {
        if (typeof value !== "bigint") return invalid(path, "expected bigint");
        if (value < min || value > max) return range(path, "integer range");
        return value;
      };
    }
    case "f32":
    case "f64":
      return (value, path) => {
        if (typeof value !== "number") return invalid(path, "expected number");
        return repr === "f32" ? Math.fround(value) : value;
      };
    default: {
      const [min, max] = limits[repr];
      return (value, path) => {
        if (typeof value !== "number") return invalid(path, "expected number");
        if (!Number.isInteger(value) || value < min || value > max) return range(path, "integer range");
        return value === 0 ? 0 : value;
      };
    }
  }
}
const scalarChecks = Object.fromEntries(
  [...Object.keys(widths), "bool"].map((repr) => [repr, scalarCheck(repr as Repr)]),
) as Record<Repr, ScalarCheck>;
export function fullScalar(repr: Repr, value: unknown, path: string) {
  return scalarChecks[repr](value, path);
}
export function bindScalar(repr: Repr, path: string) {
  const check = scalarChecks[repr];
  return (value: unknown) => {
    const result = check(value, path);
    return typeof result === "boolean" ? Number(result) : result;
  };
}

function nonzero<N extends Integer>(repr: N, value: unknown, path: string): Branded<N, Numeric<N>> {
  const n = fullScalar(repr, value, path);
  if (n === 0 || n === 0n) return range(path, "expected nonzero integer");
  return n as Branded<N, Numeric<N>>;
}

export const fullValueTypes = Object.freeze({
  nonZeroI8: (value: number) => nonzero("i8", value, "$"),
  nonZeroI16: (value: number) => nonzero("i16", value, "$"),
  nonZeroI32: (value: number) => nonzero("i32", value, "$"),
  nonZeroI64: (value: bigint) => nonzero("i64", value, "$"),
  nonZeroU8: (value: number) => nonzero("u8", value, "$"),
  nonZeroU16: (value: number) => nonzero("u16", value, "$"),
  nonZeroU32: (value: number) => nonzero("u32", value, "$"),
  nonZeroU64: (value: bigint) => nonzero("u64", value, "$"),
});

class Budget {
  nodes = 0;
  bytes = 0;
  constructor(
    readonly maximum: number,
    readonly copies?: FullFrameCopies,
  ) {}
  node(path: string) {
    if (++this.nodes > fullLimits.wireNodes) range(path, "nodes", fullLimits.wireNodes);
  }
  charge(size: number, path: string) {
    if (size > this.maximum - this.bytes) range(path, "bytes", this.maximum);
    this.bytes += size;
  }
  container(size: number, depth: number, path: string) {
    if (depth >= fullLimits.depth) range(path, "depth", fullLimits.depth);
    if (size > fullLimits.children) range(path, "children", fullLimits.children);
    if (size > fullLimits.wireNodes - this.nodes) range(path, "nodes", fullLimits.wireNodes);
  }
}

function storage(view: ArrayBufferView, path: string) {
  if (!(view.buffer instanceof ArrayBuffer) || view.buffer.resizable || view.buffer.detached)
    invalid(path, "expected fixed, attached ArrayBuffer");
}
function sizedArray(count: number) {
  const values: unknown[] = [];
  values.length = count;
  return values;
}
function dense(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) return invalid(path, "expected array");
  return value;
}
function item(value: ArrayLike<unknown>, index: number, path: string): unknown {
  if (!Object.hasOwn(value, index)) return invalid(at(path, index), "missing array element");
  return value[index];
}
function dictionary(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(path, "expected object");
  return value as Record<string, unknown>;
}
function compare(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const a = left[i];
    const b = right[i];
    if (a === b) continue;
    if (a === undefined || b === undefined) throw new TypeError("truncated key");
    return a - b;
  }
  return left.length - right.length;
}

function atom(tag: number, payload: number, write?: (view: DataView, offset: number) => void): Plan {
  return {
    size: 1 + payload,
    write(view, offset) {
      view.setUint8(offset++, tag);
      write?.(view, offset);
      return offset + payload;
    },
  };
}
function block(tag: number, bytes: Uint8Array, copies?: FullFrameCopies): Plan {
  return atom(tag, 4 + bytes.length, (view, offset) => {
    view.setUint32(offset, bytes.length, true);
    new Uint8Array(view.buffer, view.byteOffset + offset + 4, bytes.length).set(bytes);
    if (copies && bytes.length) {
      copies.writes++;
      copies.writeBytes += bytes.length;
    }
  });
}
function container(tag: number, count: number, children: readonly Plan[]): Plan {
  return {
    size: 5 + children.reduce((size, child) => size + child.size, 0),
    write(view, offset) {
      view.setUint8(offset++, tag);
      view.setUint32(offset, count, true);
      offset += 4;
      for (const child of children) offset = child.write(view, offset);
      return offset;
    },
  };
}
function writePlan(plan: Plan, bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (plan.write(view, 0) !== bytes.length) throw new RangeError("Invalid frame size");
}

function materialize(plan: Plan): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(plan.size);
  writePlan(plan, bytes);
  return bytes;
}

function withPlan<T>(plan: Plan, rent: Rent, consume: (bytes: Uint8Array<ArrayBuffer>) => T): T {
  return rent(plan.size, (bytes) => {
    writePlan(plan, bytes);
    return consume(bytes);
  });
}

function scalarPlan(repr: Repr, input: unknown, path: string): Plan {
  const value = fullScalar(repr, input, path);
  switch (repr) {
    case "i64":
      return atom(TAG.i64, 8, (v, p) => v.setBigInt64(p, value as bigint, true));
    case "u64":
      return atom(TAG.u64, 8, (v, p) => v.setBigUint64(p, value as bigint, true));
    case "bool":
      return atom(TAG.bool, 1, (v, p) => v.setUint8(p, value ? 1 : 0));
    case "f32":
    case "f64":
    case "u32":
      return atom(TAG.f64, 8, (v, p) => {
        if (Number.isNaN(value)) v.setBigUint64(p, NAN, true);
        else v.setFloat64(p, value as number, true);
      });
    default:
      return atom(TAG.i32, 4, (v, p) => v.setInt32(p, value as number, true));
  }
}

class Reader {
  offset = 0;
  readonly view: DataView;
  constructor(
    readonly bytes: Uint8Array,
    readonly budget: Budget,
    readonly baseDepth = 0,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  take(size: number, path: string) {
    if (size > this.bytes.length - this.offset) return invalid(path, "truncated frame");
    const start = this.offset;
    this.offset += size;
    return start;
  }
  peek() {
    return this.bytes[this.offset];
  }
  byte(path: string) {
    return this.view.getUint8(this.take(1, path));
  }
  u32(path: string) {
    return this.view.getUint32(this.take(4, path), true);
  }
  tag(expected: number, path: string) {
    this.budget.node(path);
    if (this.byte(path) !== expected) invalid(path, "unexpected tag");
  }
  count(tag: number, depth: number, path: string, stride = 1) {
    this.tag(tag, path);
    const count = this.u32(path);
    this.budget.container(count * stride, depth + this.baseDepth, path);
    if (count * stride > this.bytes.length - this.offset) invalid(path, "truncated container");
    return count;
  }
  block(tag: number, path: string): Uint8Array {
    this.tag(tag, path);
    const count = this.u32(path);
    const start = this.take(count, path);
    return this.bytes.subarray(start, start + count);
  }
  text(path: string) {
    const bytes = this.block(TAG.utf8, path);
    try {
      return text.decode(bytes);
    } catch {
      return invalid(path, "invalid UTF-8");
    }
  }
  done(path: string) {
    if (this.offset !== this.bytes.length) invalid(path, "trailing frame bytes");
  }
}

function orderedKey(reader: Reader, start: number, previous: Uint8Array | undefined, path: string) {
  const bytes = reader.bytes.subarray(start, reader.offset);
  if (previous && compare(previous, bytes) >= 0) return invalid(path, "unordered or duplicate key");
  return bytes;
}

function canonicalFloat(view: DataView, offset: number, repr: "u32" | "f32" | "f64", path: string) {
  const value = view.getFloat64(offset, true);
  const canonical = fullScalar(repr, value, path);
  if (Number.isNaN(value) ? view.getBigUint64(offset, true) !== NAN : !Object.is(value, canonical))
    return invalid(path, "noncanonical scalar");
  return value;
}
function readScalar(r: Reader, repr: Repr, path: string) {
  switch (repr) {
    case "i64":
      r.tag(TAG.i64, path);
      return r.view.getBigInt64(r.take(8, path), true);
    case "u64":
      r.tag(TAG.u64, path);
      return r.view.getBigUint64(r.take(8, path), true);
    case "bool": {
      r.tag(TAG.bool, path);
      const value = r.byte(path);
      if (value > 1) return invalid(path, "invalid bool");
      return value === 1;
    }
    case "f32":
    case "f64":
    case "u32": {
      r.tag(TAG.f64, path);
      const offset = r.take(8, path);
      return canonicalFloat(r.view, offset, repr, path);
    }
    default:
      r.tag(TAG.i32, path);
      return fullScalar(repr, r.view.getInt32(r.take(4, path), true), path);
  }
}

function textPlan(value: unknown, path: string, budget: Budget, cstring = false) {
  if (typeof value !== "string" || !value.isWellFormed()) return invalid(path, "expected well-formed string");
  if (cstring && value.includes("\0")) return invalid(path, "interior NUL");
  let size = 0;
  for (const character of value) {
    const cp = character.charCodeAt(0);
    size += cp < 0x80 ? 1 : cp < 0x800 ? 2 : character.length === 1 ? 3 : 4;
  }
  budget.charge(5 + size, path);
  return atom(TAG.utf8, 4 + size, (view, offset) => {
    view.setUint32(offset, size, true);
    utf8.encodeInto(value, new Uint8Array(view.buffer, view.byteOffset + offset + 4, size));
    if (budget.copies && size) {
      budget.copies.writes++;
      budget.copies.writeBytes += size;
    }
  });
}

function snapshotBytes(value: unknown, path: string, b: Budget) {
  if (!(value instanceof Uint8Array)) return invalid(path, "expected Uint8Array");
  storage(value, path);
  b.charge(5 + value.length, path);
  const snapshot = new Uint8Array(value);
  if (b.copies && snapshot.length) {
    b.copies.snapshots++;
    b.copies.snapshotBytes += snapshot.length;
  }
  return snapshot;
}

export function fullValueCodec(contract: Pick<FullContract, "types">, validateHandle?: ValidateHandle) {
  const definitions = new Map(contract.types.map((type) => [type.id, type]));
  const definition = (type: Extract<Type, { kind: "ref" }>, path: string) => {
    const row = definitions.get(type.id);
    if (!row || row.kind === "error") return invalid(path, "unknown value declaration");
    return row;
  };

  function writeFields(
    fields: readonly Field[],
    input: Record<string, unknown>,
    path: string,
    b: Budget,
    depth: number,
  ) {
    return fields.map((field) => {
      const key = path + "." + field.name;
      const value = Object.hasOwn(input, field.name) ? input[field.name] : undefined;
      return plan(
        field.type,
        value === undefined && field.type.kind === "option" ? null : value,
        key,
        b,
        depth,
      );
    });
  }

  function structuralPlan(value: unknown, path: string, budget: Budget, depth: number): Plan {
    if (value === undefined || value === null) return plan({ kind: "unit" }, undefined, path, budget, depth);
    if (typeof value === "boolean") return plan({ kind: "scalar", repr: "bool" }, value, path, budget, depth);
    if (typeof value === "bigint")
      return plan({ kind: "scalar", repr: value < 0n ? "i64" : "u64" }, value, path, budget, depth);
    if (typeof value === "number") {
      const repr =
        Number.isInteger(value) && !Object.is(value, -0) && value >= -2147483648 && value <= 2147483647
          ? "i32"
          : "f64";
      return plan({ kind: "scalar", repr }, value, path, budget, depth);
    }
    if (typeof value === "string") return plan({ kind: "utf8" }, value, path, budget, depth);
    if (value instanceof Uint8Array) return plan({ kind: "bytes" }, value, path, budget, depth);
    const sequence = Array.isArray(value);
    const fields = sequence ? value : dictionary(value, path).fields;
    const items = dense(fields, path);
    budget.node(path);
    budget.container(items.length, depth, path);
    budget.charge(5, path);
    return container(
      sequence ? TAG.seq : TAG.record,
      items.length,
      Array.from({ length: items.length }, (_, index) =>
        structuralPlan(item(items, index, path), at(path, index), budget, depth + 1),
      ),
    );
  }

  function readStructural(reader: Reader, path: string, depth: number): unknown {
    const tag = reader.peek();
    switch (tag) {
      case TAG.unit:
        return read({ kind: "unit" }, reader, path, depth);
      case TAG.bool:
        return read({ kind: "scalar", repr: "bool" }, reader, path, depth);
      case TAG.i32:
        return read({ kind: "scalar", repr: "i32" }, reader, path, depth);
      case TAG.i64:
        return read({ kind: "scalar", repr: "i64" }, reader, path, depth);
      case TAG.u64:
        return read({ kind: "scalar", repr: "u64" }, reader, path, depth);
      case TAG.f64:
        return read({ kind: "scalar", repr: "f64" }, reader, path, depth);
      case TAG.utf8:
        return read({ kind: "utf8" }, reader, path, depth);
      case TAG.bytes:
        return read({ kind: "bytes" }, reader, path, depth);
      case TAG.record:
      case TAG.seq: {
        const count = reader.count(tag, depth, path);
        const fields = Array.from({ length: count }, (_, index) =>
          readStructural(reader, at(path, index), depth + 1),
        );
        return tag === TAG.record ? { fields } : fields;
      }
      default:
        return invalid(path, "invalid structural Wire value");
    }
  }

  function plan(
    type: Type,
    value: unknown,
    path: string,
    b: Budget,
    depth: number,
    cstring = false,
    handle = false,
  ): Plan {
    if (type.kind === "wire") return structuralPlan(value, path, b, depth);
    if (type.kind === "option" && value !== null) return plan(type.item, value, path, b, depth, cstring);
    b.node(path);
    switch (type.kind) {
      case "unit":
        if (value !== undefined) return invalid(path, "expected unit");
        b.charge(1, path);
        return atom(TAG.unit, 0);
      case "option":
        b.charge(1, path);
        return atom(TAG.unit, 0);
      case "scalar": {
        const result = scalarPlan(type.repr, value, path);
        b.charge(result.size, path);
        return result;
      }
      case "nonzero": {
        b.charge(1, path);
        b.node(path);
        const child = scalarPlan(type.repr, nonzero(type.repr, value, path), path);
        b.charge(child.size, path);
        return atom(TAG.nonzero, child.size, (view, offset) => {
          child.write(view, offset);
        });
      }
      case "utf8":
        return textPlan(value, path, b, cstring);
      case "bytes": {
        return block(TAG.bytes, snapshotBytes(value, path, b), b.copies);
      }
      case "duration": {
        const fields = dictionary(value, path);
        const secs = fullScalar("u64", fields.secs, path + ".secs") as bigint;
        const nanos = fullScalar("u32", fields.nanos, path + ".nanos") as number;
        if (nanos >= 1e9) return range(path + ".nanos", "nanosecond range", 999999999);
        b.charge(13, path);
        return atom(TAG.duration, 12, (view, offset) => {
          view.setBigUint64(offset, secs, true);
          view.setUint32(offset + 8, nanos, true);
        });
      }
      case "ref": {
        const row = definition(type, path);
        if (row.kind === "record") {
          const input = dictionary(value, path);
          b.container(row.fields.length, depth, path);
          b.charge(5, path);
          return container(TAG.record, row.fields.length, writeFields(row.fields, input, path, b, depth + 1));
        }
        const payload = row.variants.some((variant) => variant.fields.length);
        const input = payload ? dictionary(value, path) : undefined;
        const variant = row.variants.find((candidate) => candidate.name === (input ? input.kind : value));
        if (!variant) return invalid(path + (payload ? ".kind" : ""), "unknown enum variant");
        if (!input) return textPlan(variant.name, path, b);
        const count = variant.fields.length + 1;
        b.container(count, depth, path);
        b.charge(5, path);
        b.node(path + ".kind");
        return container(TAG.record, count, [
          textPlan(variant.name, path + ".kind", b),
          ...writeFields(variant.fields, input, path, b, depth + 1),
        ]);
      }
      case "seq":
      case "tuple":
      case "fixed": {
        const typed =
          type.kind === "fixed" && type.item.kind === "scalar" && type.item.repr !== "bool"
            ? widths[type.item.repr]
            : undefined;
        let list: ArrayLike<unknown>;
        if (typed) {
          if (!ArrayBuffer.isView(value) || Object.getPrototypeOf(value) !== typed.prototype)
            return invalid(path, "wrong fixed array type");
          storage(value, path);
          list = value as Uint8Array;
        } else {
          list = dense(value, path);
        }
        const count = list.length;
        if (
          (type.kind === "fixed" && count !== type.n) ||
          (type.kind === "tuple" && count !== type.items.length)
        )
          return invalid(path, "wrong container length");
        b.container(count, depth, path);
        b.charge(5, path);
        const children: Plan[] = [];
        if (type.kind === "tuple") {
          let i = 0;
          for (const child of type.items) {
            children.push(plan(child, item(list, i, path), at(path, i), b, depth + 1));
            i++;
          }
        } else
          for (let i = 0; i < count; i++) {
            children.push(plan(type.item, typed ? list[i] : item(list, i, path), at(path, i), b, depth + 1));
          }
        return container(TAG[type.kind], count, children);
      }
      case "map":
      case "set": {
        const map = type.kind === "map" && value instanceof Map ? value : undefined;
        const set = type.kind === "set" && value instanceof Set ? value : undefined;
        const collection = map ?? set;
        if (!collection) return invalid(path, type.kind === "map" ? "expected Map" : "expected Set");
        const expected = collection.size;
        b.container(expected * (map ? 2 : 1), depth, path);
        b.charge(5, path);
        const entries: { key: Uint8Array; plans: Plan[] }[] = [];
        const keys = map ? Map.prototype.entries.call(map) : Set.prototype.values.call(set);
        for (const entry of keys) {
          const i = entries.length;
          if (i >= expected) return invalid(path, "mutated collection");
          const key = plan(
            type.kind === "map" ? type.key : type.item,
            map ? entry[0] : entry,
            at(path, i) + ".key",
            b,
            depth + 1,
          );
          b.charge(key.size, at(path, i) + ".key");
          const keyBytes = materialize(key);
          const plans: Plan[] = [
            {
              size: key.size,
              write(view, offset) {
                new Uint8Array(view.buffer, view.byteOffset + offset, key.size).set(keyBytes);
                if (b.copies) {
                  b.copies.writes++;
                  b.copies.writeBytes += key.size;
                }
                return offset + key.size;
              },
            },
          ];
          if (type.kind === "map")
            plans.push(plan(type.value, entry[1], at(path, i) + ".value", b, depth + 1));
          entries.push({ key: keyBytes, plans });
        }
        if (entries.length !== expected) return invalid(path, "mutated collection");
        entries.sort((left, right) => compare(left.key, right.key));
        let previous: Uint8Array | undefined;
        let index = 0;
        for (const entry of entries) {
          if (previous && compare(previous, entry.key) >= 0) invalid(at(path, index), "duplicate key");
          previous = entry.key;
          index++;
        }
        return container(
          TAG[type.kind],
          expected,
          entries.flatMap((entry) => entry.plans),
        );
      }
      case "handle": {
        if (!handle || type.resource !== "callback" || !validateHandle)
          return invalid(path, "unexpected handle");
        const raw = fullScalar("u64", validateHandle(value, type.targetId, path), path) as bigint;
        if (raw === 0n) return invalid(path, "null handle");
        b.charge(9, path);
        return atom(TAG.handle, 8, (view, offset) => view.setBigUint64(offset, raw, true));
      }
      default:
        return invalid(path, "unsupported value type");
    }
  }

  function readFields(fields: readonly Field[], r: Reader, path: string, depth: number) {
    const result: Record<string, unknown> = {};
    for (const field of fields) result[field.name] = read(field.type, r, path + "." + field.name, depth);
    return result;
  }

  function read(type: Type, r: Reader, path: string, depth: number): unknown {
    if (type.kind === "wire") return readStructural(r, path, depth);
    switch (type.kind) {
      case "option":
        if (r.peek() !== TAG.unit) return read(type.item, r, path, depth);
        r.tag(TAG.unit, path);
        return null;
      case "unit":
        r.tag(TAG.unit, path);
        return undefined;
      case "scalar":
        return readScalar(r, type.repr, path);
      case "nonzero":
        r.tag(TAG.nonzero, path);
        return nonzero(type.repr, readScalar(r, type.repr, path), path);
      case "utf8":
        return r.text(path);
      case "bytes":
        return r.block(TAG.bytes, path);
      case "duration": {
        r.tag(TAG.duration, path);
        const secs = r.view.getBigUint64(r.take(8, path), true);
        const nanos = r.u32(path);
        if (nanos >= 1e9) return range(path + ".nanos", "nanosecond range", 999999999);
        return { secs, nanos };
      }
      case "ref": {
        const row = definition(type, path);
        if (row.kind === "record") {
          if (r.count(TAG.record, depth, path) !== row.fields.length)
            return invalid(path, "wrong field count");
          return readFields(row.fields, r, path, depth + 1);
        }
        const payload = row.variants.some((variant) => variant.fields.length);
        const count = payload ? r.count(TAG.record, depth, path) : 0;
        if (payload && count === 0) return invalid(path, "missing enum discriminator");
        const kind = r.text(payload ? path + ".kind" : path);
        const variant = row.variants.find((entry) => entry.name === kind);
        if (!variant || (payload && count !== variant.fields.length + 1))
          return invalid(path, "invalid enum variant");
        return payload ? { kind, ...readFields(variant.fields, r, path, depth + 1) } : kind;
      }
      case "tuple":
      case "seq":
      case "fixed": {
        const count = r.count(TAG[type.kind], depth, path);
        if (
          (type.kind === "fixed" && count !== type.n) ||
          (type.kind === "tuple" && count !== type.items.length)
        )
          return invalid(path, "wrong container length");
        const typed =
          type.kind === "fixed" && type.item.kind === "scalar" && type.item.repr !== "bool"
            ? widths[type.item.repr]
            : undefined;
        if (type.kind === "tuple") {
          const tuple = sizedArray(count);
          let i = 0;
          for (const child of type.items) {
            tuple[i] = read(child, r, at(path, i), depth + 1);
            i++;
          }
          return tuple;
        }
        const result: { [index: number]: unknown } = typed ? new typed(count) : sizedArray(count);
        for (let i = 0; i < count; i++) {
          result[i] = read(type.item, r, at(path, i), depth + 1);
        }
        return result;
      }
      case "map":
      case "set": {
        const count = r.count(TAG[type.kind], depth, path, type.kind === "map" ? 2 : 1);
        let previous: Uint8Array | undefined;
        if (type.kind === "map") {
          const map = new Map<unknown, unknown>();
          for (let i = 0; i < count; i++) {
            const keyPath = at(path, i) + ".key";
            const start = r.offset;
            const key = read(type.key, r, keyPath, depth + 1);
            previous = orderedKey(r, start, previous, keyPath);
            map.set(key, read(type.value, r, at(path, i) + ".value", depth + 1));
          }
          return map;
        }
        const set = new Set<unknown>();
        for (let i = 0; i < count; i++) {
          const keyPath = at(path, i) + ".key";
          const start = r.offset;
          const key = read(type.item, r, keyPath, depth + 1);
          previous = orderedKey(r, start, previous, keyPath);
          set.add(key);
        }
        return set;
      }
      default:
        return invalid(path, "unexpected value type");
    }
  }

  // Accept the readonly parameter rows held in the verified projection.
  type Params = FullContract["functions"][number]["params"];
  const emptyRecord = container(TAG.record, 0, []);
  function argumentsPlan(params: Params, values: unknown, path: string, budget: Budget, depth: number) {
    const items = dense(values, path);
    if (items.length !== params.length) return invalid(path, "wrong argument count");
    budget.node(path);
    budget.container(params.length, depth, path);
    budget.charge(5, path);
    return container(
      TAG.record,
      params.length,
      params.map((param, i) =>
        plan(
          param.type,
          item(items, i, path),
          at(path, i),
          budget,
          depth + 1,
          param.access === "borrow-call" || param.access === "copy-before-return",
          true,
        ),
      ),
    );
  }

  function batchPlan(params: Params, values: readonly unknown[], copies?: FullFrameCopies) {
    const path = "$.batch";
    const rows = dense(values, path);
    const count = rows.length;
    if (count < 1 || count > 32) return range(path, "batch length", 32);
    const budget = new Budget(1 << 20, copies);
    budget.node(path);
    budget.container(count, 0, path);
    budget.charge(5, path);
    const plans: Plan[] = [];
    for (let i = 0; i < count; i++)
      plans.push(argumentsPlan(params, item(rows, i, path), at(path, i), budget, 1));
    return container(TAG.seq, count, plans);
  }

  return {
    encode(type: Type, value: unknown, direction: FrameDirection = "output") {
      return materialize(
        plan(type, value, direction === "input" ? "$.args" : "$.result", new Budget(fullLimits.wireBytes), 0),
      );
    },
    decode(type: Type, bytes: Uint8Array, parent?: Reader) {
      if (
        !parent &&
        type.kind === "scalar" &&
        type.repr === "u32" &&
        bytes.length === 9 &&
        bytes[0] === TAG.f64
      )
        return canonicalFloat(new DataView(bytes.buffer, bytes.byteOffset, 9), 1, type.repr, "$.result");
      const budget = parent?.budget ?? new Budget(fullLimits.wireBytes);
      if (!parent) budget.charge(bytes.length, "$.result");
      const r = new Reader(bytes, budget, parent ? 1 : 0);
      const value = read(type, r, "$.result", 0);
      r.done("$.result");
      return value;
    },
    arguments(params: Params, values: readonly unknown[]) {
      return materialize(argumentsPlan(params, values, "$.args", new Budget(fullLimits.wireBytes), 0));
    },
    withArguments<T>(
      params: Params,
      values: readonly unknown[],
      rent: Rent,
      use: (bytes: Uint8Array<ArrayBuffer>) => T,
      copies?: FullFrameCopies,
    ) {
      if (params.length === 0 && dense(values, "$.args").length === 0)
        return withPlan(emptyRecord, rent, use);
      const budget = new Budget(fullLimits.wireBytes, copies);
      if (params.length === 1 && params[0]?.type.kind === "bytes") {
        const path = "$.args";
        const items = dense(values, path);
        if (items.length !== 1) return invalid(path, "wrong argument count");
        budget.node(path);
        budget.container(1, 0, path);
        budget.charge(5, path);
        const value = item(items, 0, path);
        budget.node("$.args[0]");
        const bytes = snapshotBytes(value, "$.args[0]", budget);
        return rent(10 + bytes.length, (frame) => {
          if (frame.length !== 10 + bytes.length) throw new RangeError("Invalid frame size");
          const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
          view.setUint8(0, TAG.record);
          view.setUint32(1, 1, true);
          view.setUint8(5, TAG.bytes);
          view.setUint32(6, bytes.length, true);
          frame.set(bytes, 10);
          if (copies && bytes.length) {
            copies.writes++;
            copies.writeBytes += bytes.length;
          }
          return use(frame);
        });
      }
      return withPlan(argumentsPlan(params, values, "$.args", budget, 0), rent, use);
    },
    batch(params: Params, values: readonly unknown[]) {
      return materialize(batchPlan(params, values));
    },
    withBatch<T>(
      params: Params,
      values: readonly unknown[],
      rent: Rent,
      use: (bytes: Uint8Array<ArrayBuffer>) => T,
      copies?: FullFrameCopies,
    ) {
      return withPlan(batchPlan(params, values, copies), rent, use);
    },
    reader(bytes: Uint8Array, maximum: number, parent?: Reader) {
      if (bytes.length > maximum) return range("$", "bytes", maximum);
      const budget = parent?.budget ?? new Budget(maximum);
      if (!parent) budget.charge(bytes.length, "$");
      return new Reader(bytes, budget, parent ? 1 : 0);
    },
    readFields,
  };
}

export { TAG as fullWireTags };
