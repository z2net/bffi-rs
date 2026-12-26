/** Static metadata only. This profile cannot describe a negotiated native ABI. */
import {
  BFFI_ABI_VERSION,
  OUT_NAMES,
  expectedOut,
  type OutName,
  type AbiName,
  type RetAbiName,
} from "#bffi/loader/schema-types.ts";
import { SchemaValidationError, type SchemaIssue } from "./schema.ts";
import { WireTypes } from "./wire-types.ts";

type Scalar = Exclude<OutName, "handle">;
export type WireV2 =
  | { kind: "scalar"; repr: Scalar }
  | { kind: "utf8" | "bytes" | "unit" }
  | { kind: "ref"; id: string }
  | { kind: "seq" | "option"; item: WireV2 };

type Row = Record<string, unknown>;
function fail(path: string, message: string): never {
  throw new SchemaValidationError([{ path, message }]);
}
function object(value: unknown, path: string, keys?: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "expected object");
  if (keys) {
    const allowed = keys.split(" ");
    for (const k of allowed) if (!Object.hasOwn(value, k)) fail(path + "." + k, "missing field");
    for (const k of Object.keys(value)) if (!allowed.includes(k)) fail(path + "." + k, "unknown field");
  }
  return value as Row;
}
function expect<T>(actual: unknown, expected: T, path: string): T {
  if (actual !== expected) fail(path, "expected " + JSON.stringify(expected));
  return expected;
}
function token(v: unknown, p: string): string {
  if (typeof v !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(v)) fail(p, "invalid identifier");
  return v;
}
function scalar(v: unknown, p: string): Scalar {
  if (typeof v !== "string" || !OUT_NAMES.has(v) || v === "handle") fail(p, "expected exact scalar width");
  return v as Scalar;
}
function list<T extends { id: string }>(
  v: unknown,
  p: string,
  read: (row: Row, path: string, id: string) => T,
  ordered = false,
): T[] {
  if (!Array.isArray(v)) fail(p, "expected array");
  const ids = new Set<string>();
  const items = Array.from(v, (entry, i) => {
    const path = p + "[" + i + "]";
    const row = object(entry, path);
    const id = token(row.id, path + ".id");
    if (ids.has(id)) fail(path + ".id", "duplicate id");
    ids.add(id);
    return read(row, path, id);
  });
  return ordered ? items : items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function ts(t: WireV2): string {
  switch (t.kind) {
    case "scalar":
      return t.repr === "bool" ? "boolean" : t.repr === "u64" || t.repr === "i64" ? "bigint" : "number";
    case "ref":
      return t.id;
    case "seq":
      return ts(t.item) + "[]";
    case "option":
      return ts(t.item) + " | null";
    case "utf8":
      return "string";
    case "bytes":
      return "Uint8Array";
    case "unit":
      return "void";
  }
}
function parameter(t: WireV2, p: string): AbiName {
  const optional = t.kind === "option";
  const inner = optional ? t.item : t;
  switch (inner.kind) {
    case "scalar":
      return !optional
        ? inner.repr
        : inner.repr === "i64"
          ? "opt_i64"
          : inner.repr === "u64"
            ? "opt_u64"
            : "opt_number";
    case "utf8":
      return "cstring";
    case "bytes":
      return optional ? "opt_ptr_len" : "ptr_len";
    case "ref":
    case "seq":
      return "ptr_len";
    default:
      return fail(p, "unsupported parameter");
  }
}

export function normalizeBody(raw: unknown, projection: "static" | "runtime" = "static") {
  const root = object(raw, "$", "bffi classes functions module moduleId profile sourceAbiVersion types");
  const bffi = expect(root.bffi, 2 as const, "$.bffi");
  const profile = expect(root.profile, "experimental-static-1" as const, "$.profile");
  const sourceAbiVersion = expect(root.sourceAbiVersion, BFFI_ABI_VERSION, "$.sourceAbiVersion");
  const module = token(root.module, "$.module");
  const moduleId = token(root.moduleId, "$.moduleId");
  const issues: SchemaIssue[] = [];
  const graph = new WireTypes(issues);
  const names = new Set<string>();
  if (!Array.isArray(root.types)) fail("$.types", "expected array");
  for (const [i, v] of root.types.entries()) {
    const p = "$.types[" + i + "]";
    const row = object(v, p);
    if (row.kind === "record" || row.kind === "enum") {
      const id = token(row.id, p + ".id");
      names.add(id);
      graph.declare(id, p + ".id");
    }
  }

  function wire(v: unknown, p: string, level: "outer" | "optional" | "element" = "outer"): WireV2 {
    const r = object(v, p);
    const kind = r.kind;
    switch (kind) {
      case "scalar":
        object(r, p, "kind repr");
        return { kind, repr: scalar(r.repr, p + ".repr") };
      case "bytes":
      case "utf8":
      case "unit":
        object(r, p, "kind");
        return { kind };
      case "ref": {
        object(r, p, "id kind");
        const id = token(r.id, p + ".id");
        if (!names.has(id)) fail(p + ".id", "unknown record or enum");
        return { id, kind };
      }
      case "seq":
      case "option": {
        object(r, p, "item kind");
        if (level === "element" || (level === "optional" && kind === "option"))
          fail(p, "unsupported nesting");
        const item = wire(r.item, p + ".item", kind === "seq" ? "element" : "optional");
        if (kind === "seq" && item.kind === "scalar" && item.repr === "u8") fail(p, "Vec<u8> requires bytes");
        return { item, kind };
      }
      default:
        return fail(p + ".kind", "unknown wire descriptor");
    }
  }

  const types = list(root.types, "$.types", (row, p, id) => {
    const kind = row.kind;
    if (kind !== "record" && kind !== "enum" && kind !== "error") fail(p + ".kind", "unknown declaration");
    function fields(value: unknown, at: string) {
      return list(
        value,
        at,
        (f, path, name) => {
          object(f, path, "id type");
          if (kind === "enum" && name === "kind") fail(path + ".id", "reserved discriminant");
          const type = wire(f.type, path + ".type");
          graph.check(
            path + ".type",
            ts(type),
            kind === "error" ? "error" : "field",
            kind === "error" ? undefined : id,
          );
          return { id: name, type };
        },
        true,
      );
    }
    if (kind === "record") {
      object(row, p, "fields id kind");
      return { fields: fields(row.fields, p + ".fields"), id, kind } as const;
    }
    object(row, p, "id kind variants");
    const codes = new Set<number>();
    const variants = list(row.variants, p + ".variants", (v, path, name) => {
      object(v, path, kind === "error" ? "code fields id" : "fields id");
      const payload = fields(v.fields, path + ".fields");
      if (kind === "enum") return { fields: payload, id: name };
      const code = v.code;
      if (
        typeof code !== "number" ||
        !Number.isInteger(code) ||
        code < 4096 ||
        code > 65535 ||
        codes.has(code)
      )
        fail(path + ".code", "invalid or duplicate user code");
      codes.add(code);
      return { code, fields: payload, id: name };
    });
    if (kind === "error" && !variants.length) fail(p + ".variants", "empty error");
    return { id, kind, variants } as const;
  });
  graph.checkCycles();

  const symbols = new Set<string>();
  function symbol(v: unknown, p: string) {
    const s = token(v, p);
    if (!/^bffi_[a-zA-Z0-9_]+$/.test(s) || symbols.has(s)) fail(p, "invalid or duplicate source symbol");
    symbols.add(s);
    return s;
  }
  function callable(r: Row, p: string, id: string, ctor?: string, method = false) {
    object(r, p, "fallible id mode params result symbol");
    const { mode, fallible } = r;
    if (typeof fallible !== "boolean") fail(p + ".fallible", "expected boolean");
    if (
      mode !== "sync" &&
      (ctor ||
        (method && !(projection === "runtime" && mode === "task")) ||
        (mode !== "task" && mode !== "stream"))
    )
      fail(p + ".mode", "unsupported callable mode");
    if (ctor && (id !== "constructor" || fallible)) fail(p, "invalid constructor");
    const params = list(
      r.params,
      p + ".params",
      (a, path, name) => {
        object(a, path, "abi access id type");
        const type = wire(a.type, path + ".type");
        if (mode === "task" && type.kind !== "scalar" && type.kind !== "bytes" && type.kind !== "utf8")
          fail(path + ".type", "unsupported task parameter");
        const abi = expect(a.abi, parameter(type, path + ".type"), path + ".abi");
        graph.check(path + ".type", ts(type), abi);
        const pointer = abi === "cstring" || abi === "ptr_len" || abi === "opt_ptr_len";
        const access = expect(
          a.access,
          pointer ? (mode === "task" ? "copy-before-return" : "borrow-call") : "value",
          path + ".access",
        );
        return { abi, access, id: name, type };
      },
      true,
    );
    const path = p + ".result";
    const ret = object(r.result, path, "abi out resource type");
    const type = wire(ret.type, path + ".type");
    if (ctor && (type.kind !== "scalar" || type.repr !== "u64"))
      fail(path + ".type", "expected instance u64");
    const abi: RetAbiName = ctor
      ? "handle"
      : mode === "task" || mode === "stream"
        ? mode
        : type.kind === "unit"
          ? "void"
          : type.kind === "scalar"
            ? type.repr
            : "buffer";
    expect(ret.abi, abi, path + ".abi");
    const out = expect(ret.out, expectedOut(abi) ?? null, path + ".out");
    const value = ts(type);
    graph.check(
      path + ".type",
      mode === "task"
        ? "Promise<" + value + ">"
        : mode === "stream"
          ? "AsyncIterableIterator<" + value + (fallible ? " | Error" : "") + ">"
          : value,
      abi,
    );
    const resource = ctor
      ? { classId: ctor, kind: "instance" }
      : abi === "buffer" || abi === "task" || abi === "stream"
        ? { kind: abi }
        : null;
    if (resource) {
      const rr = object(ret.resource, path + ".resource", ctor ? "classId kind" : "kind");
      expect(rr.kind, resource.kind, path + ".resource.kind");
      if (ctor) expect(rr.classId, ctor, path + ".resource.classId");
    } else expect(ret.resource, null, path + ".resource");
    return {
      fallible,
      id,
      mode,
      params,
      result: { abi, out, resource, type },
      symbol: symbol(r.symbol, p + ".symbol"),
    } as const;
  }
  const functions = list(root.functions, "$.functions", (r, p, id) => callable(r, p, id));
  const classes = list(root.classes, "$.classes", (r, p, id) => {
    object(r, p, "constructor fields id methods release");
    const c = object(r.constructor, p + ".constructor");
    const constructor = callable(c, p + ".constructor", token(c.id, p + ".constructor.id"), id);
    const fields = list(r.fields, p + ".fields", (f, path, name) => {
      object(f, path, "id out symbol");
      return { id: name, out: scalar(f.out, path + ".out"), symbol: symbol(f.symbol, path + ".symbol") };
    });
    const methods = list(r.methods, p + ".methods", (m, path, name) =>
      callable(m, path, name, undefined, true),
    );
    return { constructor, fields, id, methods, release: symbol(r.release, p + ".release") };
  });
  if (issues.length) throw new SchemaValidationError(issues);
  // Each projection above builds objects in ASCII key order. Values are
  // restricted to ASCII identifiers, closed literals, booleans, u32 and null.
  return { bffi, classes, functions, module, moduleId, profile, sourceAbiVersion, types };
}

function seal(input: unknown, source?: string) {
  const result = normalizeBody(input);
  if (source !== undefined && JSON.stringify(result) !== source) fail("$", "expected canonical Rust body");
  const contractHash = contractDigest(result);
  const { bffi, classes, ...rest } = result;
  return { bffi, classes, contractHash, ...rest };
}
export type ContractV2 = ReturnType<typeof seal>;

/** Finish the exact compact body from Rust. No v1 inference or native work. */
export function sealContractV2(source: string): string {
  const input: unknown = JSON.parse(source);
  return JSON.stringify(seal(input, source));
}

/** Validate parsed data and the digest. Returns a fresh normalized projection. */
export function validateContractV2(raw: unknown): ContractV2 {
  const { contractHash, ...input } = object(raw, "$");
  const result = seal(input);
  expect(contractHash, result.contractHash, "$.contractHash");
  return result;
}

/** Exact file form also excludes duplicate keys and alternative number spellings. */
export function parseContractV2(source: string): ContractV2 {
  const result = validateContractV2(JSON.parse(source));
  if (JSON.stringify(result) !== source) fail("$", "expected canonical v2 JSON");
  return result;
}

export function contractDigest(result: object) {
  return (
    "sha256:" +
    new Bun.CryptoHasher("sha256").update("bffi.contract.v2\0").update(JSON.stringify(result)).digest("hex")
  );
}
