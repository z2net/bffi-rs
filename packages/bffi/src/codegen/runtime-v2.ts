/** A bounded runtime reader, distinct from the non-loadable static profile. */
import { SchemaValidationError } from "./schema.ts";
import type { WireV2 } from "./schema-v2.ts";
import { contractDigest, normalizeBody } from "./schema-v2.ts";

export class CompatibilityError extends Error {
  constructor(
    readonly stage: "shape" | "semantics" | "canonical-hash" | "load" | "probe" | "negotiate",
    readonly reason: string,
    readonly path = "$",
    options?: ErrorOptions,
  ) {
    super(stage + " " + path + " " + reason, options);
    this.name = "CompatibilityError";
  }
}

export const metadataLimit = 8 * 1024 * 1024;
function requireThat(condition: unknown, path: string, reason = "UNSUPPORTED_DESCRIPTOR"): asserts condition {
  if (!condition) throw new CompatibilityError("semantics", reason, path);
}

function parse(source: string): Record<string, unknown> {
  // Canonical subset contains no escaped strings. Bound depth, object
  // count and token count before JSON.parse allocates the descriptor graph.
  if (typeof source !== "string" || source.length > metadataLimit || /[^\x20-\x7e]|\\/.test(source))
    throw new CompatibilityError("shape", "METADATA_LIMIT_OR_ENCODING");
  let depth = 0,
    quoted = false,
    nodes = 0;
  for (const c of source) {
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") depth--;
    if (c === "," || c === ":" || c === "[" || c === "{") nodes++;
    if (depth > 64 || depth < 0 || nodes > 262144) throw new CompatibilityError("shape", "METADATA_LIMIT");
  }
  try {
    const obj: unknown = JSON.parse(source);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, unknown>;
  } catch (cause) {
    throw new CompatibilityError("shape", "INVALID_JSON", "$", { cause });
  }
  throw new CompatibilityError("shape", "INVALID_ROOT");
}
function row(value: unknown, p: string): Record<string, unknown> {
  requireThat(value && typeof value === "object" && !Array.isArray(value), p);
  return value as Record<string, unknown>;
}
function token(value: unknown, p: string): string {
  requireThat(typeof value === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(value), p);
  return value;
}
function ordered<T extends { id: string }>(items: T[]) {
  return items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Walk only the bounded, closed projection to locate the first mismatch.
// Unknown values and payloads are never interpolated in diagnostics.
function difference(expected: unknown, actual: unknown, path: string): string | undefined {
  if (expected === actual) return;
  if (
    expected === null ||
    actual === null ||
    typeof expected !== "object" ||
    typeof actual !== "object" ||
    Array.isArray(expected) !== Array.isArray(actual)
  )
    return path;
  if (Object.keys(expected).length !== Object.keys(actual).length) return path;
  for (const key of Object.keys(expected)) {
    const child = path + (Array.isArray(expected) ? "[" + key + "]" : "." + key);
    if (!Object.hasOwn(actual, key)) return child;
    const result = difference(Reflect.get(expected, key), Reflect.get(actual, key), child);
    if (result) return result;
  }
}

/** Only this hashed constructor denotes a revocable native callable. */
export function isCallbackClass(c: { id: string; constructor: { symbol: unknown } }) {
  return c.constructor.symbol === "bffi_owner1_bind_" + c.id;
}

/** A push entry has only an owner-bound shim. Its symbol is part of the digest. */
export function isPush(f: { mode?: unknown; name?: unknown; symbol?: unknown }) {
  return f.mode === "stream" && typeof f.name === "string" && f.symbol === `bffi_owner1_call_push_${f.name}`;
}
/** Canonical, runtime-capable bounded-1 JSON only. */
export function runtimeContract(source: string) {
  const r = parse(source);
  requireThat(r.profile === "bounded-1", "$.profile", "PROFILE_MISMATCH");
  requireThat(
    r.bffi === 2 && r.abiVersion === 2 && r.wireVersion === 2 && r.errorVersion === 1,
    "$",
    "UNSUPPORTED_VERSION",
  );
  requireThat(Array.isArray(r.classes) && r.classes.length <= 1024, "$.classes");
  if (r.classes.length) return sealRuntime(typedBody(r), r, source);
  if (Array.isArray(r.functions) && r.functions.length) {
    const first = row(r.functions[0], "$.functions[0]");
    if (
      typeof first.mode === "string" &&
      typeof first.name === "string" &&
      (isPush(first) || first.symbol === `bffi_v2_${first.mode}_${first.name}`)
    )
      return sealRuntime(typedBody(r), r, source);
  }
  requireThat(Array.isArray(r.types) && r.types.length === 1, "$.types");
  const e = row(r.types[0], "$.types[0]");
  const family = token(e.id, "$.types[0].id");
  requireThat(
    e.kind === "error" && Array.isArray(e.variants) && e.variants.length > 0 && e.variants.length <= 256,
    "$.types[0].variants",
  );
  const scalar = { kind: "scalar", repr: "u64" } as const;
  const variants = ordered(
    e.variants.map((v: unknown, i: number) => {
      const p = "$.types[0].variants[" + i + "]";
      const variant = row(v, p);
      const id = token(variant.id, p + ".id");
      const code = variant.code;
      requireThat(
        typeof code === "number" && Array.isArray(variant.fields) && variant.fields.length <= 16,
        p,
      );
      const fields = variant.fields.map((f: unknown, j: number) => {
        const at = p + ".fields[" + j + "]";
        const key = token(row(f, at).id, at + ".id");
        return { id: key, name: key, type: scalar };
      });
      return { code, fields, id, name: id };
    }),
  );
  const types = [{ id: family, kind: "error", name: family, variants }];
  requireThat(
    Array.isArray(r.functions) && r.functions.length > 0 && r.functions.length <= 1024,
    "$.functions",
  );
  const capabilities = new Set(["bounded", "error-frame", "typed-wire"]);
  const functions = ordered(
    r.functions.map((v: unknown, i: number) => {
      const p = "$.functions[" + i + "]";
      const f = row(v, p);
      const id = token(f.id, p + ".id");
      requireThat(
        /^[a-zA-Z_][a-zA-Z0-9_]{0,119}$/.test(id) &&
          ![
            "pump",
            "async_attach",
            "async_cancel",
            "async_discard",
            "stream_next",
            "stream_drop",
            "stream_set_wake",
          ].includes(id),
        p + ".id",
      );
      const mode = f.mode;
      requireThat(mode === "sync" || mode === "task" || mode === "stream", p + ".mode");
      if (mode === "task") capabilities.add("async");
      if (mode === "stream") {
        capabilities.add("stream");
        capabilities.add("wake-revoke");
      }
      const resource =
        mode === "sync"
          ? null
          : {
              classId: null,
              kind: mode,
              owner: "caller",
              release: mode === "task" ? "attach-or-discard" : "drop-or-terminal",
            };
      return {
        failures: [family],
        id,
        itemFailures: mode === "stream" ? [family] : [],
        mode,
        name: id,
        params: [{ abi: "u64", access: "value", id: "id", name: "id", type: scalar }],
        result: {
          abi: mode === "sync" ? "u32" : mode,
          out: mode === "sync" ? "u32" : "handle",
          resource,
          type: { kind: "scalar", repr: "u32" },
        },
        symbol: "bffi_v2_" + id,
      } as const;
    }),
  );
  const module = token(r.module, "$.module"),
    moduleId = token(r.moduleId, "$.moduleId");
  const required = [...capabilities].toSorted();
  requireThat(JSON.stringify(required) === JSON.stringify(r.required), "$.required", "CAPABILITY_REQUIRED");
  // Share the static IR graph and ABI checks. Validate the exact runtime
  // projection separately by comparing every byte, including error bindings.
  try {
    normalizeBody({
      bffi: 2,
      profile: "experimental-static-1",
      sourceAbiVersion: 1,
      module,
      moduleId,
      classes: [],
      types: [
        {
          id: family,
          kind: "error",
          variants: variants.map(({ code, id, fields }) => ({
            id,
            code,
            fields: fields.map(({ id: key, type }) => ({ id: key, type })),
          })),
        },
      ],
      functions: functions.map(({ id, mode, symbol, params, result }) => ({
        id,
        mode,
        symbol,
        fallible: true,
        params: params.map(({ id: key, abi, access, type }) => ({ id: key, abi, access, type })),
        result: { ...result, resource: result.resource ? { kind: mode } : null },
      })),
    });
  } catch (cause) {
    throw new CompatibilityError("semantics", "INVALID_IR", "$", { cause });
  }
  const body = {
    abiVersion: 2,
    bffi: 2,
    classes: [],
    errorVersion: 1,
    functions,
    module,
    moduleId,
    profile: "bounded-1",
    required,
    types,
    wireVersion: 2,
  } as const;
  return sealRuntime(body, r, source);
}
function sealRuntime<T extends { abiVersion: number; bffi: number; classes: readonly unknown[] }>(
  body: T,
  r: Record<string, unknown>,
  source: string,
) {
  const { abiVersion, bffi, classes, ...rest } = body;
  const contractHash = contractDigest(body);
  const result = { abiVersion, bffi, classes, contractHash, ...rest };
  const expected = { ...result, contractHash: r.contractHash };
  if (JSON.stringify(expected) !== source)
    throw new CompatibilityError(
      "semantics",
      "UNSUPPORTED_DESCRIPTOR_OR_NONCANONICAL",
      difference(expected, r, "$"),
    );
  if (r.contractHash !== contractHash)
    throw new CompatibilityError("canonical-hash", "CONTRACT_HASH_MISMATCH", "$.contractHash");
  return Object.assign(result, body);
}
export type RuntimeContract = ReturnType<typeof runtimeContract>;

// The last public overload accepts Owner without the loader-only typed flag.
function loadSignature(ownerRequired: boolean) {
  const owner = "Parameters<typeof loadRuntimeV2>[2]";
  const parameter = ownerRequired ? `options: NonNullable<${owner}>` : `options?: ${owner}`;
  return `export function load(library: string, ${parameter}) {`;
}

/** Generated bindings select the same checked implementation as generic callers. */
export function renderRuntimeV2(source: string) {
  const contract = runtimeContract(source);
  if (isTyped(contract)) return renderTyped(contract, source);
  const types = contract.functions.map(
    (f) =>
      JSON.stringify(f.id) +
      ": (id: bigint) => " +
      (f.mode === "sync"
        ? "number"
        : f.mode === "task"
          ? "TaskV2"
          : "AsyncIterableIterator<number | NativeErrorV2>"),
  );
  return [
    'import { loadRuntimeV2, type NativeErrorV2, type TaskV2 } from "@z2net/bffi";',
    "export const metadata = " + JSON.stringify(source) + ";",
    "export type Functions = { " + types.join("; ") + " };",
    loadSignature(false),
    "  const api = loadRuntimeV2(metadata, library, options);",
    "  return { ...api, functions: api.functions as Functions };",
    "}",
    "",
  ].join("\n");
}

const named = (f: { id: string; type: WireV2 }) => ({ id: f.id, name: f.id, type: f.type });

// The typed projection uses the ADR's existing
// typed-wire bit plus the exact symbol set and digest, never a guessed bit.
function typedBody(r: Record<string, unknown>) {
  requireThat(Array.isArray(r.types) && r.types.length <= 1024, "$.types");
  requireThat(
    Array.isArray(r.functions) &&
      (r.functions.length > 0 || (Array.isArray(r.classes) && r.classes.length > 0)) &&
      r.functions.length <= 1024,
    "$.functions",
  );
  const names = new Map<string, string>();
  const exports = new Set<string>();
  const channels = new Map<string, { failures: string[]; itemFailures: string[] }>();
  const capabilities = new Set(["bounded", "error-frame", "typed-wire"]);
  function checkCall(item: unknown, p: string, cls?: string, ctor = false) {
    const f = row(item, p),
      id = token(f.id, p + ".id"),
      name = token(f.name, p + ".name");
    requireThat(/^[a-zA-Z_][a-zA-Z0-9_]{0,111}$/.test(name) && name !== "__proto__", p + ".name");
    if (!cls) {
      requireThat(!exports.has(name), p + ".name");
      exports.add(name);
      names.set(id, name);
    } else requireThat(name === id, p + ".name");
    requireThat(Array.isArray(f.params) && f.params.length <= 16, p + ".params");
    const params = f.params.map((v: unknown, j: number) => {
      const { abi, access, id: key, type } = row(v, p + ".params[" + j + "]");
      return { abi, access, id: key, type };
    });
    const { abi, out, type } = row(f.result, p + ".result");
    const mode = f.mode;
    requireThat(mode === "task" || mode === "stream" || mode === "sync", p + ".mode");
    if (mode === "task") capabilities.add("async");
    if (mode === "stream") {
      requireThat(!["next", "drop", "set_wake"].includes(name), p + ".symbol");
      capabilities.add("stream");
      capabilities.add("wake-revoke");
    }
    function ids(v: unknown, key: string, min: number, max: number) {
      requireThat(Array.isArray(v) && v.length >= min && v.length <= max, p + key);
      return v.map((e: unknown) => token(e, p + key + "[0]"));
    }
    const failures = ids(f.failures, ".failures", mode === "sync" ? 0 : 1, 1);
    const n = Number(mode === "stream");
    channels.set(cls ? cls + ":" + id : id, {
      failures,
      itemFailures: ids(f.itemFailures, ".itemFailures", n, n),
    });
    return {
      fallible: failures.length > 0,
      id,
      mode,
      params,
      result: {
        abi,
        out,
        resource: ctor
          ? { classId: cls, kind: "instance" }
          : abi === "buffer" || mode !== "sync"
            ? { kind: abi }
            : null,
        type,
      },
      symbol: cls
        ? ctor
          ? (isCallbackClass({ id: cls, constructor: { symbol: f.symbol } })
              ? "bffi_owner1_bind_"
              : "bffi_owner1_new_") + cls
          : (mode === "task" ? "bffi_owner1_task_" : "bffi_owner1_method_") + cls + "_" + name
        : isPush(f)
          ? `bffi_owner1_call_push_${name}`
          : `bffi_v2_${mode}_${name}`,
    };
  }
  const checked = r.functions.map((v: unknown, i: number) => checkCall(v, "$.functions[" + i + "]"));
  requireThat(Array.isArray(r.classes), "$.classes");
  const classRows = r.classes.map((raw: unknown, i: number) => {
    capabilities.add("classes");
    const p = "$.classes[" + i + "]",
      c = row(raw, p),
      id = token(c.id, p + ".id");
    requireThat(/^[a-zA-Z_][a-zA-Z0-9_]{0,87}$/.test(id) && id !== "__proto__", p + ".id");
    const used = new Set(["release", "constructor", "then", "__proto__"]);
    function member(v: unknown, at: string) {
      const key = token(row(v, at).id, at + ".id");
      requireThat(!used.has(key), at + ".id");
      used.add(key);
      return key;
    }
    requireThat(Array.isArray(c.fields) && c.fields.length <= 1024, p + ".fields");
    requireThat(Array.isArray(c.methods) && c.methods.length <= 1024, p + ".methods");
    return {
      id,
      constructor: checkCall(c.constructor, p + ".constructor", id, true),
      fields: c.fields.map((v: unknown, k: number) => {
        const at = p + ".fields[" + k + "]",
          key = member(v, at);
        return { id: key, out: row(v, at).out, symbol: "bffi_owner1_get_" + id + "_" + key };
      }),
      methods: c.methods.map((v: unknown, k: number) => {
        const at = p + ".methods[" + k + "]";
        member(v, at);
        return checkCall(v, at, id);
      }),
      release: "bffi_owner1_release_" + id,
    };
  });
  const typeNames = new Map<string, string>();
  const publicTypes = new Set<string>();
  const declarations = r.types.map((value: unknown, i: number) => {
    const at = "$.types[" + i + "]";
    const t = row(value, at);
    const id = token(t.id, at + ".id"),
      name = token(t.name, at + ".name");
    requireThat(!publicTypes.has(name), at + ".name");
    publicTypes.add(name);
    typeNames.set(id, name);
    function fields(items: unknown, path: string) {
      requireThat(Array.isArray(items) && items.length <= 1024, path);
      return items.map((v: unknown, j: number) => {
        const f = row(v, path + "[" + j + "]");
        return { id: f.id, type: f.type };
      });
    }
    if (t.kind === "record") return { fields: fields(t.fields, at + ".fields"), id, kind: t.kind };
    requireThat(
      (t.kind === "enum" || t.kind === "error") &&
        Array.isArray(t.variants) &&
        t.variants.length > 0 &&
        t.variants.length <= (t.kind === "error" ? 256 : 1024),
      at,
    );
    return {
      id,
      kind: t.kind,
      variants: t.variants.map((v: unknown, j: number) => {
        const path = at + ".variants[" + j + "]";
        const variant = row(v, path);
        return {
          ...(t.kind === "error" ? { code: variant.code } : {}),
          fields: fields(variant.fields, path + ".fields"),
          id: variant.id,
        };
      }),
    };
  });
  let normalized: ReturnType<typeof normalizeBody>;
  try {
    normalized = normalizeBody(
      {
        bffi: 2,
        classes: classRows,
        functions: checked,
        module: r.module,
        moduleId: r.moduleId,
        profile: "experimental-static-1",
        sourceAbiVersion: 1,
        types: declarations,
      },
      "runtime",
    );
  } catch (cause) {
    throw new CompatibilityError(
      "semantics",
      "INVALID_IR",
      cause instanceof SchemaValidationError ? cause.issues[0]?.path : "$",
      { cause },
    );
  }
  const { module, moduleId } = normalized;
  const types = normalized.types.map((t) => {
    const name = typeNames.get(t.id) ?? t.id;
    if (t.kind === "record") return { fields: t.fields.map(named), id: t.id, kind: t.kind, name } as const;
    return {
      id: t.id,
      kind: t.kind,
      name,
      variants: t.variants.map((v) => {
        if (t.kind === "error") {
          requireThat(
            v.fields.length <= 16 &&
              v.fields.every((x) => ["scalar", "utf8", "bytes", "ref"].includes(x.type.kind)),
            "$.types." + t.id + "." + v.id,
          );
        }
        return {
          ...("code" in v ? { code: v.code } : {}),
          fields: v.fields.map(named),
          id: v.id,
          name: v.id,
        };
      }),
    } as const;
  });
  let entries = 0;
  for (const t of types) {
    const count =
      t.kind === "record" ? t.fields.length : t.variants.reduce((n, v) => n + 1 + v.fields.length, 0);
    requireThat(count <= 1024, "$.types", "METADATA_LIMIT");
    entries += count;
  }
  const families = new Set(types.filter((t) => t.kind === "error").map((t) => t.id));
  function project(
    { id, params, result, symbol, mode }: (typeof normalized.functions)[number],
    path: string,
    cls?: string,
    ctor = false,
  ) {
    const binding = channels.get(cls ? cls + ":" + id : id);
    requireThat(binding, path);
    if (cls) {
      requireThat(
        params.every((p) => p.type.kind === "scalar"),
        path + ".params",
      );
      requireThat(
        result.type.kind === "scalar" || (mode === "sync" && result.type.kind === "unit"),
        path + ".result",
      );
    }
    for (const key of ["failures", "itemFailures"] as const)
      requireThat(
        binding[key].every((k) => families.has(k)),
        path + "." + key,
      );
    if (mode === "stream")
      requireThat(!["seq", "option", "unit"].includes(result.type.kind), path + ".result.type");
    entries += params.length;
    const { abi, out, type } = result;
    return {
      failures: binding.failures,
      id,
      itemFailures: binding.itemFailures,
      mode,
      name: cls ? id : (names.get(id) ?? id),
      params: params.map((a) => ({ abi: a.abi, access: a.access, id: a.id, name: a.id, type: a.type })),
      result: {
        abi,
        out,
        resource: ctor
          ? { classId: cls, kind: "instance", owner: "caller", release: "class-release" }
          : mode !== "sync"
            ? {
                classId: null,
                kind: mode,
                owner: "caller",
                release: mode === "task" ? "attach-or-discard" : "drop-or-terminal",
              }
            : abi === "buffer"
              ? { classId: null, kind: "buffer", owner: "caller", release: "types-free" }
              : null,
        type,
      },
      symbol,
    } as const;
  }
  const functions = normalized.functions.map((f, i) => project(f, "$.functions[" + i + "]"));
  const classes = normalized.classes.map(({ constructor, fields, id, methods, release }, i) => {
    const path = "$.classes[" + i + "]";
    entries += 1 + fields.length + methods.length;
    if (isCallbackClass({ id, constructor })) {
      requireThat(!fields.length, path + ".fields");
      const method = methods[0];
      requireThat(
        methods.length === 1 && method?.id === "invoke" && method.mode === "sync" && method.fallible,
        path + ".methods",
      );
    }
    return {
      constructor: project(constructor, path + ".constructor", id, true),
      fields: fields.map(({ id: key, out, symbol }) => ({
        id: key,
        name: key,
        out,
        symbol,
        type: { kind: "scalar" as const, repr: out },
      })),
      id,
      methods: methods.map((m, k) => project(m, path + ".methods[" + k + "]", id)),
      name: id,
      release,
    };
  });
  requireThat(entries <= 8192, "$", "METADATA_LIMIT");
  return {
    abiVersion: 2,
    bffi: 2,
    classes,
    errorVersion: 1,
    functions,
    module,
    moduleId,
    profile: "bounded-1",
    required: [...capabilities].toSorted(),
    types,
    wireVersion: 2,
  } as const;
}
export type SyncContract = ReturnType<typeof typedBody> & { contractHash: string };
export function isTyped(m: RuntimeContract): m is SyncContract {
  const f = m.functions[0];
  return m.classes.length > 0 || (!!f && (isPush(f) || f.symbol === `bffi_v2_${f.mode}_${f.name}`));
}

function renderTyped(c: SyncContract, source: string) {
  const refs = new Map(c.types.map((t, i) => [t.id, "Value" + i]));
  function ts(t: WireV2): string {
    switch (t.kind) {
      case "unit":
        return "void";
      case "bytes":
        return "Uint8Array";
      case "utf8":
        return "string";
      case "scalar":
        return t.repr === "bool" ? "boolean" : t.repr === "u64" || t.repr === "i64" ? "bigint" : "number";
      case "ref":
        return refs.get(t.id) ?? "never";
      case "seq":
        return "Array<" + ts(t.item) + ">";
      case "option":
        return ts(t.item) + " | null";
    }
  }
  const fields = (a: readonly { id: string; type: WireV2 }[]) =>
    a.map((f) => JSON.stringify(f.id) + ":" + ts(f.type)).join("; ");
  const values = c.types.filter((t) => t.kind !== "error");
  const errors = c.types
    .filter((t) => t.kind === "error")
    .flatMap((t) =>
      (t.variants ?? []).map(
        (v) =>
          `{ errorId: ${JSON.stringify(t.id)}; code: ${v.code}; name: ${JSON.stringify(v.id)}; payload: ${v.fields.length ? "[" + v.fields.map((x) => ts(x.type)).join(", ") + "]" : "undefined"} }`,
      ),
    );
  const declarations = values.map((t) => {
    const body =
      t.kind === "record"
        ? "{" + fields(t.fields) + "}"
        : t.variants
            .map((v) =>
              t.variants.every((x) => !x.fields.length)
                ? JSON.stringify(v.id)
                : "{kind:" + JSON.stringify(v.id) + ";" + fields(v.fields) + "}",
            )
            .join(" | ");
    return "type " + refs.get(t.id) + " = " + (body || "never") + ";";
  });
  const args = (f: SyncContract["functions"][number]) =>
    f.params.map((p, i) => "a" + i + ": " + ts(p.type)).join(", ");
  const classes = c.classes.map((cls) => {
    const members = [
      ...cls.fields.map((f) => "readonly " + JSON.stringify(f.name) + ": " + ts(f.type)),
      ...cls.methods.map((m) => {
        const result = ts(m.result.type);
        if (isCallbackClass(cls))
          return "readonly " + JSON.stringify(m.name) + ": (" + args(m) + ") => " + result;
        return (
          JSON.stringify(m.name) +
          "(" +
          args(m) +
          "): " +
          (m.mode === "task" ? "TaskV2<" + result + ">" : result)
        );
      }),
      ...(isCallbackClass(cls) ? ["revoke(): void"] : []),
      "release(): void",
      "[Symbol.dispose](): void",
    ];
    return (
      JSON.stringify(cls.name) + ": new (" + args(cls.constructor) + ") => { " + members.join("; ") + " }"
    );
  });
  const signatures = c.functions.map(
    (f) =>
      JSON.stringify(f.name) +
      ": (" +
      f.params.map((p, i) => "a" + i + ": " + ts(p.type)).join(", ") +
      ") => " +
      (f.mode === "task"
        ? "TaskV2<" + ts(f.result.type) + ">"
        : f.mode === "stream"
          ? "AsyncIterableIterator<" +
            ts(f.result.type) +
            " | Extract<ApplicationError, {errorId:" +
            JSON.stringify(f.itemFailures[0]) +
            "}>>"
          : ts(f.result.type)),
  );
  return [
    errors.length
      ? `import { loadRuntimeV2, type NativeErrorV2${c.required.includes("async") ? ", type TaskV2" : ""} } from "@z2net/bffi";`
      : 'import { loadRuntimeV2 } from "@z2net/bffi";',
    ...(errors.length
      ? ["export type ApplicationError = NativeErrorV2<unknown[]> & (" + errors.join(" | ") + ");"]
      : []),
    "export const metadata = " + JSON.stringify(source) + ";",
    ...declarations,
    "export type Types = { " +
      values.map((t) => JSON.stringify(t.name) + ": " + refs.get(t.id)).join("; ") +
      " };",
    "export type Functions = { " + signatures.join("; ") + " };",
    ...(classes.length ? ["export type Classes = { " + classes.join("; ") + " };"] : []),
    loadSignature(classes.length > 0 || c.functions.some(isPush)),
    "  const api = options ? loadRuntimeV2(metadata, library, { ...options, typed: true }) : loadRuntimeV2(metadata, library, { typed: true });",
    classes.length
      ? "  return { ...api, functions: api.functions as Functions, classes: api.classes as Classes };"
      : "  return { ...api, functions: api.functions as Functions };",
    "}",
    "",
  ].join("\n");
}
