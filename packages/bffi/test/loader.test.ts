/**
 * Unit tests for the loader package: wire codec round-trips against
 * the Rust-side vectors (bffi-async tests), declaration building,
 * argument encoding rules (null for empty buffers, bool coercion)
 * and the API factory over a mock symbol table.
 *
 * Run with `bun test packages/bffi`.
 */
import { describe, expect, test } from "bun:test";

import {
  TAG_BOOL,
  TAG_BYTES,
  TAG_F64,
  TAG_I32,
  TAG_I64,
  TAG_STR,
  TAG_UNIT,
  BFFI_ABI_VERSION,
  type ModuleJson,
  assertSchema,
  buildDeclarations,
  createApiFromLib,
  decodeValue,
  encodeArgs,
  encodeValue,
} from "#bffi";
import { ptr } from "bun:ffi";

// ---------------------------------------------------------------------------
// wire codec
// ---------------------------------------------------------------------------

describe("wire codec", () => {
  test("decodes the rust-side vector bytes", () => {
    // Vectors mirror bffi-async/src/value.rs tests (little-endian).
    expect(decodeValue(new Uint8Array([TAG_UNIT]))).toBeUndefined();
    expect(decodeValue(new Uint8Array([TAG_I32, 0xfe, 0xff, 0xff, 0xff]))).toBe(-2);
    expect(decodeValue(new Uint8Array([TAG_I64, 1, 0, 0, 0, 0, 0, 0, 0]))).toBe(1n);
    expect(decodeValue(new Uint8Array([TAG_F64, 0, 0, 0, 0, 0, 0, 0xf8, 0x3f]))).toBe(1.5);
    expect(decodeValue(new Uint8Array([TAG_BOOL, 1]))).toBe(true);
    expect(decodeValue(new Uint8Array([TAG_BOOL, 0]))).toBe(false);
    expect(decodeValue(new Uint8Array([TAG_STR, 3, 0, 0, 0, 0x68, 0x65, 0x79]))).toBe("hey");
    expect(decodeValue(new Uint8Array([TAG_BYTES, 2, 0, 0, 0, 9, 8]))).toEqual(new Uint8Array([9, 8]));
  });

  test("encode/decode round-trips every value kind", () => {
    const values: Parameters<typeof encodeValue>[1][] = [
      undefined,
      -2,
      1.5,
      9007199254740993n,
      -9223372036854775808n,
      -1n,
      18446744073709551615n,
      true,
      false,
      "hey \u{1F600}",
      new Uint8Array([9, 8]),
    ];
    for (const value of values) {
      const out: number[] = [];
      encodeValue(out, value);
      expect(decodeValue(new Uint8Array(out))).toEqual(value);
    }
  });

  test("encodeArgs concatenates records; empty args are a unit record", () => {
    expect([...encodeArgs([])]).toEqual([TAG_UNIT]);
    const bytes = encodeArgs([1, true]);
    expect(decodeValue(bytes.subarray(0, 5))).toBe(1);
    expect(decodeValue(bytes.subarray(5))).toBe(true);
  });

  test("rejects out-of-range values, unknown tags and truncated payloads", () => {
    expect(() => encodeArgs([18446744073709551616n])).toThrow(/out of range/);
    expect(() => encodeArgs([-9223372036854775809n])).toThrow(/out of range/);
    expect(() => decodeValue(new Uint8Array([TAG_BOOL]))).toThrow(/truncated/);
    expect(() => decodeValue(new Uint8Array([TAG_STR, 1, 0, 0, 0, 255]))).toThrow();
    expect(decodeValue(encodeArgs(["\ufeffhello"]))).toBe("\ufeffhello");
    expect(() => decodeValue(new Uint8Array([255]))).toThrow(/unknown wire value tag/);
    expect(() => decodeValue(new Uint8Array())).toThrow(/truncated wire payload/);
  });
});

// ---------------------------------------------------------------------------
// declaration building
// ---------------------------------------------------------------------------

const FIXTURE = {
  bffi: 1,
  module: "matrix",
  functions: [
    {
      name: "add",
      export: "bffi_add",
      docs: ["Adds two numbers."],
      params: [
        { name: "a", ts: "number", abi: "u32" },
        { name: "b", ts: "number", abi: "u32" },
      ],
      ret: { ts: "number", abi: "u32" },
      out: "u32",
    },
    {
      name: "shout",
      export: "bffi_shout",
      docs: [],
      params: [{ name: "name", ts: "string", abi: "cstring" }],
      ret: { ts: "string", abi: "buffer" },
      out: "handle",
    },
    {
      name: "echo",
      export: "bffi_echo",
      docs: [],
      params: [{ name: "data", ts: "Uint8Array", abi: "ptr_len" }],
      ret: { ts: "Uint8Array", abi: "buffer" },
      out: "handle",
    },
    {
      name: "greet",
      export: "bffi_greet",
      docs: [],
      params: [{ name: "who", ts: "string | null", abi: "cstring" }],
      ret: { ts: "string", abi: "buffer" },
      out: "handle",
    },
    {
      name: "scale",
      export: "bffi_scale",
      docs: [],
      params: [{ name: "w", ts: "number | null", abi: "opt_number" }],
      ret: { ts: "number", abi: "u32" },
      out: "u32",
    },
    {
      name: "bump",
      export: "bffi_bump",
      docs: [],
      params: [{ name: "v", ts: "bigint | null", abi: "opt_u64" }],
      ret: { ts: "bigint", abi: "u64" },
      out: "u64",
    },
    {
      name: "measure",
      export: "bffi_measure",
      docs: [],
      params: [{ name: "data", ts: "Uint8Array | null", abi: "opt_ptr_len" }],
      ret: { ts: "bigint", abi: "u64" },
      out: "u64",
    },
    {
      name: "touch",
      export: "bffi_touch",
      docs: [],
      params: [{ name: "flag", ts: "boolean", abi: "bool" }],
      ret: { ts: "void", abi: "void" },
    },
    {
      name: "outline",
      export: "bffi_outline",
      docs: [],
      params: [{ name: "shape", ts: "Shape", abi: "ptr_len" }],
      ret: { ts: "number", abi: "f64" },
      out: "f64",
    },
    {
      name: "shapeOf",
      export: "bffi_shape_of",
      docs: [],
      params: [{ name: "case", ts: "number", abi: "f64" }],
      ret: { ts: "Shape", abi: "buffer" },
      out: "handle",
    },
  ],
  enums: [
    {
      name: "Shape",
      docs: [],
      variants: [
        { name: "Circle", docs: [], fields: [{ name: "_0", docs: [], ts: "number" }] },
        {
          name: "Rect",
          docs: [],
          fields: [
            { name: "w", docs: [], ts: "number" },
            { name: "h", docs: [], ts: "number" },
          ],
        },
        { name: "Nothing", docs: [] },
      ],
    },
  ],
  classes: [
    {
      name: "counter",
      release: "bffi_counter_release",
      docs: [],
      constructor: {
        name: "constructor",
        export: "bffi_counter_new",
        docs: [],
        params: [{ name: "start", ts: "number", abi: "u32" }],
        ret: { ts: "bigint", abi: "handle" },
        out: "handle",
      },
      fields: [
        {
          name: "value",
          export: "bffi_counter_value_get",
          docs: [],
          ts: "number",
          out: "u32",
        },
      ],
      methods: [
        {
          name: "increment",
          export: "bffi_counter_increment",
          docs: [],
          params: [],
          ret: { ts: "number", abi: "u32" },
          out: "u32",
        },
      ],
    },
  ],
} as const satisfies ModuleJson;

describe("buildDeclarations", () => {
  test("maps abi names onto bun:ffi spellings", () => {
    const declarations = buildDeclarations(FIXTURE);
    expect(declarations.bffi_add).toEqual({ args: ["u32", "u32", "pointer"], returns: "u32" });
    expect(declarations.bffi_shout).toEqual({ args: ["cstring", "pointer"], returns: "u32" });
    expect(declarations.bffi_echo).toEqual({ args: ["ptr", "u64", "pointer"], returns: "u32" });
    // bool crosses as u8; unit returns have no out-parameter.
    expect(declarations.bffi_touch).toEqual({ args: ["u8"], returns: "u32" });
    // Class members receive the instance handle first.
    expect(declarations.bffi_counter_new).toEqual({ args: ["u32", "pointer"], returns: "u32" });
    expect(declarations.bffi_counter_value_get).toEqual({
      args: ["u64", "pointer"],
      returns: "u32",
    });
    expect(declarations.bffi_counter_increment).toEqual({
      args: ["u64", "pointer"],
      returns: "u32",
    });
    expect(declarations.bffi_counter_release).toEqual({ args: ["u64"], returns: "u32" });
    // The optional-parameter shapes expand through the same table.
    expect(declarations.bffi_scale).toEqual({ args: ["f64", "u8", "pointer"], returns: "u32" });
    expect(declarations.bffi_measure).toEqual({
      args: ["ptr", "u64", "u8", "pointer"],
      returns: "u32",
    });
  });

  test("rejects unknown schema versions and duplicate exports", () => {
    expect(() => buildDeclarations({ ...FIXTURE, bffi: 2 })).toThrow(/unsupported bffi loader schema/);
    const dupe = {
      ...FIXTURE,
      functions: [...FIXTURE.functions, { ...FIXTURE.functions[0], name: "again", export: "bffi_add" }],
    } satisfies ModuleJson;
    expect(() => buildDeclarations(dupe)).toThrow(/duplicate export symbol/);
  });
});

// ---------------------------------------------------------------------------
// API factory over a mock library
// ---------------------------------------------------------------------------

/** A mock dlopen table implementing the FIXTURE ABI in plain JS.
 * Byte payloads hand out REAL pointers (`bun:ffi ptr`) so the
 * `readPointer` path is exercised end-to-end. The mock is typed
 * concretely; the `FfiLib` cast happens at the single call site. */
function mockLib() {
  const payloads: { bytes: Uint8Array; pointer: number }[] = [];
  const counter = { value: 0 };
  let alive = false;
  const store = (bytes: Uint8Array): bigint => {
    payloads.length = 0;
    payloads.push({ bytes, pointer: ptr(bytes) });
    return 1n;
  };
  return {
    bffi_error_take_last: () => null,
    bffi_error_name: () => 0,
    bffi_error_message_len: () => 0,
    bffi_error_message_ptr: () => null,
    bffi_error_cause_len: () => 0,
    bffi_error_cause_ptr: () => null,
    bffi_error_free: () => 0,
    bffi_buffer_length: () => payloads[0]?.bytes.length ?? 0,
    bffi_buffer: () => payloads[0]?.pointer ?? null,
    bffi_types_free: () => 0,
    bffi_add: (a: number, b: number, out: Uint32Array) => {
      out[0] = (a as number) + (b as number);
      return 0;
    },
    bffi_shout: (_name: string, out: BigUint64Array) => {
      out[0] = store(new TextEncoder().encode("HELLO!"));
      return 0;
    },
    bffi_echo: (data: unknown, len: bigint, out: BigUint64Array) => {
      void data;
      out[0] = store(new Uint8Array(Number(len)));
      return 0;
    },
    bffi_touch: (flag: number) => {
      if (flag !== 0) {
        return 11; // InvalidArgument: surfaces as a thrown Error.
      }
      return 0;
    },
    bffi_outline: (_data: unknown, len: bigint, out: Float64Array) => {
      // Echoes the encoded payload length: the kind-envelope layout
      // (TAG_RECORD + count + TAG_STR kind + fields) is byte-counted
      // in the assertions.
      out[0] = Number(len);
      return 0;
    },
    bffi_shape_of: (selectedCase: number, out: BigUint64Array) => {
      const bytes: number[] = [];
      if (selectedCase === 0) {
        encodeValue(bytes, { fields: ["Nothing"] });
      } else if (selectedCase === 1) {
        encodeValue(bytes, { fields: ["Circle", 2.5] });
      } else {
        encodeValue(bytes, { fields: ["Rect", 2, 3] });
      }
      out[0] = store(new Uint8Array(bytes));
      return 0;
    },
    bffi_greet: (who: string | null, out: BigUint64Array) => {
      out[0] = store(new TextEncoder().encode(who === null ? "none" : `hi ${who}`));
      return 0;
    },
    bffi_scale: (val: number, flag: number, out: Uint32Array) => {
      out[0] = flag === 0 ? 0 : (val as number) * 2;
      return 0;
    },
    bffi_bump: (val: bigint, flag: number, out: BigUint64Array) => {
      out[0] = flag === 0 ? 0n : (val as bigint) + 1n;
      return 0;
    },
    bffi_measure: (data: unknown, len: bigint, flag: number, out: BigUint64Array) => {
      void data;
      out[0] = flag === 0 ? 18446744073709551615n : BigInt(len);
      return 0;
    },
    bffi_counter_new: (start: number, out: BigUint64Array) => {
      counter.value = start as number;
      alive = true;
      out[0] = 7n;
      return 0;
    },
    bffi_counter_value_get: (handle: bigint, out: Uint32Array) => {
      expect(handle).toBe(7n);
      out[0] = counter.value;
      return 0;
    },
    bffi_counter_increment: (handle: bigint, out: Uint32Array) => {
      expect(handle).toBe(7n);
      counter.value += 1;
      out[0] = counter.value;
      return 0;
    },
    bffi_counter_release: () => {
      expect(alive).toBe(true);
      alive = false;
      return 0;
    },
  };
}

/** The concrete mock meets the FfiLib boundary through one explicit
 * cast (bun:ffi symbol tables are untyped at this seam). */
const asLib = (lib: object): import("#bffi/runtime/error.ts").FfiLib =>
  lib as unknown as import("#bffi/runtime/error.ts").FfiLib;

describe("createApiFromLib", () => {
  const lib = asLib(mockLib());
  const api = createApiFromLib(FIXTURE, lib);

  test("decodes primitive outs into JS values", () => {
    expect(api.add(2, 3)).toBe(5);
  });

  test("numeric calls check arity, reuse the main slot, and isolate nested slots", () => {
    const symbols = mockLib();
    const slots: Uint32Array[] = [];
    symbols.bffi_add = (a, b, out) => {
      slots.push(out);
      out[0] = a + b;
      if (a === 1) {
        expect(nested.add(4, 5)).toBe(9);
        expect(nested.add(8, 9)).toBe(17);
      }
      if (a === 4) expect(nested.add(6, 7)).toBe(13);
      return 0;
    };
    using nested = createApiFromLib(FIXTURE, asLib(symbols));
    const add = nested.add as (...args: number[]) => number;
    expect(() => add(1)).toThrow("add: expected 2 argument(s), got 1");
    expect(() => add(1, 2, 3)).toThrow("add: expected 2 argument(s), got 3");
    expect(slots).toHaveLength(0);
    expect(add(1, 2)).toBe(3);
    expect(slots).toHaveLength(4);
    expect(new Set(slots).size).toBe(4);
    expect(add(2, 3)).toBe(5);
    expect(add(3, 4)).toBe(7);
    expect(slots[4]).toBe(slots[0]);
    expect(slots[5]).toBe(slots[0]);
  });

  test("APIs over the same symbol table each have their own main slot", () => {
    const symbols = mockLib();
    const slots: Uint32Array[] = [];
    symbols.bffi_add = (a, b, out) => {
      slots.push(out);
      out[0] = a + b;
      if (a === 1) expect(second.add(3, 4)).toBe(7);
      return 0;
    };
    const library = asLib(symbols);
    using first = createApiFromLib(FIXTURE, library);
    using second = createApiFromLib(FIXTURE, library);
    expect(first.add(1, 2)).toBe(3);
    expect(second.add(4, 5)).toBe(9);
    expect(first.add(5, 6)).toBe(11);
    expect(slots[0]).not.toBe(slots[1]);
    expect(slots[2]).toBe(slots[1]);
    expect(slots[3]).toBe(slots[0]);
  });

  test("reads typed bool and bigint results and passes no out slot for void", () => {
    const fixture = {
      ...FIXTURE,
      functions: [
        ...FIXTURE.functions,
        {
          name: "flag",
          export: "bffi_flag",
          docs: [],
          params: [{ name: "input", ts: "boolean", abi: "bool" }],
          ret: { ts: "boolean", abi: "bool" },
          out: "bool",
        },
        {
          name: "minimum",
          export: "bffi_minimum",
          docs: [],
          params: [],
          ret: { ts: "bigint", abi: "i64" },
          out: "i64",
        },
      ],
    } as const satisfies ModuleJson;
    const flags: Uint8Array[] = [];
    const minimums: BigInt64Array[] = [];
    using typed = createApiFromLib(
      fixture,
      asLib({
        ...mockLib(),
        bffi_flag: (input: number, out: Uint8Array) => {
          expect(out).toBeInstanceOf(Uint8Array);
          flags.push(out);
          out[0] = input;
          return 0;
        },
        bffi_minimum: (out: BigInt64Array) => {
          expect(out).toBeInstanceOf(BigInt64Array);
          minimums.push(out);
          out[0] = -9223372036854775808n;
          return 0;
        },
        bffi_touch: (...args: unknown[]) => {
          expect(args).toEqual([1]);
          return 0;
        },
      }),
    );
    expect(typed.flag(true)).toBe(true);
    expect(typed.flag(false)).toBe(false);
    expect(flags[1]).toBe(flags[0]);
    expect(typed.minimum()).toBe(-9223372036854775808n);
    expect(typed.minimum()).toBe(-9223372036854775808n);
    expect(minimums[1]).toBe(minimums[0]);
    expect(typed.touch(true)).toBeUndefined();
    expect(typed.touch(true)).toBeUndefined();
  });

  test("drains a typed error and reuses the main slot after failure", () => {
    const slots: Uint32Array[] = [];
    let errorHandle = 0n;
    const releases: bigint[] = [];
    using recovering = createApiFromLib(
      FIXTURE,
      asLib({
        ...mockLib(),
        bffi_add: (a: number, b: number, out: Uint32Array) => {
          slots.push(out);
          if (a === 0) {
            out[0] = 99;
            errorHandle = 7n;
            return 11;
          }
          out[0] = a + b;
          return 0;
        },
        bffi_error_take_last: () => {
          const handle = errorHandle;
          errorHandle = 0n;
          return handle;
        },
        bffi_error_name: () => 2,
        bffi_error_free: (handle: bigint) => {
          releases.push(handle);
          return 0;
        },
      }),
    );
    expect(recovering.add(1, 2)).toBe(3);
    expect(() => recovering.add(0, 2)).toThrow(TypeError);
    expect(releases).toEqual([7n]);
    expect(recovering.add(2, 3)).toBe(5);
    expect(slots[1]).toBe(slots[0]);
    expect(slots[2]).toBe(slots[0]);
  });

  test("decodes buffer returns into strings", () => {
    expect(api.shout("yo")).toBe("HELLO!");
  });

  test("encodes ptr_len parameters with a null pointer when empty", () => {
    const empty = api.echo(new Uint8Array(0));
    expect(empty).toEqual(new Uint8Array(0));
  });

  test("passes null cstrings for nullable string parameters", () => {
    expect(api.greet(null)).toBe("none");
    expect(api.greet("ada")).toBe("hi ada");
  });

  test("rejects embedded NUL instead of truncating cstrings", () => {
    expect(() => api.greet("a\0b")).toThrow("without NUL");
  });

  test("throws on null for a non-nullable cstring", () => {
    // The static type is `string`; the runtime guard is what we test.
    const bypass = null as unknown as string;
    expect(() => api.shout(bypass)).toThrow(/expected string/);
  });

  test("encodes opt_number through the flag pair", () => {
    expect(api.scale(null)).toBe(0);
    expect(api.scale(21)).toBe(42);
  });

  test("encodes opt_u64 bigints through the flag pair", () => {
    expect(api.bump(null)).toBe(0n);
    expect(api.bump(41n)).toBe(42n);
  });

  test("distinguishes Some(empty) from None for opt_ptr_len", () => {
    expect(api.measure(new Uint8Array(0))).toBe(0n);
    expect(api.measure(null)).toBe(18446744073709551615n);
    expect(api.measure(new Uint8Array([1, 2, 3]))).toBe(3n);
  });

  test("throws the drained error on a non-zero status", () => {
    expect(() => api.touch(true)).toThrow("bffi_touch failed: 11");
  });

  test("encodes payload enum values onto the kind envelope", () => {
    // TAG_RECORD(1) + count(4) + TAG_STR(1) + len(4) + "Nothing"(7).
    expect(api.outline({ kind: "Nothing" })).toBe(17);
    // ... + TAG_F64(1) + f64(8), kind "Circle"(6); the fraction
    // forces the f64 carrier (whole numbers ride i32).
    expect(api.outline({ kind: "Circle", _0: 2.5 })).toBe(25);
    // Two f64 fields, kind "Rect"(4).
    expect(api.outline({ kind: "Rect", w: 2.5, h: 3.5 })).toBe(32);
  });

  test("rejects invalid enum values for a payload enum", () => {
    // The static union type rejects these; the casts exercise the
    // matching runtime guards.
    expect(() => api.outline({ kind: "Box" } as never)).toThrow(/unknown Shape variant/);
    expect(() => api.outline("Circle" as never)).toThrow(/a \{ kind, \.\.\. \} object/);
    expect(() => api.outline({ circle: 1 } as never)).toThrow(/"kind" discriminant/);
  });

  test("decodes payload enum returns into { kind, ... } objects", () => {
    expect(api.shapeOf(0)).toEqual({ kind: "Nothing" });
    const circle = api.shapeOf(1);
    expect(api.shapeOf(2)).toEqual({ kind: "Rect", w: 2, h: 3 });
    expect(circle).toEqual({ kind: "Circle", _0: 2.5 });
  });

  test("constructors, methods and getters each reuse their own typed slot across instances", () => {
    const constructors: BigUint64Array[] = [];
    const methods: Uint32Array[] = [];
    const getters: Uint32Array[] = [];
    const values = new Map<bigint, number>();
    using counters = createApiFromLib(
      FIXTURE,
      asLib({
        ...mockLib(),
        bffi_counter_new: (start: number, out: BigUint64Array) => {
          expect(out).toBeInstanceOf(BigUint64Array);
          constructors.push(out);
          const handle = BigInt(start);
          values.set(handle, start);
          out[0] = handle;
          return 0;
        },
        bffi_counter_increment: (handle: bigint, out: Uint32Array) => {
          expect(out).toBeInstanceOf(Uint32Array);
          methods.push(out);
          const value = (values.get(handle) ?? 0) + 1;
          values.set(handle, value);
          out[0] = value;
          return 0;
        },
        bffi_counter_value_get: (handle: bigint, out: Uint32Array) => {
          expect(out).toBeInstanceOf(Uint32Array);
          getters.push(out);
          out[0] = values.get(handle) ?? 0;
          return 0;
        },
        bffi_counter_release: (handle: bigint) => {
          values.delete(handle);
          return 0;
        },
      }),
    );
    using first = new counters.counter(10);
    using second = new counters.counter(20);
    expect(first.increment()).toBe(11);
    expect(second.increment()).toBe(21);
    expect(first.value).toBe(11);
    expect(second.value).toBe(21);
    expect(constructors[1]).toBe(constructors[0]);
    expect(methods[1]).toBe(methods[0]);
    expect(getters[1]).toBe(getters[0]);
    expect(methods[0]).not.toBe(getters[0]);
  });

  test("classes wrap the instance handle and release explicitly", () => {
    const c = new api.counter(10);
    expect(c.value).toBe(10);
    expect(c.increment()).toBe(11);
    expect(c.value).toBe(11);
    c.release();
    // A released instance must not release twice through GC.
    expect(() => new api.counter(0).release()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// ABI handshake (loader manifest <-> binary runtime ABI)
// ---------------------------------------------------------------------------

describe("loader schema handshake fields", () => {
  test("BFFI_ABI_VERSION is the runtime ABI version", () => {
    expect(BFFI_ABI_VERSION).toBe(1);
  });

  test("accepts legacy manifests and well-typed abiVersion/exportsHash", () => {
    expect(() => assertSchema(FIXTURE)).not.toThrow();
    expect(() =>
      assertSchema({ ...FIXTURE, abiVersion: 1, exportsHash: "18339265623074793201" }),
    ).not.toThrow();
  });

  test("rejects mistyped abiVersion/exportsHash", () => {
    expect(() =>
      assertSchema({ ...FIXTURE, abiVersion: "1" as unknown as ModuleJson["abiVersion"] }),
    ).toThrow(/abiVersion/);
    expect(() =>
      assertSchema({ ...FIXTURE, exportsHash: 12 as unknown as ModuleJson["exportsHash"] }),
    ).toThrow(/exportsHash/);
  });

  test("checks return types against the same schema as codegen before dispatch", () => {
    const json = {
      ...FIXTURE,
      functions: [{ ...FIXTURE.functions[0], ret: { ts: "string", abi: "u32" } }],
    } satisfies ModuleJson;
    const diagnostic = "$.functions[0].ret.ts: incompatible TS type for ABI u32";
    expect(() => assertSchema(json)).toThrow(diagnostic);
    expect(() => buildDeclarations(json)).toThrow(diagnostic);
    expect(() => createApiFromLib(json, {})).toThrow(diagnostic);
  });

  test("buildDeclarations always declares the handshake symbols", () => {
    const declarations = buildDeclarations(FIXTURE);
    expect(declarations.bffi_runtime_abi_version).toEqual({ args: [], returns: "u32" });
    expect(declarations.bffi_module_exports_hash).toEqual({ args: [], returns: "u64" });
  });
});

describe("createApiFromLib ABI handshake", () => {
  const HASH = "18339265623074793201";

  test("legacy manifests without the new fields load", () => {
    expect(() => createApiFromLib(FIXTURE, asLib(mockLib()))).not.toThrow();
  });

  test("a manifest abiVersion mismatch throws before any wrapper is built", () => {
    expect(() => createApiFromLib({ ...FIXTURE, abiVersion: 2 }, asLib(mockLib()))).toThrow(
      "ABI version mismatch: manifest 2 != runtime 1 - rebuild the module " +
        "(bun bffi build) and regenerate api.gen.ts",
    );
  });

  test("a binary abi version mismatch throws", () => {
    const lib = { ...mockLib(), bffi_runtime_abi_version: () => 7 };
    expect(() => createApiFromLib(FIXTURE, asLib(lib))).toThrow(
      "ABI version mismatch: binary 7 != runtime 1 - rebuild the module (bun bffi build)",
    );
  });

  test("an exports hash mismatch throws (stale manifest vs binary)", () => {
    const lib = { ...mockLib(), bffi_module_exports_hash: () => 999n };
    expect(() => createApiFromLib({ ...FIXTURE, exportsHash: HASH }, asLib(lib))).toThrow(
      `exports hash mismatch: matrix manifest ${HASH}, binary 999. Run bffi build`,
    );
  });

  test("exportsHash with a missing binary symbol throws", () => {
    expect(() => createApiFromLib({ ...FIXTURE, exportsHash: HASH }, asLib(mockLib()))).toThrow(
      "binary predates the ABI handshake exports - rebuild with the current bffi version",
    );
  });

  test("a matching exports hash passes the handshake", () => {
    const lib = {
      ...mockLib(),
      bffi_runtime_abi_version: () => 1,
      bffi_module_exports_hash: () => BigInt(HASH),
    };
    expect(() =>
      createApiFromLib({ ...FIXTURE, abiVersion: 1, exportsHash: HASH }, asLib(lib)),
    ).not.toThrow();
  });
});

test("full-1 source and prepared bindings select the same direct entry before any application call", async () => {
  const { load, parseFullContract, prepareFullBinding, manageSession } = await import("#bffi");
  const { fullSource, mockFullImage } = await import("./testdata/full-open.mock.ts");
  const { spyOn } = await import("bun:test");
  const ffi = await import("bun:ffi");
  const library = import.meta.path; // A local regular file; all FFI is intercepted.
  for (const mode of ["valid", "mismatch", "missing-direct"] as const) {
    for (const kind of ["generic", "typed"] as const) {
      const mock = mockFullImage(mode);
      const open = spyOn(ffi, "dlopen").mockImplementation(mock.dlopen as never);
      try {
        expect(() => load('{"bffi":1}', library)).toThrow();
        expect(() => load(fullSource, library, { features: { stream: false } })).toThrow();
        expect(mock.counters.dlopen).toBe(0);
        const openApi = () =>
          kind === "generic"
            ? load(fullSource, library)
            : prepareFullBinding(parseFullContract(fullSource).contract).load(library);
        if (mode !== "valid") {
          expect(openApi).toThrow(mode === "mismatch" ? "PROBE_VERSION" : "MISSING_SYMBOL");
          expect(mock.counters).toMatchObject({ dlopen: 1, open: 0, direct: 0, frame: 0, imageClose: 1 });
        } else {
          const api = openApi();
          expect((api.add as (a: number, b: number) => number)(20, 22)).toBe(42);
          expect(api.batch).not.toHaveProperty("add");
          expect(mock.counters).toMatchObject({ dlopen: 1, probe: 1, open: 1, direct: 1, frame: 0 });
          expect(await manageSession(api).close({ timeoutMs: 0 })).toBe("closed");
        }
      } finally {
        open.mockRestore();
      }
    }
  }
});
