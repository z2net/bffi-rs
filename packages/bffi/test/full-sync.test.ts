import { requirePresent } from "./require-present.ts";
import { describe, expect, test } from "bun:test";
import {
  parseFastContract,
  parseFullContract,
  sealFullContract,
  type FullBody,
} from "../src/codegen/full.ts";
import { fullValueCodec, fullValueTypes } from "../src/runtime/full-value.ts";
import { makeFullSync, readFullError, type FullSyncTransport } from "../src/runtime/full-sync.ts";
import source from "./testdata/full-1/mixed.json" with { type: "json" };

const codec = fullValueCodec({ types: [] });
const scalar = <const R extends "u32" | "i64" | "u64" | "f32" | "bool">(repr: R) =>
  ({ kind: "scalar", repr }) as const;
const duration = { kind: "duration" } as const;
const nz = { kind: "nonzero", repr: "u64" } as const;
const optional = { kind: "option", item: { kind: "bytes" } } as const;
const u64 = scalar("u64");

function bytes(hex: string) {
  return Uint8Array.from(hex.match(/../g)?.map((word) => Number.parseInt(word, 16)) ?? []);
}
function byteList(view: Uint8Array) {
  return [...view];
}
function join(...chunks: Uint8Array[]) {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
function str(value: string) {
  return codec.encode({ kind: "utf8" }, value);
}
function envelope(...fields: Uint8Array[]) {
  const body = join(bytes("070a000000"), ...fields);
  const head = bytes("424645520200000000000000");
  new DataView(head.buffer).setUint32(8, body.length, true);
  return join(head, body);
}

describe("full-1 sync adapter", () => {
  test("encodes exact scalars, nullable empty, fixed/sequence and duration", () => {
    const highest = 18446744073709551615n;
    expect(byteList(codec.encode(u64, highest))).toEqual(byteList(bytes("0affffffffffffffff")));
    expect(codec.decode(u64, codec.encode(u64, highest))).toBe(highest);
    expect(codec.decode(scalar("i64"), bytes("020000000000000080"))).toBe(-(1n << 63n));
    expect(() => codec.encode(u64, highest + 1n)).toThrow(RangeError);
    expect(() => codec.encode(scalar("i64"), -(1n << 63n) - 1n)).toThrow(RangeError);
    expect(byteList(codec.encode(scalar("f32"), NaN))).toEqual(byteList(bytes("03000000000000f87f")));
    expect(() => codec.decode(scalar("f32"), bytes("03010000000000f87f"))).toThrow(TypeError);
    expect(codec.decode(optional, bytes("00"))).toBe(null);
    expect(codec.decode(optional, bytes("0600000000"))).toEqual(new Uint8Array());
    const fixed = { kind: "fixed", item: u64, n: 0 } as const;
    expect(byteList(codec.encode(fixed, new BigUint64Array()))).toEqual(byteList(bytes("0c00000000")));
    expect(() => codec.encode(fixed, new BigInt64Array())).toThrow(TypeError);
    expect(() => codec.encode(fixed, new BigUint64Array(1))).toThrow(TypeError);
    expect(byteList(codec.encode({ kind: "seq", item: u64 }, []))).toEqual(byteList(bytes("0800000000")));
    const value = { secs: 9007199254740993n, nanos: 999999999 };
    expect(byteList(codec.encode(duration, value))).toEqual(byteList(bytes("110100000000002000ffc99a3b")));
    expect(codec.decode(duration, codec.encode(duration, value))).toEqual(value);
    expect(() => codec.encode(duration, { ...value, nanos: 1e9 })).toThrow(RangeError);
    expect(() => codec.decode(duration, bytes("11010000000000200000ca9a3b"))).toThrow(RangeError);
    const valueN = fullValueTypes.nonZeroU64(highest);
    expect(codec.decode(nz, codec.encode(nz, valueN))).toBe(highest);
    expect(() => fullValueTypes.nonZeroI32(-0)).toThrow(RangeError);
    expect(() => codec.decode(nz, bytes("100a0000000000000000"))).toThrow(RangeError);
    expect(() => codec.decode(u64, bytes("0affffffffffffffff00"))).toThrow(TypeError);
  });

  test("matches the shared native Wire 3 golden", async () => {
    const path = new URL("./testdata/full-1/value-golden.txt", import.meta.url);
    const golden = new Map(
      (await Bun.file(path).text())
        .trim()
        .split("\n")
        .map((line) => {
          const [name, frame] = line.split(" ");
          if (!name || !frame) throw new Error("Malformed golden line " + line);
          return [name, bytes(frame)] as const;
        }),
    );
    const frameFor = (key: string) => requirePresent(golden.get(key), key);
    const check = (key: string, encoded: Uint8Array) => expect(encoded).toEqual(frameFor(key));
    check("i64_min", codec.encode(scalar("i64"), -(1n << 63n)));
    check("u64_max", codec.encode(u64, (1n << 64n) - 1n));
    check("f32_nan", codec.encode(scalar("f32"), NaN));
    check("none", codec.encode(optional, null));
    check("empty_bytes", codec.encode(optional, new Uint8Array()));
    check("fixed_empty", codec.encode({ kind: "fixed", item: u64, n: 0 }, new BigUint64Array()));
    check("sequence_empty", codec.encode({ kind: "seq", item: u64 }, []));
    check("duration", codec.encode(duration, { secs: 9007199254740993n, nanos: 999999999 }));
    const set = { kind: "set", item: scalar("bool") } as const;
    check("set_sorted", codec.encode(set, new Set([true, false])));
    check("nonzero_u64_max", codec.encode(nz, (1n << 64n) - 1n));
    const durationFrame = frameFor("duration_excess");
    expect(() => codec.decode(duration, durationFrame)).toThrow(RangeError);
    const setFrame = frameFor("set_duplicate");
    expect(() => codec.decode(set, setFrame)).toThrow(TypeError);
    const nzFrame = frameFor("nonzero_u64_zero");
    expect(() => codec.decode(nz, nzFrame)).toThrow(RangeError);
  });

  test("preserves tuple order, sorts maps and sets, and rejects duplicate encoded keys", () => {
    const tuple = { kind: "tuple", items: [u64, scalar("bool")] } as const;
    const tupleValue = [9007199254740993n, true];
    expect(codec.decode(tuple, codec.encode(tuple, tupleValue))).toEqual(tupleValue);
    expect(() => codec.encode(tuple, [true, 9007199254740993n])).toThrow(TypeError);
    expect(() => codec.encode(tuple, Array(2))).toThrow(TypeError);
    const map = { kind: "map", key: { kind: "utf8" }, value: tuple } as const;
    const left = new Map([
      ["b", tupleValue],
      ["a", tupleValue],
    ]);
    const right = new Map([...left].toReversed());
    expect(codec.encode(map, left)).toEqual(codec.encode(map, right));
    expect([...(codec.decode(map, codec.encode(map, left)) as Map<string, unknown>).keys()]).toEqual([
      "a",
      "b",
    ]);
    const set = { kind: "set", item: scalar("bool") } as const;
    expect(byteList(codec.encode(set, new Set([true, false])))).toEqual(
      byteList(bytes("0f0200000004000401")),
    );
    expect(() => codec.decode(set, bytes("0f0200000004000400"))).toThrow(TypeError);
    expect(() => codec.decode(set, bytes("0f0200000004010400"))).toThrow(TypeError);
    expect(() => codec.decode(set, bytes("0e0200000004000401"))).toThrow(TypeError);
    expect(() => codec.encode(map, new Map([["\ud800", tupleValue]]))).toThrow(TypeError);
  });

  test("validates E2 status, category, family and stage", () => {
    const projection = parseFullContract(source.source);
    const typed = projection.contract.types.find((entry) => entry.kind === "error");
    if (typed?.kind !== "error") throw new Error("missing family");
    const variant = typed.variants.find((entry) => entry.fields.length === 0);
    const empty = bytes("00");
    if (variant) {
      const record = envelope(
        codec.encode(u64, BigInt(variant.code)),
        str("typed"),
        str(typed.id),
        str(variant.name),
        str("domain"),
        bytes("0700000000"),
        empty,
        str("sync.call"),
        empty,
        empty,
      );
      const failure = { kind: "family", id: typed.id } as const;
      const parsed = readFullError(
        projection.contract,
        fullValueCodec(projection.contract),
        record,
        variant.code,
        "sync.call",
        failure,
        false,
      );
      expect(parsed.moduleId).toBe(projection.contract.moduleId);
      expect(() =>
        readFullError(projection.contract, codec, record, variant.code, "batch.item", failure, false),
      ).toThrow();
    }
    const record = envelope(
      codec.encode(u64, 13n),
      str("converted"),
      empty,
      str("Domain"),
      str("domain"),
      bytes("07010000000affffffffffffffff"),
      str("cause"),
      str("sync.call"),
      empty,
      empty,
    );
    const error = readFullError(
      projection.contract,
      codec,
      record,
      13,
      "sync.call",
      { kind: "converted" },
      false,
    );
    expect(error.category).toBe("converted");
    expect(error.payload).toEqual([18446744073709551615n]);
    expect(() =>
      readFullError(projection.contract, codec, record, 12, "sync.call", { kind: "converted" }, false),
    ).toThrow();
    expect(() => readFullError(projection.contract, codec, record, 13, "sync.call", null, false)).toThrow();
    expect(() =>
      readFullError(projection.contract, codec, new Uint8Array(1048577), undefined, "sync.call", null, false),
    ).toThrow();
  });

  test("seals and encodes an optional borrowed string without widening access", () => {
    const body = structuredClone(source.body) as FullBody;
    const fn = requirePresent(
      body.functions.find((row) => row.route === "frame" && row.mode === "sync" && !row.batch),
      "sync frame function",
    );
    fn.params = [
      { id: "text", name: "text", access: "borrow-call", type: { kind: "option", item: { kind: "utf8" } } },
    ];
    const sealed = sealFullContract(body);
    const row = requirePresent(
      sealed.rows.find((item) => item.row.id === fn.id),
      "sealed function",
    );
    expect(byteList(codec.arguments(row.row.params, [null]))).toEqual(byteList(bytes("070100000000")));
    expect(byteList(codec.arguments(row.row.params, [""]))).toEqual(byteList(bytes("07010000000500000000")));
    expect(() => codec.arguments(row.row.params, ["a\0b"])).toThrow(TypeError);
    requirePresent(fn.params[0], "text parameter").type = {
      kind: "option",
      item: { kind: "scalar", repr: "i32" },
    };
    expect(() => sealFullContract(body)).toThrow();
  });

  test("direct reentry uses separate slots, and a transport throw has one call", () => {
    const { contract, rows } = parseFullContract(source.source);
    const row = requirePresent(
      rows.find((item) => item.row.route === "direct"),
      "direct function",
    );
    const calls: BigUint64Array[] = [];
    let bind: (...args: unknown[]) => unknown;
    let entered = 0;
    let uncertain = 0;
    const ffi: FullSyncTransport = {
      pointer: () => 1,
      call: () => {
        throw new Error("unexpected frame route");
      },
      direct:
        () =>
        (_owner, ...args) => {
          const out = args.at(-2) as BigUint64Array;
          calls.push(out);
          if (++entered === 1) bind(1, 2);
          if (entered === 3) throw new Error("after entry");
          if (entered === 4) return 999;
          if (entered === 5) {
            out[0] = 1n << 32n;
            return 0;
          }
          out[0] = 3n;
          return 0;
        },
      bufferLength: () => 4,
      bufferCopyRelease: () => 4,
      bufferFree: () => 4,
      uncertainOutcome: () => {
        uncertain++;
      },
    };
    const sync = makeFullSync(contract, ffi, 1n);
    bind = sync.bind(row);
    expect(bind.length).toBe(0);
    expect(Object.hasOwn(bind, "prototype")).toBe(false);
    expect(() => Reflect.construct(bind, [1, 2])).toThrow(TypeError);
    expect(() => bind(1)).toThrow("wrong argument count");
    expect(() => bind(1, 2, undefined)).toThrow("wrong argument count");
    expect(() => bind(null, 2)).toThrow("expected number");
    expect(entered).toBe(0);
    expect(bind(1, 2)).toBe(3);
    expect(calls[0] === calls[1]).toBe(false);
    expect(sync.stats.frames).toBe(0);
    expect(() => bind(1, 2)).toThrow();
    expect(entered).toBe(3);
    expect(() => bind(1, 2)).toThrow();
    expect(() => bind(1, 2)).toThrow();
    expect(bind(1, 2)).toBe(3);
    expect(entered).toBe(6);
    expect(sync.stats.slotDepth).toBe(0);
    expect(uncertain).toBe(1);
  });

  test("frees before entry and avoids double free after consumed or unknown outcomes", () => {
    const { contract, rows } = parseFullContract(source.source);
    const row = requirePresent(
      rows.find((item) => item.row.route === "direct"),
      "direct function",
    );
    let mode = "allocation";
    let lengthCalls = 0;
    let frees = 0;
    let copies = 0;
    let unknown = 0;
    const ffi: FullSyncTransport = {
      pointer: () => 1,
      call: (_owner, _index, _self, _frame, _length, out) => {
        out[0] = 44n;
        return 0;
      },
      direct: () => undefined,
      bufferLength: (_owner, _ticket, length) => {
        lengthCalls++;
        length[0] = mode === "allocation" ? 1n << 28n : 5n;
        return 0;
      },
      bufferCopyRelease: () => {
        copies++;
        if (mode === "unknown") throw new Error("transport");
        return 10;
      },
      bufferFree: () => {
        frees++;
        return 0;
      },
      uncertainOutcome: () => {
        unknown++;
      },
    };
    const call = makeFullSync(contract, ffi, 1n).bind(row, true);
    expect(() => call(1, 2)).toThrow();
    expect([lengthCalls, frees, copies, unknown]).toEqual([1, 1, 0, 0]);
    mode = "consumed";
    expect(() => call(1, 2)).toThrow();
    expect([lengthCalls, frees, copies, unknown]).toEqual([2, 1, 1, 0]);
    mode = "unknown";
    expect(() => call(1, 2)).toThrow();
    expect([lengthCalls, frees, copies, unknown]).toEqual([3, 1, 2, 1]);
  });

  test("frame scratch stays exclusive during reentry and leaves returned bytes owned", () => {
    const body = structuredClone(source.body) as FullBody;
    const fn = requirePresent(
      body.functions.find((row) => row.route === "frame" && row.mode === "sync" && !row.batch),
      "sync frame function",
    );
    fn.params = [{ id: "bytes", name: "bytes", access: "borrow-call", type: { kind: "bytes" } }];
    fn.result = { kind: "bytes" };
    const { contract, rows } = sealFullContract(body);
    const row = requirePresent(
      rows.find((item) => item.row.id === fn.id),
      "frame row",
    );
    let selected: Uint8Array;
    let depth = 0;
    let nested: unknown;
    let call: (...args: unknown[]) => unknown;
    const reply = codec.encode({ kind: "bytes" }, Uint8Array.of(10, 20));
    const ffi: FullSyncTransport = {
      pointer: (input) => {
        selected = input;
        return 1;
      },
      call: (_owner, _index, _self, _pointer, _size, out) => {
        const input = selected;
        if (++depth === 1 && nested === undefined) {
          const before = input.slice();
          nested = call(Uint8Array.of(99));
          expect(input).toEqual(before);
        }
        depth--;
        out[0] = 44n;
        return 0;
      },
      direct: () => undefined,
      bufferLength: (_owner, _ticket, slot) => {
        slot[0] = BigInt(reply.length);
        return 0;
      },
      bufferCopyRelease: () => {
        selected.set(reply);
        return 0;
      },
      bufferFree: () => 4,
      uncertainOutcome: () => {
        throw new Error("unexpected transport state");
      },
    };
    const sync = makeFullSync(contract, ffi, 1n);
    call = sync.bind(row);
    const first = call(Uint8Array.of(1, 2));
    expect(first).toEqual(Uint8Array.of(10, 20));
    expect(nested).toEqual(first);
    expect(first === nested).toBe(false);
    reply[5] = 30;
    expect(call(Uint8Array.of(3))).toEqual(Uint8Array.of(30, 20));
    expect(first).toEqual(Uint8Array.of(10, 20));
    const { hits, misses, freeBytes } = sync.scratchStats();
    expect([hits, misses, freeBytes]).toEqual([1, 2, 23]);
    expect(sync.stats.frameCopies.snapshotBytes).toBe(4);
    sync.dispose();
    expect(sync.scratchStats().freeBytes).toBe(0);
  });

  test("encodes only declared callback handles through the owner validator", () => {
    const params = [
      {
        id: "notify",
        name: "notify",
        access: "value",
        type: { kind: "handle", resource: "callback", targetId: "notify" },
      },
    ] as const;
    const ticket = Object.freeze({});
    const owned = fullValueCodec({ types: [] }, (value, target, path) => {
      if (value !== ticket || target !== "notify") throw new TypeError(path);
      return 9007199254740993n;
    });
    expect(owned.arguments(params, [ticket])).toEqual(bytes("0701000000120100000000002000"));
    expect(() => owned.arguments(params, [9007199254740993n])).toThrow(TypeError);
    expect(() => codec.arguments(params, [ticket])).toThrow(TypeError);
    expect(() => owned.encode(params[0].type, ticket)).toThrow(TypeError);
  });

  test("preflights bounded batch inputs before FFI", () => {
    const { contract, rows } = parseFullContract(source.source);
    const row = requirePresent(
      rows.find((item) => item.row.batch),
      "batch function",
    );
    let calls = 0;
    const ffi: FullSyncTransport = {
      pointer: () => 1,
      call: () => 19,
      batch: () => {
        calls++;
        return 5;
      },
      direct: () => undefined,
      bufferLength: () => 4,
      bufferCopyRelease: () => 4,
      bufferFree: () => 4,
      uncertainOutcome: () => {},
    };
    const { batch } = makeFullSync(contract, ffi, 1n);
    expect(() => batch(row, [])).toThrow(RangeError);
    expect(() =>
      batch(
        row,
        Array.from({ length: 33 }, () => [1]),
      ),
    ).toThrow(RangeError);
    expect(() => batch(row, [[1], ["invalid"]])).toThrow(TypeError);
    expect(calls).toBe(0);
    expect(() => batch(row, [[1]])).toThrow();
    expect(() =>
      batch(
        row,
        Array.from({ length: 32 }, () => [1]),
      ),
    ).toThrow();
    expect(calls).toBe(2);
  });
});

import { dlopen, ptr } from "bun:ffi";
const fastSource = await Bun.file(new URL("./testdata/fast-1/add.json", import.meta.url)).text();
const fastPlan = parseFastContract(fastSource);
const fastAdd = requirePresent(fastPlan.rows[0], "fast add");
function fastTransport(): FullSyncTransport {
  const unexpected = (): never => {
    throw new Error("unexpected base call");
  };
  return {
    pointer: ptr,
    call: unexpected,
    direct: () => unexpected,
    bufferLength: unexpected,
    bufferCopyRelease: unexpected,
    bufferFree: unexpected,
    uncertainOutcome() {},
  };
}
const fastLib = process.env.BFFI_FAST_LIBRARY;
test.skipIf(!fastLib)(
  "Bun native reply addresses match retained views on first use, reuse and nesting",
  () => {
    const image = dlopen(requirePresent(fastLib, "fast library"), {
      bffi_full1_open: { args: ["u32", "ptr", "ptr"], returns: "u32" },
      bffi_full1_close: { args: ["u64", "ptr", "ptr"], returns: "u32" },
      bffi_fast1_direct_0: { args: ["u64", "u32", "u32", "ptr", "u32"], returns: "u32" },
    });
    const owner = new BigUint64Array(1),
      error = new BigUint64Array(1);
    expect(image.symbols.bffi_full1_open(4, ptr(owner), ptr(error))).toBe(0);
    const token = requirePresent(owner[0], "opened");
    const ffi = fastTransport(),
      views = new Map<number, Uint8Array>();
    ffi.pointer = (bytes) => {
      const address = ptr(bytes);
      expect(address % 8).toBe(0);
      views.set(address, bytes);
      return address;
    };
    let add: (...args: unknown[]) => unknown;
    ffi.fastDirect = () => (o, x, y, p) => {
      const view = requirePresent(views.get(Number(p)), "retained reply");
      const status = image.symbols.bffi_fast1_direct_0(
        o,
        Number(x),
        Number(y),
        p as ReturnType<typeof ptr>,
        4120,
      );
      expect(Number(ptr(view))).toBe(Number(p));
      if (x === 20) {
        const saved = view.slice();
        expect(add(0x12345600, 0x78)).toBe(0x12345678);
        expect(view).toEqual(saved);
      }
      return status;
    };
    const sync = makeFullSync(fastPlan.contract, ffi, token);
    add = sync.bind(fastAdd);
    expect(add.length).toBe(0);
    expect(Object.hasOwn(add, "prototype")).toBe(false);
    expect(() => Reflect.construct(add, [])).toThrow();
    expect(() => add(1)).toThrow();
    expect(() => add(true, 1)).toThrow();
    expect(views.size).toBe(0);
    expect(add(2, 3)).toBe(5);
    expect(add(20, 22)).toBe(42);
    expect(add(100, 101)).toBe(201);
    expect(views.size).toBe(2);
    expect(sync.stats.peakSlotDepth).toBe(2);
    sync.dispose();
    const ack = new BigUint64Array(1);
    expect(image.symbols.bffi_full1_close(token, ptr(ack), ptr(error))).toBe(0);
    expect(ack[0]).toBe(1n);
    image.close();
  },
);
test("fast E2 leases, overflow consumption and malformed replies", () => {
  const ffi = fastTransport();
  let reply: Uint8Array = new Uint8Array(),
    dest: Uint8Array = new Uint8Array(),
    free = 0,
    copy = 0,
    signals = 0;
  const unit = bytes("00");
  function detail(n: number) {
    const encode = (msg: string) =>
      envelope(
        codec.encode(u64, 4n),
        str("framework"),
        unit,
        str("InvalidHandle"),
        str(msg),
        unit,
        unit,
        str("sync.call"),
        unit,
        unit,
      );
    return encode("x".repeat(n - encode("").length));
  }
  let payload = detail(4096),
    status = 4,
    mode = "";
  ffi.pointer = (b) => {
    if (!reply.length) reply = b;
    else dest = b;
    return 8;
  };
  ffi.uncertainOutcome = () => {
    signals++;
    throw new Error("observer");
  };
  ffi.fastDirect = () => () => {
    const v = new DataView(reply.buffer);
    if (mode === "throw") throw new Error("native entry");
    if (mode === "empty") return status;
    if (payload.length <= 4096) {
      v.setUint32(8, 1, true);
      v.setUint32(12, payload.length, true);
      reply.set(payload, 24);
    } else {
      v.setUint32(8, 2, true);
      v.setBigUint64(16, 22n, true);
    }
    return status;
  };
  ffi.bufferLength = (_o, _t, out) => {
    if (mode === "length") throw new Error("length");
    out[0] = BigInt(payload.length);
    return mode === "foreign" ? 4 : 0;
  };
  ffi.bufferFree = () => {
    free++;
    return mode === "cleanup" ? 4 : 0;
  };
  ffi.bufferCopyRelease = () => {
    copy++;
    if (mode === "copy") throw new Error("copy");
    dest.set(payload);
    return 0;
  };
  const add = makeFullSync(fastPlan.contract, ffi, 1n).bind(fastAdd);
  function fail() {
    try {
      add(1, 2);
    } catch (e) {
      return e as Error & {
        code: number;
        outcomeUnknown?: boolean;
        cleanupError?: Error;
        detailUnavailable: boolean;
      };
    }
    throw new Error("unexpected success");
  }
  const first = fail();
  expect(first.code).toBe(4);
  const saved = first.message;
  for (const n of [4097, 1048576]) {
    payload = detail(n);
    expect(fail().code).toBe(4);
  }
  expect([copy, free]).toEqual([2, 0]);
  payload[0] = 0;
  expect(fail().code).toBe(19);
  expect([copy, free]).toEqual([3, 0]);
  mode = "copy";
  expect(fail().outcomeUnknown).toBe(true);
  expect([copy, free]).toEqual([4, 0]);
  mode = "length";
  expect(fail().outcomeUnknown).toBe(true);
  expect(free).toBe(1);
  mode = "foreign";
  expect(fail().outcomeUnknown).toBe(true);
  expect(free).toBe(1);
  payload = new Uint8Array(1048577);
  mode = "cleanup";
  expect(fail().cleanupError).toBeDefined();
  expect(free).toBe(2);
  mode = "";
  payload = detail(4096);
  status = 11;
  expect(fail().code).toBe(19);
  mode = "empty";
  status = 5;
  expect(fail().detailUnavailable).toBe(true);
  status = 0;
  expect(fail().code).toBe(19);
  status = 14;
  expect(fail().code).toBe(19);
  mode = "throw";
  expect(fail().outcomeUnknown).toBe(true);
  expect(signals).toBeGreaterThan(0);
  expect(first.message).toBe(saved);
});

import { openFullSession, type FullDeliveryTransport } from "../src/runtime/full-delivery.ts";
test("uncertain scalar entry blocks new work and prevents a closed result", async () => {
  let bodies = 0,
    closed = 0;
  const unused = (): never => {
    throw new Error("unexpected control");
  };
  const ffi: FullDeliveryTransport = {
    ...fastTransport(),
    pointer: () => 8,
    fastDirect: () => () => {
      bodies++;
      throw new Error("after side effect");
    },
    open: (_, out) => {
      out[0] = 1n;
      return 0;
    },
    close: (_, out) => {
      closed++;
      out[0] = 1n;
      return 0;
    },
    lost: unused,
    pump: unused,
    snapshot: unused,
    taskTrampoline: unused,
    streamTrampoline: unused,
  };
  const session = openFullSession(fastPlan.contract, ffi);
  const invoke = session.bind(fastAdd);
  expect(() => invoke(1, 2)).toThrow("transport");
  expect(() => invoke(1, 2)).toThrow("closing");
  expect(bodies).toBe(1);
  expect(await session.close({ timeoutMs: 50 })).toBe("pending");
  expect(await session.close({ timeoutMs: 0, pump: session.pump })).toBe("timeout");
  expect(closed).toBe(1);
});
