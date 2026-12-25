/** Typed values. Caller and callee charge one budget per direction. */
import type { SyncContract } from "#bffi/codegen/runtime-v2.ts";
import type { WireV2 } from "#bffi/codegen/schema-v2.ts";
import { NativeErrorV2 } from "./native-error-v2.ts";
import {
  wireBounds as bounds,
  TAG_UNIT,
  TAG_I32,
  TAG_F64,
  TAG_I64,
  TAG_U64,
  TAG_BOOL,
  TAG_STR,
  TAG_BYTES,
  TAG_RECORD,
  TAG_SEQ,
} from "./wire.ts";

type Scalar = Extract<WireV2, { kind: "scalar" }>["repr"];
type Fn = SyncContract["functions"][number];

export const maxResponse = bounds.bytes;
type Limits = Record<keyof typeof bounds, number>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bad(path: string, code = 19): never {
  throw Object.assign(new RangeError("invalid typed value at " + path), { code, path });
}
function scalar(repr: Scalar, x: unknown, p: string) {
  if (repr === "bool") return typeof x === "boolean" ? x : bad(p);
  if (repr === "u64" || repr === "i64") {
    if (typeof x !== "bigint" || (repr === "i64" ? BigInt.asIntN(64, x) : BigInt.asUintN(64, x)) !== x)
      bad(p, 8);
    return x;
  }
  if (typeof x !== "number") bad(p, 8);
  if (repr === "f64") return x;
  if (repr === "f32") return Math.fround(x);
  const unsigned = repr.startsWith("u"),
    size = 2 ** (Number(repr.slice(1)) - (unsigned ? 0 : 1));
  if (!Number.isInteger(x) || x < (unsigned ? 0 : -size) || x >= size) bad(p, 8);
  return x === 0 ? 0 : x;
}
function utf8Length(value: unknown, p: string, cstring = false) {
  if (typeof value !== "string" || !value.isWellFormed() || (cstring && value.includes("\0"))) bad(p, 7);
  return Buffer.byteLength(value) + Number(cstring);
}

export class Budget {
  private bytes = 0;
  private nodes = 0;
  constructor(
    readonly family: string,
    private readonly limits: Limits = bounds,
    private readonly stage: "sync.call" | "async.attach" | "wire.decode" = "sync.call",
  ) {}
  check(reason: keyof Limits, n: number, path: string) {
    const limit = this.limits[reason];
    if (n > limit)
      throw new NativeErrorV2(
        this.family,
        18,
        this.stage,
        "resource",
        "ResourceLimit",
        "ResourceLimit",
        undefined,
        undefined,
        undefined,
        { reason, path, limit: BigInt(limit), observed: BigInt(n) },
      );
  }
  charge(n: number, p: string) {
    this.check("bytes", (this.bytes += n), p);
  }
  node(p: string) {
    this.check("nodes", ++this.nodes, p);
  }
  enter(depth: number, n: number, p: string) {
    this.check("depth", depth, p);
    this.check("children", n, p);
    this.check("nodes", this.nodes + n, p);
  }
}

type Decl = SyncContract["types"][number];
type Tables = ReadonlyMap<string, Decl>;
function variant(t: Exclude<Decl, { kind: "record" }>, name: unknown, p: string) {
  return t.variants.find((v) => v.id === name) ?? bad(p);
}
function itemType(t: WireV2) {
  return t.kind === "option" ? t.item : t;
}

class Writer {
  private bytes = new Uint8Array(0);
  private at = 0;
  constructor(
    private budget: Budget,
    private types: Tables,
  ) {}
  private space(n: number, p: string) {
    this.budget.charge(n, p);
    const start = this.at;
    this.at += n;
    if (this.at > this.bytes.length) {
      const next = new Uint8Array(Math.min(maxResponse, Math.max(32, this.at, this.bytes.length * 2)));
      next.set(this.bytes);
      this.bytes = next;
    }
    return new DataView(this.bytes.buffer, start, n);
  }
  private tag(t: number, p: string) {
    this.space(1, p).setUint8(0, t);
  }
  private header(t: number, n: number, p: string) {
    this.tag(t, p);
    this.space(4, p).setUint32(0, n, true);
  }
  private text(v: unknown, p: string) {
    const n = utf8Length(v, p);
    this.header(TAG_STR, n, p);
    const d = this.space(n, p);
    encoder.encodeInto(v as string, new Uint8Array(d.buffer, d.byteOffset, n));
  }
  write(t: WireV2, v: unknown, p: string, depth = 0): void {
    this.budget.node(p);
    if (t.kind === "option" && v === null) return this.tag(TAG_UNIT, p);
    t = itemType(t);
    if (t.kind === "scalar") {
      const x = scalar(t.repr, v, p);
      if (typeof x === "boolean") {
        this.tag(TAG_BOOL, p);
        this.tag(Number(x), p);
        return;
      }
      if (typeof x === "bigint") {
        this.tag(t.repr === "i64" ? TAG_I64 : TAG_U64, p);
        this.space(8, p).setBigUint64(0, x, true);
        return;
      }
      if (t.repr === "u32" || t.repr.startsWith("f")) {
        this.tag(TAG_F64, p);
        const d = this.space(8, p);
        if (Number.isNaN(x)) d.setBigUint64(0, 0x7ff8000000000000n, true);
        else d.setFloat64(0, x, true);
      } else {
        this.tag(TAG_I32, p);
        this.space(4, p).setInt32(0, x, true);
      }
      return;
    }
    if (t.kind === "utf8") return this.text(v, p);
    if (t.kind === "bytes") {
      if (!(v instanceof Uint8Array)) bad(p);
      this.header(TAG_BYTES, v.byteLength, p);
      const d = this.space(v.byteLength, p);
      new Uint8Array(d.buffer, d.byteOffset, d.byteLength).set(v);
      return;
    }
    if (t.kind === "seq") {
      if (!Array.isArray(v)) bad(p);
      const n = v.length;
      this.budget.enter(depth + 1, n, p);
      this.header(TAG_SEQ, n, p);
      for (let i = 0; i < n; i++) this.write(t.item, v[i], p + "[" + i + "]", depth + 1);
      return;
    }
    if (t.kind !== "ref") bad(p);
    const def = this.types.get(t.id) ?? bad(p);
    if (def.kind === "enum" && def.variants.every((x) => !x.fields.length)) {
      this.text(variant(def, v, p).id, p);
      return;
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) bad(p);
    const selected = def.kind === "record" ? def : variant(def, Reflect.get(v, "kind"), p);
    const count = selected.fields.length + Number(def.kind !== "record");
    this.budget.enter(depth + 1, count, p);
    this.header(TAG_RECORD, count, p);
    if (def.kind !== "record") {
      this.budget.node(p);
      this.text(selected.id, p);
    }
    for (const f of selected.fields) this.write(f.type, Reflect.get(v, f.id), p + "." + f.id, depth + 1);
  }
  done() {
    return this.bytes.subarray(0, this.at);
  }
}

class Reader {
  consumed() {
    return this.at;
  }
  private at = 0;
  constructor(
    private budget: Budget,
    private types: Tables,
    private bytes: Uint8Array,
  ) {}
  private take(n: number, p: string) {
    const i = this.at;
    if (n > this.bytes.length - i) bad(p);
    this.at += n;
    return new DataView(this.bytes.buffer, this.bytes.byteOffset + i, n);
  }
  private tag(n: number, p: string) {
    if (this.take(1, p).getUint8(0) !== n) bad(p);
  }
  private length(p: string) {
    return this.take(4, p).getUint32(0, true);
  }
  private block(p: string) {
    const d = this.take(this.length(p), p);
    return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  }
  private text(p: string) {
    this.tag(TAG_STR, p);
    return decode(this.block(p), p);
  }
  read(t: WireV2, p: string, depth = 0): unknown {
    this.budget.node(p);
    if (t.kind === "unit") {
      this.tag(TAG_UNIT, p);
      return undefined;
    }
    if (t.kind === "option" && this.bytes[this.at] === TAG_UNIT) {
      this.at++;
      return null;
    }
    t = itemType(t);
    if (t.kind === "scalar") {
      const k = t.repr;
      if (k === "bool") {
        this.tag(TAG_BOOL, p);
        const n = this.take(1, p).getUint8(0);
        return n <= 1 ? !!n : bad(p);
      }
      if (k === "i64") {
        this.tag(TAG_I64, p);
        return this.take(8, p).getBigInt64(0, true);
      }
      if (k === "u64") {
        this.tag(TAG_U64, p);
        return this.take(8, p).getBigUint64(0, true);
      }
      if (k === "u32" || k === "f32" || k === "f64") {
        this.tag(TAG_F64, p);
        const d = this.take(8, p),
          x = d.getFloat64(0, true);
        if (
          (Number.isNaN(x) && d.getBigUint64(0, true) !== 0x7ff8000000000000n) ||
          !Object.is(scalar(k, x, p), x)
        )
          bad(p);
        return x;
      }
      this.tag(TAG_I32, p);
      return scalar(k, this.take(4, p).getInt32(0, true), p);
    }
    if (t.kind === "utf8") return this.text(p);
    if (t.kind === "bytes") {
      this.tag(TAG_BYTES, p);
      return this.block(p).slice();
    }
    if (t.kind === "seq") {
      this.tag(TAG_SEQ, p);
      const n = this.length(p);
      this.budget.enter(depth + 1, n, p);
      if (n > this.bytes.length - this.at) bad(p);
      const a: unknown[] = [];
      for (let i = 0; i < n; i++) a.push(this.read(t.item, p + "[" + i + "]", depth + 1));
      return a;
    }
    if (t.kind !== "ref") bad(p);
    const def = this.types.get(t.id) ?? bad(p);
    if (def.kind === "enum" && def.variants.every((v) => !v.fields.length))
      return variant(def, this.text(p), p).id;
    this.tag(TAG_RECORD, p);
    const n = this.length(p);
    this.budget.enter(depth + 1, n, p);
    if (def.kind !== "record") this.budget.node(p);
    const selected = def.kind === "record" ? def : variant(def, this.text(p), p);
    if (n !== selected.fields.length + Number(def.kind !== "record")) bad(p);
    const result: Record<string, unknown> = def.kind === "record" ? {} : { kind: selected.id };
    for (const f of selected.fields)
      Object.defineProperty(result, f.id, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: this.read(f.type, p + "." + f.id, depth + 1),
      });
    return result;
  }
  done() {
    if (this.at !== this.bytes.length) bad("$.result");
  }
}
function decode(b: Uint8Array, p: string) {
  try {
    return decoder.decode(b);
  } catch {
    return bad(p, 7);
  }
}

/** Account for the E1 envelope, payload record and optional outer chunk. */
export function readPayload(
  m: SyncContract,
  bytes: Uint8Array,
  fields: readonly { id: string; type: WireV2 }[],
  chunk: boolean,
  budget = new Budget(m.moduleId, bounds, "wire.decode"),
) {
  for (let i = 0; i < 14; i++) budget.node("$.error");
  const reader = new Reader(budget, new Map(m.types.map((d) => [d.id, d])), bytes);
  const payload = fields.map((f) => reader.read(f.type, "$.error.payload." + f.id, 2 + Number(chunk)));
  return { payload, consumed: reader.consumed() };
}
export function typedCodec(m: SyncContract) {
  const tables = new Map(m.types.map((d) => [d.id, d]));
  return {
    args(f: Fn, values: unknown[]) {
      if (f.params.length !== values.length) bad("$.params");
      const budget = new Budget(m.moduleId, bounds, f.mode === "task" ? "async.attach" : "sync.call");
      const args: unknown[] = [];
      for (const [i, param] of f.params.entries()) {
        const p = "$.params." + param.id,
          v = values[i],
          t = itemType(param.type),
          optional = param.type.kind === "option",
          absent = optional && v === null;
        if (t.kind === "scalar") {
          budget.node(p);
          const big = t.repr === "i64" || t.repr === "u64";
          const x = absent ? (big ? 0n : 0) : scalar(t.repr, v, p);
          args.push(typeof x === "boolean" ? Number(x) : x);
          if (optional) args.push(Number(!absent));
        } else if (t.kind === "utf8") {
          budget.node(p);
          if (absent) args.push(null);
          else {
            const n = utf8Length(v, p, true);
            budget.charge(n, p);
            const data = new Uint8Array(n);
            encoder.encodeInto(v as string, data);
            args.push(data);
          }
        } else if (t.kind === "bytes") {
          budget.node(p);
          if (!absent && !(v instanceof Uint8Array)) bad(p);
          const n = v instanceof Uint8Array ? v.byteLength : 0;
          budget.charge(n, p);
          args.push(n ? new Uint8Array(v as Uint8Array) : null, BigInt(n));
          if (optional) args.push(Number(!absent));
        } else if (absent) {
          budget.node(p);
          args.push(null, 0n);
        } else {
          const writer = new Writer(budget, tables);
          writer.write(t, v, p);
          const bytes = writer.done();
          args.push(bytes, BigInt(bytes.length));
        }
      }
      return args;
    },
    response(f: Fn, b: Uint8Array, shared?: Budget) {
      const framed = f.mode !== "sync",
        chunk = f.mode === "stream",
        t = framed ? f.result.type : itemType(f.result.type),
        p = "$.result";
      if (!framed && t.kind === "utf8") return decode(b, p);
      if (!framed && t.kind === "bytes") return b;
      const budget = shared ?? new Budget(m.moduleId, bounds, "wire.decode");
      if (!shared) budget.charge(b.length, p);
      const r = new Reader(budget, tables, b),
        value = r.read(t, p, Number(chunk));
      r.done();
      return value;
    },
  };
}
