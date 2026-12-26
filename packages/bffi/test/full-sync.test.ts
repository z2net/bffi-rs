import { requirePresent } from "./require-present.ts";
import { describe, expect, test } from "bun:test";
import { parseFullContract, sealFullContract, type FullBody } from "../src/codegen/full.ts";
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
