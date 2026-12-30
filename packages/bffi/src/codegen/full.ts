/** Closed full-1 metadata. No library access or application calls. */
import fastAbi from "./fast-1-abi.json" with { type: "json" };
import abi from "./full-1-abi.json" with { type: "json" };

export const fullVersions = Object.freeze([2, 3, 3, 2, 2] as const);
export const fullLimits = {
  metadataBytes: 8 << 20,
  depth: 64,
  separators: 262144,
  rows: 8192,
  wireBytes: 64 << 20,
  wireNodes: 1048576,
  children: 262144,
  errorBytes: 1 << 20,
} as const;
export const fullReportFields = deepFreeze({
  snapshot: abi.snapshot,
  registry: abi.registry,
  activity: abi.activity,
  jsActivity: abi.jsActivity,
});
export const fullErrorStages: readonly string[] = Object.freeze(abi.stages);

export class CompatibilityError extends Error {
  constructor(
    readonly stage: "parse" | "schema" | "load" | "probe" | "negotiate",
    readonly path: string,
    readonly reason: string,
    cause?: unknown,
  ) {
    super(`${stage} ${path} ${reason}`, cause === undefined ? undefined : { cause });
    this.name = "CompatibilityError";
  }
}

const scalarReprs = ["bool", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64"] as const;
type Scalar = (typeof scalarReprs)[number];
type Integer = Exclude<Scalar, "bool" | "f32" | "f64">;
type Identity = { id: string; name: string };
export type FullType =
  | { kind: "scalar"; repr: Scalar }
  | { kind: "nonzero"; repr: Integer }
  | { kind: "utf8" | "bytes" | "unit" | "duration" | "wire" }
  | { kind: "ref"; id: string }
  | { kind: "option" | "seq" | "set"; item: FullType }
  | { kind: "fixed"; item: FullType; n: number }
  | { kind: "tuple"; items: FullType[] }
  | { kind: "map"; key: FullType; value: FullType }
  | { kind: "handle"; resource: "instance" | "callback" | "weak"; targetId: string };
type Field = Identity & { type: FullType };
type Variant = Identity & { fields: Field[] };
export type FullDeclaration = Identity &
  (
    | { kind: "record"; fields: Field[] }
    | { kind: "enum"; variants: Variant[] }
    | { kind: "error"; variants: (Variant & { code: number })[] }
  );
type Param = Field & { access: "value" | "borrow-call" | "copy-before-return" };
type Failure = null | { kind: "converted" } | { kind: "family"; id: string };
export type FullFunction = Identity & {
  mode: "sync" | "task" | "pull" | "push" | "iter";
  params: Param[];
  result: FullType;
  failure: Failure;
  itemFailure: Failure;
  resource: "buffer" | "task" | "stream" | "instance";
  receiver: "none" | "read" | "write" | "take" | "box";
  route: "frame" | "direct";
  batch: boolean;
};
export type FullClass = Identity & {
  constructor: FullFunction;
  getters: FullFunction[];
  methods: FullFunction[];
  release: "release";
  flavor: "instance" | "async_owned" | "callable";
  ownership: "local" | "shared";
  clone: boolean;
  pool: null | { capacity: number; maxBytes: number };
};
export type FullCallback = Identity & {
  direction: "js" | "native";
  callKind: "once" | "mut" | "fn";
  params: Param[];
  result: FullType;
};
export type FullBody = {
  bffi: 3;
  abiVersion: 2;
  wireVersion: 3;
  errorVersion: 2;
  profile: "full-1";
  module: string;
  moduleId: string;
  required: string[];
  types: FullDeclaration[];
  functions: FullFunction[];
  classes: FullClass[];
  callbacks: FullCallback[];
  controls: string[];
};
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type FullContract = DeepReadonly<FullBody & { contractHash: string }>;

export type FastBody = Omit<FullBody, "bffi" | "wireVersion" | "errorVersion" | "profile"> & {
  bffi: 4;
  wireVersion: 4;
  errorVersion: 3;
  profile: "fast-1";
};
export type FastContract = DeepReadonly<FastBody & { contractHash: string }>;
export type Contract = FullContract | FastContract;
type Row = Record<string, unknown>;
const idPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const namePattern = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,127}$/;
const prototypeNames = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", "then"]);
const bindingWords = new Set(
  (
    "arguments await break case catch class const continue debugger default delete do else enum " +
    "eval export extends false finally for function if implements import in instanceof interface let new null package " +
    "private protected public return static super switch this throw true try typeof var void while with yield"
  ).split(" "),
);
const apiNames = new Set([
  "contract",
  "load",
  "ownerStats",
  "types",
  "batch",
  "callbacks",
  "pools",
  "destination",
  "claim",
  "revokeExport",
  "close",
  "dispose",
  "closed",
  "pump",
  "pumpUntil",
  "snapshot",
  "lost",
  "registry",
  "activity",
]);
const memberNames = new Set(["release", "clone", "retain", "shareTo", "transferTo", "downgrade"]);
const directReprs = new Set(["bool", "i32", "u32", "i64", "u64"]);
const pathAt = (p: string, i: number) => `${p}[${i}]`;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function requireThat(condition: unknown, path: string, reason: string): asserts condition {
  if (!condition) throw new CompatibilityError("schema", path, reason);
}
function keys(value: Row, path: string, expected: string) {
  const fields = expected.split(" ");
  for (const field of fields) requireThat(Object.hasOwn(value, field), path + "." + field, "MISSING_FIELD");
  for (const field of Object.keys(value))
    requireThat(fields.includes(field), path + "." + field, "UNKNOWN_FIELD");
}
function row(value: unknown, p: string): Row {
  requireThat(value && typeof value === "object" && !Array.isArray(value), p, "EXPECTED_OBJECT");
  return value as Row;
}
function list(value: unknown, p: string): unknown[] {
  requireThat(Array.isArray(value), p, "EXPECTED_ARRAY");
  return value;
}
function token(value: unknown, p: string): string {
  requireThat(typeof value === "string" && idPattern.test(value), p, "INVALID_ID");
  return value;
}
function name(value: unknown, p: string, reserved?: ReadonlySet<string>): string {
  requireThat(typeof value === "string" && namePattern.test(value), p, "INVALID_NAME");
  requireThat(
    !prototypeNames.has(value) && !bindingWords.has(value) && !reserved?.has(value),
    p,
    "RESERVED_NAME",
  );
  return value;
}
/** Validate the display name before a producer writes scaffold files. */
export function validateFullModuleName(value: string): string {
  return name(value, "$.module");
}
function choice<const T extends string>(value: unknown, p: string, options: readonly T[]): T {
  requireThat(typeof value === "string" && options.some((option) => option === value), p, "INVALID_VARIANT");
  return value as T;
}
function integer(value: unknown, p: string, min: number, max: number): number {
  requireThat(
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max,
    p,
    `EXPECTED_INTEGER_${min}_${max}`,
  );
  return value;
}
function flag(value: unknown, p: string): boolean {
  requireThat(typeof value === "boolean", p, "EXPECTED_BOOLEAN");
  return value;
}
function unique<T>(seen: Set<T>, value: T, p: string) {
  requireThat(!seen.has(value), p, "DUPLICATE");
  seen.add(value);
}
function keyType(t: FullType): boolean {
  return (
    t.kind === "utf8" || t.kind === "nonzero" || (t.kind === "scalar" && t.repr !== "f32" && t.repr !== "f64")
  );
}
type Context =
  | "value"
  | "param"
  | "result"
  | "item"
  | "constructor"
  | "error"
  | "jsArg"
  | "jsResult"
  | "nativeArg"
  | "nativeResult";
type Site = "free" | "constructor" | "getter" | "method";
type Reference = { id: string; path: string; role: "value" | "family" | "callback"; inlineFrom?: string };

class Normalizer {
  constructor(private readonly sealed: boolean) {}

  rows = 0;
  extended = false;
  references: Reference[] = [];

  table<T extends Identity>(
    value: unknown,
    p: string,
    visit: (v: unknown, at: string) => T,
    sorted: boolean,
  ): T[] {
    const ids = new Set<string>();
    const names = new Set<string>();
    const rows = list(value, p).map((v, i) => {
      const at = pathAt(p, i);
      this.count(at);
      const entry = visit(v, at);
      unique(ids, entry.id, at + ".id");
      unique(names, entry.name, at + ".name");
      return entry;
    });
    if (sorted && this.sealed) {
      let previous: string | undefined;
      for (const [i, entry] of rows.entries()) {
        if (previous !== undefined && compare(previous, entry.id) >= 0)
          throw new CompatibilityError("parse", pathAt(p, i) + ".id", "NONCANONICAL_ORDER");
        previous = entry.id;
      }
    }
    if (sorted && !this.sealed) rows.sort((a, b) => compare(a.id, b.id));
    return rows;
  }

  count(p: string) {
    requireThat(++this.rows <= fullLimits.rows, p, "ROW_LIMIT_8192");
  }

  type(value: unknown, p: string, ctx: Context, inlineFrom?: string): FullType {
    const r = row(value, p);
    const kind = choice(r.kind, p + ".kind", [
      "scalar",
      "nonzero",
      "utf8",
      "bytes",
      "unit",
      "duration",
      "wire",
      "ref",
      "option",
      "seq",
      "set",
      "fixed",
      "tuple",
      "map",
      "handle",
    ]);
    const inCallback = ctx === "jsArg" || ctx === "jsResult" || ctx === "nativeArg" || ctx === "nativeResult";
    if (inCallback) {
      const native = ctx === "nativeArg" || ctx === "nativeResult";
      requireThat(
        kind === "scalar" ||
          kind === "utf8" ||
          (native && (kind === "bytes" || kind === "wire")) ||
          (ctx === "nativeResult" && kind === "unit"),
        p,
        "CALLBACK_TYPE",
      );
    }
    if (ctx === "error")
      requireThat(["scalar", "utf8", "bytes", "ref"].includes(kind), p, "ERROR_PAYLOAD_TYPE");
    if (ctx === "constructor") requireThat(kind === "handle", p, "CONSTRUCTOR_HANDLE");
    switch (kind) {
      case "nonzero":
      case "scalar": {
        keys(r, p, "kind repr");
        const repr = choice(r.repr, p + ".repr", scalarReprs);
        if (kind === "nonzero") {
          requireThat(repr !== "bool" && repr !== "f32" && repr !== "f64", p + ".repr", "NONZERO_INTEGER");
          this.extended = true;
          return { kind, repr };
        }
        if (inCallback)
          requireThat(["i32", "i64", "u64", "f64", "bool"].includes(repr), p + ".repr", "CALLBACK_REPR");
        return { kind, repr };
      }
      case "unit":
        requireThat(ctx === "result" || ctx === "nativeResult", p, "UNIT_CONTEXT");
        break;
      case "wire":
        requireThat(ctx === "nativeArg" || ctx === "nativeResult", p, "WIRE_CONTEXT");
        break;
      case "duration":
        this.extended = true;
        break;
      case "ref": {
        keys(r, p, "kind id");
        const id = token(r.id, p + ".id");
        this.references.push({ id, path: p + ".id", role: "value", inlineFrom });
        return { kind, id };
      }
      case "handle": {
        keys(r, p, "kind resource targetId");
        const resource = choice(r.resource, p + ".resource", ["instance", "callback", "weak"]);
        const targetId = token(r.targetId, p + ".targetId");
        requireThat(
          (ctx === "constructor" && resource === "instance") || (ctx === "param" && resource === "callback"),
          p,
          "HANDLE_CONTEXT",
        );
        if (resource === "callback")
          this.references.push({ id: targetId, path: p + ".targetId", role: "callback" });
        return { kind, resource, targetId };
      }
      case "option":
      case "seq":
      case "set":
      case "fixed": {
        keys(r, p, kind === "fixed" ? "kind item n" : "kind item");
        const item = this.type(
          r.item,
          p + ".item",
          "value",
          kind === "option" || kind === "fixed" ? inlineFrom : undefined,
        );
        if (kind === "option") {
          requireThat(item.kind !== "option" && ctx !== "item", p, "OPTION_CONTEXT");
          requireThat(
            ctx !== "result" || (item.kind !== "scalar" && item.kind !== "nonzero"),
            p,
            "OPTION_RESULT",
          );
        }
        if (kind === "set") requireThat(keyType(item), p + ".item", "INVALID_KEY_TYPE");
        if (kind === "fixed" || kind === "set") this.extended = true;
        return kind === "fixed"
          ? { kind, item, n: integer(r.n, p + ".n", 0, fullLimits.children) }
          : { kind, item };
      }
      case "tuple": {
        keys(r, p, "kind items");
        const items = list(r.items, p + ".items");
        integer(items.length, p + ".items", 1, 32);
        this.extended = true;
        return {
          kind,
          items: items.map((t, i) => this.type(t, pathAt(p + ".items", i), "value", inlineFrom)),
        };
      }
      case "map": {
        keys(r, p, "kind key value");
        const key = this.type(r.key, p + ".key", "value");
        requireThat(keyType(key), p + ".key", "INVALID_KEY_TYPE");
        this.extended = true;
        return { kind, key, value: this.type(r.value, p + ".value", "value") };
      }
    }
    keys(r, p, "kind");
    return { kind };
  }

  fields(value: unknown, p: string, ctx: Context, inlineFrom?: string, discriminant = false) {
    return this.table(
      value,
      p,
      (v, at) => {
        const r = row(v, at);
        keys(r, at, "id name type");
        const label = name(r.name, at + ".name");
        requireThat(!discriminant || label !== "kind", at + ".name", "RESERVED_DISCRIMINANT");
        return {
          id: token(r.id, at + ".id"),
          name: label,
          type: this.type(r.type, at + ".type", ctx, inlineFrom),
        };
      },
      false,
    );
  }

  declaration(value: unknown, p: string): FullDeclaration {
    const r = row(value, p);
    const kind = choice(r.kind, p + ".kind", ["record", "enum", "error"]);
    keys(r, p, kind === "record" ? "id name kind fields" : "id name kind variants");
    const id = token(r.id, p + ".id");
    const label = name(r.name, p + ".name");
    if (kind === "record")
      return { id, name: label, kind, fields: this.fields(r.fields, p + ".fields", "value", id) };
    const codes = new Set<number>();
    const variants = this.table(
      r.variants,
      p + ".variants",
      (v, at) => {
        const item = row(v, at);
        keys(item, at, kind === "error" ? "id name code fields" : "id name fields");
        const variant = {
          id: token(item.id, at + ".id"),
          name: name(item.name, at + ".name"),
          fields: this.fields(
            item.fields,
            at + ".fields",
            kind === "error" ? "error" : "value",
            id,
            kind === "enum",
          ),
        };
        if (kind !== "error") return variant;
        const code = integer(item.code, at + ".code", 4096, 65535);
        unique(codes, code, at + ".code");
        return { ...variant, code };
      },
      true,
    );
    return kind === "error"
      ? { id, name: label, kind, variants: variants as (Variant & { code: number })[] }
      : { id, name: label, kind, variants };
  }

  failure(value: unknown, p: string): Failure {
    if (value === null) return null;
    const r = row(value, p);
    const kind = choice(r.kind, p + ".kind", ["converted", "family"]);
    keys(r, p, kind === "family" ? "kind id" : "kind");
    if (kind === "converted") return { kind };
    const id = token(r.id, p + ".id");
    this.references.push({ id, path: p + ".id", role: "family" });
    return { kind, id };
  }

  function(value: unknown, p: string, site: Site, classId?: string): FullFunction {
    const r = row(value, p);
    keys(r, p, "id name mode params result failure itemFailure resource receiver route batch");
    const id = token(r.id, p + ".id");
    const label =
      site === "constructor" && r.name === "constructor"
        ? r.name
        : name(r.name, p + ".name", site === "free" ? apiNames : memberNames);
    const mode = choice(r.mode, p + ".mode", ["sync", "task", "pull", "push", "iter"]);
    const stream = mode !== "sync" && mode !== "task";
    const receiver = choice(r.receiver, p + ".receiver", ["none", "read", "write", "take", "box"]);
    requireThat(
      site === "method" ? receiver !== "none" : receiver === (site === "getter" ? "read" : "none"),
      p + ".receiver",
      "RECEIVER_CONTEXT",
    );
    const result = this.type(
      r.result,
      p + ".result",
      site === "constructor" ? "constructor" : stream ? "item" : "result",
    );
    const params = this.table(
      r.params,
      p + ".params",
      (v, at): Param => {
        const param = row(v, at);
        keys(param, at, "id name type access");
        const type = this.type(param.type, at + ".type", "param");
        const access = choice(param.access, at + ".access", ["value", "borrow-call", "copy-before-return"]);
        const view = type.kind === "option" ? type.item : type;
        requireThat(
          access === "value" ||
            ((view.kind === "utf8" || view.kind === "bytes") &&
              (access !== "borrow-call" || mode === "sync")),
          at + ".access",
          "ACCESS_CONTEXT",
        );
        return { id: token(param.id, at + ".id"), name: name(param.name, at + ".name"), type, access };
      },
      false,
    );
    const failure = this.failure(r.failure, p + ".failure");
    const itemFailure = this.failure(r.itemFailure, p + ".itemFailure");
    requireThat(stream || itemFailure === null, p + ".itemFailure", "ITEM_FAILURE_CONTEXT");
    const resource =
      site === "constructor" ? "instance" : stream ? "stream" : mode === "task" ? "task" : "buffer";
    requireThat(r.resource === resource, p + ".resource", "RESOURCE_CONTEXT");
    if (site === "constructor") {
      requireThat(mode === "sync", p + ".mode", "CONSTRUCTOR_MODE");
      requireThat(
        result.kind === "handle" && result.targetId === classId,
        p + ".result.targetId",
        "CONSTRUCTOR_TARGET",
      );
    }
    if (site === "getter")
      requireThat(
        mode === "sync" && !params.length && result.kind === "scalar" && failure === null,
        p,
        "GETTER_SIGNATURE",
      );
    const direct =
      site === "free" &&
      mode === "sync" &&
      failure === null &&
      params.length <= 2 &&
      params.every((q) => q.access === "value" && directType(q.type)) &&
      (result.kind === "unit" || directType(result));
    const route = choice(r.route, p + ".route", ["frame", "direct"]);
    requireThat(route === (direct ? "direct" : "frame"), p + ".route", "ROUTE_CONTEXT");
    const batch = flag(r.batch, p + ".batch");
    requireThat(
      !batch ||
        (site === "free" &&
          mode === "sync" &&
          params.every(
            (q) => q.access === "value" && (q.type.kind === "scalar" || q.type.kind === "nonzero"),
          ) &&
          ["scalar", "nonzero", "unit"].includes(result.kind)),
      p + ".batch",
      "BATCH_CONTEXT",
    );
    return { id, name: label, mode, params, result, failure, itemFailure, resource, receiver, route, batch };
  }

  class(value: unknown, p: string): FullClass {
    const r = row(value, p);
    keys(r, p, "id name constructor getters methods release flavor ownership clone pool");
    const id = token(r.id, p + ".id");
    const label = name(r.name, p + ".name", apiNames);
    const constructor = this.function(r.constructor, p + ".constructor", "constructor", id);
    this.count(p + ".constructor");
    const getters = this.table(r.getters, p + ".getters", (v, at) => this.function(v, at, "getter"), true);
    const methods = this.table(r.methods, p + ".methods", (v, at) => this.function(v, at, "method"), true);
    const flavor = choice(r.flavor, p + ".flavor", ["instance", "async_owned", "callable"]);
    const ownership = choice(r.ownership, p + ".ownership", ["local", "shared"]);
    const clone = flag(r.clone, p + ".clone");
    requireThat(r.release === "release", p + ".release", "INVALID_RELEASE");
    let pool: FullClass["pool"] = null;
    if (r.pool !== null) {
      const q = row(r.pool, p + ".pool");
      keys(q, p + ".pool", "capacity maxBytes");
      const capacity = integer(q.capacity, p + ".pool.capacity", 1, 1024);
      pool = {
        capacity,
        maxBytes: integer(q.maxBytes, p + ".pool.maxBytes", capacity, fullLimits.wireBytes),
      };
      requireThat(
        flavor === "instance" && ownership === "local" && !clone && !constructor.params.length,
        p + ".pool",
        "POOL_CLASS_CONTEXT",
      );
    }
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const [table, entries] of [
      ["getters", getters],
      ["methods", methods],
    ] as const) {
      for (const [i, f] of entries.entries()) {
        const at = pathAt(p + "." + table, i);
        unique(ids, f.id, at + ".id");
        unique(names, f.name, at + ".name");
        const callback = f.params.some((param) => param.type.kind === "handle");
        if (f.receiver !== "read")
          requireThat(
            ownership === "local" && flavor === "instance" && pool === null && f.mode === "sync" && !callback,
            at + ".receiver",
            "EXCLUSIVE_CONTEXT",
          );
        if (pool) requireThat(f.mode === "sync" && !callback, at, "POOL_MEMBER_CONTEXT");
        if (f.mode === "task") requireThat(flavor === "async_owned", at + ".mode", "TASK_CLASS_CONTEXT");
      }
    }
    return {
      id,
      name: label,
      constructor,
      getters,
      methods,
      release: "release",
      flavor,
      ownership,
      clone,
      pool,
    };
  }

  callback(value: unknown, p: string): FullCallback {
    const r = row(value, p);
    keys(r, p, "id name direction callKind params result");
    const direction = choice(r.direction, p + ".direction", ["js", "native"]);
    const params = this.table(
      r.params,
      p + ".params",
      (v, at): Param => {
        const param = row(v, at);
        keys(param, at, "id name type access");
        requireThat(param.access === "value", at + ".access", "CALLBACK_ACCESS");
        return {
          id: token(param.id, at + ".id"),
          name: name(param.name, at + ".name"),
          access: "value",
          type: this.type(param.type, at + ".type", direction === "js" ? "jsArg" : "nativeArg"),
        };
      },
      false,
    );
    if (direction === "js") integer(params.length, p + ".params", 0, 2);
    return {
      id: token(r.id, p + ".id"),
      name: name(r.name, p + ".name"),
      direction,
      callKind: choice(r.callKind, p + ".callKind", ["once", "mut", "fn"]),
      params,
      result: this.type(r.result, p + ".result", direction === "js" ? "jsResult" : "nativeResult"),
    };
  }

  graph(types: FullDeclaration[], callbacks: FullCallback[]) {
    const declarations = new Map(types.map((t) => [t.id, t.kind]));
    const callbackIds = new Set(callbacks.map((c) => c.id));
    const edges = new Map<string, Reference[]>();
    for (const ref of this.references) {
      const target = declarations.get(ref.id);
      requireThat(
        ref.role === "callback"
          ? callbackIds.has(ref.id)
          : ref.role === "family"
            ? target === "error"
            : target === "enum" || target === "record",
        ref.path,
        "UNRESOLVED_REFERENCE",
      );
      if (ref.inlineFrom !== undefined) {
        const links = edges.get(ref.inlineFrom);
        if (links) links.push(ref);
        else edges.set(ref.inlineFrom, [ref]);
      }
    }
    const done = new Set<string>();
    for (const start of edges.keys()) {
      if (done.has(start)) continue;
      const active = new Set([start]);
      const stack = [{ id: start, next: 0 }];
      for (;;) {
        const top = stack.at(-1);
        if (!top) break;
        const edge = edges.get(top.id)?.[top.next++];
        if (!edge) {
          stack.pop();
          active.delete(top.id);
          done.add(top.id);
        } else if (!done.has(edge.id)) {
          requireThat(!active.has(edge.id), edge.path, "INLINE_CYCLE");
          active.add(edge.id);
          stack.push({ id: edge.id, next: 0 });
        }
      }
    }
  }
}

function directType(
  t: DeepReadonly<FullType>,
): t is { readonly kind: "scalar"; readonly repr: "bool" | "i32" | "u32" | "i64" | "u64" } {
  return t.kind === "scalar" && directReprs.has(t.repr);
}

type FfiType = "u8" | "u32" | "i32" | "u64" | "i64" | "f64" | "ptr" | "cstring";
export type FullSlot = Readonly<{ role: string; ffi: FfiType; rust: string; c: string }>;
const cTypes = {
  u8: "uint8_t",
  u32: "uint32_t",
  i32: "int32_t",
  u64: "uint64_t",
  i64: "int64_t",
  f64: "double",
  cstring: "const char *",
} as const;
function slot(role: string, ffi: FfiType, pointee?: "u64" | "u32" | "const" | "mut"): FullSlot {
  if (ffi !== "ptr") return { role, ffi, rust: ffi === "cstring" ? "*const c_char" : ffi, c: cTypes[ffi] };
  if (pointee === "u32" || pointee === "u64")
    return { role, ffi, rust: "*mut " + pointee, c: cTypes[pointee] + " *" };
  return {
    role,
    ffi,
    rust: pointee === "const" ? "*const u8" : "*mut u8",
    c: pointee === "const" ? "const uint8_t *" : "uint8_t *",
  };
}
function scalarSlot(role: string) {
  return role === "capacity" ? slot(role, "u32") : controlSlot(role);
}
function controlSlot(role: string): FullSlot {
  if (role.startsWith("out:") || role === "err") return slot(role, "ptr", "u64");
  if (role === "admitted") return slot(role, "ptr", "u32");
  if (role === "frame") return slot(role, "ptr", "const");
  if (role === "destination" || role === "reply") return slot(role, "ptr", "mut");
  return slot(
    role,
    ["limit", "index", "max", "classIndex", "callbackIndex", "exportMode"].includes(role) ? "u32" : "u64",
  );
}
function operation(suffix: string, slots: FullSlot[]) {
  const symbol = (suffix.startsWith("fast1_") ? "bffi_" : "bffi_full1_") + suffix;
  return {
    suffix,
    symbol,
    slots,
    bun: { args: slots.map((s) => s.ffi), returns: "u32" as const },
    rust: `unsafe extern "C" fn(${slots.map((s) => s.rust).join(", ")}) -> u32`,
    c: `uint32_t ${symbol}(${slots.map((s) => s.c).join(", ")});`,
  };
}

export const fullProbeDeclaration = deepFreeze({
  symbol: "bffi_contract_probe_v2",
  bun: { args: ["ptr", "u32"], returns: "u32" },
  rust: 'unsafe extern "C" fn(*mut u8, u32) -> u32',
  c: "uint32_t bffi_contract_probe_v2(uint8_t *, uint32_t);",
} as const);

function callbackSlot(type: DeepReadonly<FullType>, role: string): FullSlot {
  if (type.kind === "utf8") return slot(role, "cstring");
  if (type.kind === "scalar") {
    switch (type.repr) {
      case "bool":
        return slot(role, "u8");
      case "i32":
      case "i64":
      case "u64":
      case "f64":
        return slot(role, type.repr);
    }
  }
  throw new CompatibilityError("schema", "$.callbacks", "CALLBACK_TYPE");
}

function project(body: DeepReadonly<FullBody | FastBody>, extended: boolean) {
  const bits = new Set(["typed-wire", "error-frame", "bounded", "owner", "copy-release"]);
  for (const op of ["registry", "activity", "native-stack"]) if (body.required.includes(op)) bits.add(op);
  requireThat(!bits.has("activity") || bits.has("registry"), "$.required", "ACTIVITY_REQUIRES_REGISTRY");
  const operations: ReturnType<typeof operation>[] = [];
  const rows: { index: number; classIndex: number | null; row: DeepReadonly<FullFunction>; entry: string }[] =
    [];
  let task = false;
  function add(fn: DeepReadonly<FullFunction>, classIndex: number | null, pool = false) {
    const index = rows.length;
    const exclusive = fn.receiver !== "none" && fn.receiver !== "read";
    rows.push({
      index,
      classIndex,
      row: fn,
      entry: pool ? "pool_acquire" : exclusive ? "exclusive_call" : "call",
    });
    if (fn.mode === "task") task = true;
    if (fn.mode === "task" || fn.mode === "push") bits.add("async");
    if (fn.resource === "stream") {
      bits.add("stream");
      bits.add("wake-revoke");
    }
    if (fn.mode === "push") bits.add("push");
    if (fn.mode === "iter") bits.add("sync-iter");
    if (exclusive) bits.add("exclusive");
    if (fn.batch) bits.add("batch");
    if (fn.route === "direct") {
      bits.add("direct");
      const args = fn.params.map((p, i) => {
        requireThat(directType(p.type), "$.functions", "DIRECT_TYPE");
        return slot("arg" + i, p.type.repr === "bool" ? "u8" : p.type.repr);
      });
      operations.push(
        operation("direct_" + index, [
          controlSlot("owner"),
          ...args,
          controlSlot("out:direct"),
          controlSlot("err"),
        ]),
      );
    }
  }
  for (const f of body.functions) add(f, null);
  for (const [i, c] of body.classes.entries()) {
    bits.add("classes");
    if (c.clone) bits.add("instance-clone");
    if (c.ownership === "shared") {
      bits.add("instance-shared");
      bits.add("instance-weak");
    }
    if (c.pool) bits.add("pool");
    add(c.constructor, i, c.pool !== null);
    for (const f of c.getters) add(f, i);
    for (const f of c.methods) add(f, i);
  }
  if (body.callbacks.length) {
    bits.add("callbacks");
    bits.add("callback-kinds");
  }
  if (extended) bits.add("values-ext");
  const callbacks = body.callbacks.map((callback, index) => {
    const trampoline =
      callback.direction === "native"
        ? null
        : {
            args: callback.params.map((p, i) => callbackSlot(p.type, "arg" + i)),
            result: callbackSlot(callback.result, "result"),
          };
    return { index, callback, trampoline };
  });
  const jsCallback = callbacks.some((c) => c.trampoline !== null);
  for (const [suffix, condition, roles] of abi.controls) {
    if (suffix === undefined || condition === undefined || roles === undefined)
      throw new TypeError("invalid full-1 control declaration");
    if (
      condition === "base" ||
      (condition === "task" ? task : condition === "jsCallback" ? jsCallback : bits.has(condition))
    )
      operations.push(operation(suffix, roles.split(" ").map(controlSlot)));
  }
  if (body.profile === "fast-1") {
    const get = body.classes.some((c) => c.getters.length !== 0),
      direct = bits.has("direct");
    requireThat(get || direct, "$.profile", "NO_SCALAR_ROWS");
    fastAbi.bits.forEach((bit, i) => {
      if ([get, true, direct][i]) bits.add(bit);
    });
    if (get) operations.push(operation("fast1_get", fastAbi.get.split(" ").map(scalarSlot)));
    for (const op of operations.filter((o) => o.suffix.startsWith("direct_")))
      operations.push(
        operation("fast1_" + op.suffix, [
          ...op.slots.slice(0, -2),
          ...fastAbi.tail.split(" ").map(scalarSlot),
        ]),
      );
  }
  operations.sort((a, b) => compare(a.suffix, b.suffix));
  const required = [...bits].toSorted(compare);
  const mask = [...abi.bits, ...fastAbi.bits].reduce(
    (value, bit, i) => (bits.has(bit) ? value | (1n << BigInt(i)) : value),
    0n,
  );
  return { rows, callbacks, operations, required, mask, controls: operations.map((op) => op.suffix) };
}

function sameList(value: unknown, expected: string[], p: string, sealed: boolean) {
  const actual = list(value, p).map((item, i) => token(item, pathAt(p, i)));
  const seen = new Set<string>();
  actual.forEach((item, i) => unique(seen, item, pathAt(p, i)));
  let previous: string | undefined;
  if (sealed)
    for (const [i, item] of actual.entries()) {
      if (previous !== undefined && compare(previous, item) >= 0)
        throw new CompatibilityError("parse", pathAt(p, i), "NONCANONICAL_ORDER");
      previous = item;
    }
  else actual.sort(compare);
  for (let i = 0; i < Math.max(expected.length, actual.length); i++)
    requireThat(actual[i] === expected[i], pathAt(p, i), "PROJECTION_MISMATCH");
}

function scan(source: string) {
  if (typeof source !== "string" || source.length > fullLimits.metadataBytes)
    throw new CompatibilityError("parse", "$", "METADATA_LIMIT_8388608");
  let quoted = false;
  let depth = 0;
  let separators = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source.charCodeAt(i);
    if (char < 32 || char > 126 || char === 92)
      throw new CompatibilityError("parse", "$", "NONCANONICAL_ENCODING");
    if (char === 34) quoted = !quoted;
    if (quoted) continue;
    if (char === 91 || char === 123) depth++;
    if (char === 93 || char === 125) depth--;
    if (char === 91 || char === 123 || char === 44 || char === 58) separators++;
    if (depth > fullLimits.depth || depth < 0 || separators > fullLimits.separators)
      throw new CompatibilityError("parse", "$", "STRUCTURE_LIMIT");
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Row;
    return (
      "{" +
      Object.keys(record)
        .toSorted(compare)
        .map((key) => JSON.stringify(key) + ":" + canonical(record[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}
function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze(Reflect.get(value, key));
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

function normalize<P extends Contract["profile"]>(input: unknown, sealed: boolean, profile: P) {
  const versions =
    profile === "fast-1"
      ? ({ abiVersion: 2, bffi: 4, wireVersion: 4, errorVersion: 3, profile: "fast-1" } as const)
      : ({ abiVersion: 2, bffi: 3, wireVersion: 3, errorVersion: 2, profile: "full-1" } as const);
  const r = row(input, "$");
  keys(
    r,
    "$",
    "bffi abiVersion wireVersion errorVersion profile module moduleId required types functions classes callbacks controls" +
      (sealed ? " contractHash" : ""),
  );
  for (const [key, version] of Object.entries(versions))
    requireThat(r[key] === version, "$." + key, "UNSUPPORTED_VERSION");
  const n = new Normalizer(sealed);
  const types = n.table(r.types, "$.types", (v, p) => n.declaration(v, p), true);
  const functions = n.table(r.functions, "$.functions", (v, p) => n.function(v, p, "free"), true);
  const classes = n.table(r.classes, "$.classes", (v, p) => n.class(v, p), true);
  const callbacks = n.table(r.callbacks, "$.callbacks", (v, p) => n.callback(v, p), true);
  const exports = new Set(functions.map((f) => f.name));
  classes.forEach((c, i) => {
    if (c.pool === null) unique(exports, c.name, pathAt("$.classes", i) + ".name");
  });
  n.graph(types, callbacks);
  const body: FullBody | FastBody = {
    ...versions,
    module: name(r.module, "$.module"),
    moduleId: token(r.moduleId, "$.moduleId"),
    required: list(r.required, "$.required").map((v, i) => token(v, pathAt("$.required", i))),
    types,
    functions,
    classes,
    callbacks,
    controls: [],
  };
  const projection = project(body, n.extended);
  sameList(r.required, projection.required, "$.required", sealed);
  sameList(r.controls, projection.controls, "$.controls", sealed);
  projection.controls.forEach((_, i) => n.count(pathAt("$.controls", i)));
  body.required = projection.required;
  body.controls = projection.controls;
  const canonicalBody = canonical(body);
  scan(canonicalBody);
  const digest = new Bun.CryptoHasher("sha256")
    .update("bffi.contract." + profile + "\0")
    .update(canonicalBody)
    .digest("hex");
  const hash = "sha256:" + digest;
  if (sealed) requireThat(r.contractHash === hash, "$.contractHash", "DIGEST_MISMATCH");
  const contract = { ...body, contractHash: hash } as unknown as Extract<Contract, { profile: P }>;
  const source = canonical(contract);
  scan(source);
  return deepFreeze({ contract, source, canonicalBody, ...projection });
}

// Inspect bounded, plain structured input before recursively visiting descriptor
// members. Pathological or cyclic objects cannot bypass the text budget.
function boundDescriptor(input: unknown) {
  const stack = [{ value: input, depth: 0 }];
  let size = 0;
  let separators = 0;
  for (;;) {
    const next = stack.pop();
    if (!next) break;
    const { value, depth } = next;
    if (depth > fullLimits.depth) throw new CompatibilityError("parse", "$", "STRUCTURE_LIMIT");
    if (value && typeof value === "object") {
      const arr = Array.isArray(value);
      const keys = Reflect.ownKeys(value);
      if (
        Object.getPrototypeOf(value) !== (arr ? Array.prototype : Object.prototype) ||
        (arr && keys.length !== value.length + 1) ||
        keys.some((key, i) => {
          if (arr && key === "length") return false;
          const desc = Object.getOwnPropertyDescriptor(value, key);
          return (
            typeof key !== "string" || (arr && key !== String(i)) || !desc?.enumerable || !("value" in desc)
          );
        })
      )
        throw new CompatibilityError("schema", "$", "EXPECTED_PLAIN_DATA");
      const entries = Object.entries(value);
      separators += 1 + Math.max(entries.length - 1, 0) + (Array.isArray(value) ? 0 : entries.length);
      if (separators > fullLimits.separators) throw new CompatibilityError("parse", "$", "STRUCTURE_LIMIT");
      size += 2 + Math.max(entries.length - 1, 0);
      for (const [key, child] of entries) {
        if (!arr) size += Buffer.byteLength(JSON.stringify(key)) + 1;
        stack.push({ value: child, depth: depth + 1 });
      }
    } else if (typeof value === "string") size += Buffer.byteLength(JSON.stringify(value));
    else if (
      value !== null &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isSafeInteger(value))
    )
      throw new CompatibilityError("schema", "$", "EXPECTED_PLAIN_DATA");
    else size += typeof value === "number" ? String(value).length : value === true || value === null ? 4 : 5;
    if (size > fullLimits.metadataBytes) throw new CompatibilityError("parse", "$", "METADATA_LIMIT_8388608");
  }
}

/** Seal a complete Rust descriptor body; controls and capabilities are checked, not inferred from omissions. */
export function sealFullContract(body: FullBody | DeepReadonly<FullBody>) {
  boundDescriptor(body);
  return normalize(body, false, "full-1");
}

// Called only after JSON.parse and its depth/token preflight succeeded, so
// this walk needs to track paths and keys only.
function checkDuplicateKeys(source: string) {
  const tokens = source.matchAll(/"[^"]*"|[{}[\]:,]|[^ ,:{}[\]"]+/g);
  let current = tokens.next().value?.[0];
  function next() {
    current = tokens.next().value?.[0];
  }
  function value(p: string) {
    if ((current as string | undefined) === "{") {
      const seen = new Set<string>();
      next();
      while (current !== "}" && current !== undefined) {
        const key = current.slice(1, -1);
        const path = p + "." + key;
        if (seen.has(key)) throw new CompatibilityError("parse", path, "DUPLICATE");
        seen.add(key);
        next(); // colon
        next(); // value
        value(path);
        if ((current as string | undefined) !== ",") break;
        next();
      }
    } else if ((current as string | undefined) === "[") {
      next();
      let i = 0;
      while (current !== "]" && current !== undefined) {
        value(pathAt(p, i++));
        if ((current as string | undefined) !== ",") break;
        next();
      }
    }
    next();
  }
  value("$");
}

/** Accept only exact canonical text. The equality check also rejects duplicate JSON keys. */
export function parseFullContract(source: string) {
  return parseProfile(source, "full-1");
}
export function parseFastContract(source: string) {
  return parseProfile(source, "fast-1");
}
export function parseLiteral(value: Contract, profile: Contract["profile"]) {
  boundDescriptor(value);
  return parseProfile(canonical(value), profile);
}
export function parseProfile<P extends Contract["profile"]>(source: string, profile: P) {
  scan(source);
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (cause) {
    throw new CompatibilityError("parse", "$", "INVALID_JSON", cause);
  }
  checkDuplicateKeys(source);
  const result = normalize(value, true, profile);
  if (result.source !== source) throw new CompatibilityError("parse", "$", "NONCANONICAL_JSON");
  return result;
}

export type FastProjection = ReturnType<typeof parseFastContract>;
export type Projection = ReturnType<typeof parseProfile>;
export type FullProjection = ReturnType<typeof parseFullContract>;

function match(ok: boolean, path: string, reason: string): asserts ok {
  if (!ok) throw new CompatibilityError("negotiate", path, reason);
}

export function verifyFullProbe(bytes: Uint8Array, projection: Projection) {
  match(bytes.byteLength === 64, "$.probe", "PROBE_LENGTH");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  match(view.getUint32(0, true) === 0x32464642, "$.probe.magic", "PROBE_MAGIC");
  const versionKeys = ["abiVersion", "bffi", "wireVersion", "errorVersion", "profile"];
  (projection.contract.profile === "fast-1" ? [2, 4, 4, 3, 3] : fullVersions).forEach((version, i) =>
    match(view.getUint32(4 + 4 * i, true) === version, "$.probe." + versionKeys[i], "PROBE_VERSION"),
  );
  match(view.getBigUint64(24, true) === projection.mask, "$.probe.mask", "PROBE_MASK");
  const digest = Array.from(bytes.subarray(32), (byte) => byte.toString(16).padStart(2, "0")).join("");
  match("sha256:" + digest === projection.contract.contractHash, "$.probe.digest", "PROBE_DIGEST");
}

/** H can request a producer diagnostic capability before loading a library. */
export function requireFullCapabilities(projection: Projection, required: readonly string[]) {
  for (const capability of required)
    requireThat(projection.required.includes(capability), "$.required." + capability, "CAPABILITY_REQUIRED");
}

/** Exact declarations for H's single dlopen. The probe is not a control. */
export function fullBunSymbols(projection: Projection) {
  return Object.freeze(
    Object.fromEntries([
      [fullProbeDeclaration.symbol, fullProbeDeclaration.bun],
      ...projection.operations.map((op) => [op.symbol, op.bun] as const),
    ]),
  );
}
