// SPDX-License-Identifier: MIT
import {
  bindJsCallback,
  decodeValue,
  encodeArgs,
  encodeNativeArgs,
  encodeValue,
  jsToWire,
  invokeCallback,
  revokeCallback,
  pumpUntil,
  tablesOf,
  wireToJs,
  type FfiLib,
  type ModuleJson,
} from "@z2net/bffi";
import { changes, memory, summarize, type Sample } from "../metrics.ts";
import type { Fixture } from "../scenarios.ts";

export interface Api extends Fixture {
  reflect(packet: { id: number; payload: Uint8Array }): { id: number; payload: Uint8Array };
  native_sum_ns(): bigint;
  register_bytes_callback(): bigint;
}

export const warmup = 2,
  repeats = 7,
  additions = 50000;
export interface Row {
  name: string;
  samples: Sample[];
  pumpCalls?: number[];
  verificationMs: number[];
  statistics: ReturnType<typeof batchStatistics>;
  memory: ReturnType<typeof changes>;
}

export function batchStatistics(samples: Sample[]) {
  return {
    ...summarize(samples),
    sampleUnit: "batch" as const,
    sampleCount: samples.length,
    percentileMethod: "nearest-rank" as const,
  };
}

const payloadCases = [
  [64, 1024],
  [4096, 256],
  [1048576, 4],
] as const;

function check(ok: boolean, name: string) {
  if (!ok) throw new Error("incorrect result: " + name);
}

function data(size: number) {
  return Uint8Array.from({ length: size }, (_, i) => (i * 31 + 1) & 255);
}

export async function workloads(
  api: Api,
  lib: FfiLib,
  json: ModuleJson,
  direct?: Pick<Fixture, "add" | "echo">,
  callbackTarget = false,
) {
  const rows: Row[] = [];
  // Return results to the harness. Only inspect them after stopping the batch clock.
  async function measure<T>(
    name: string,
    operations: number,
    run: () => T | Promise<T>,
    verify: (value: T) => boolean,
    units: { bytes?: number; elements?: number } = {},
    innerClock?: (value: T) => number,
  ) {
    const samples: Sample[] = [];
    const verificationMs: number[] = [];
    let before = memory();
    for (let i = -warmup; i < repeats; i++) {
      if (i === 0) before = memory();
      const start = performance.now();
      const result = run();
      const value = result instanceof Promise ? await result : result;
      const end = performance.now();
      check(verify(value), name);
      const verified = performance.now();
      if (i >= 0) {
        samples.push({ durationMs: innerClock ? innerClock(value) : end - start, operations, ...units });
        verificationMs.push(verified - end);
      }
    }
    const after = memory();
    rows.push({
      name,
      samples,
      verificationMs,
      statistics: batchStatistics(samples),
      memory: changes(before, after),
    });
  }

  // One consumer loop, the same two operands and the same aggregate as native_sum_ns.
  const calls = direct ?? api;
  const add = calls.add;
  await measure(
    "add",
    additions,
    () => {
      let sum = 0;
      for (let i = 0; i < additions; i++) sum += add(i, 1);
      return sum;
    },
    (sum) => sum === 1250025000,
  );

  // Preallocate only the result references, not the returned byte arrays.
  function series<T>(name: string, count: number, call: () => T, valid: (v: T) => boolean, bytes?: number) {
    const results: T[] = [];
    results.length = count;
    return measure(
      name,
      count,
      () => {
        for (let i = 0; i < count; i++) results[i] = call();
        return results;
      },
      (values) => values.every(valid),
      bytes ? { bytes: count * bytes } : {},
    );
  }
  for (const [size, n] of payloadCases) {
    const input = data(size),
      expected = input.slice();
    await series(
      "echo." + size,
      n,
      () => calls.echo(input),
      (out) => out.buffer !== input.buffer && Buffer.compare(out, expected) === 0,
      size,
    );
  }
  if (!direct) {
    for (const size of [64, 4096]) {
      const packet = { id: 42, payload: data(size) };
      const expected = packet.payload.slice();
      await series(
        "reflect." + size,
        128,
        () => api.reflect(packet),
        (out) =>
          out.id === 42 &&
          out.payload.buffer !== packet.payload.buffer &&
          Buffer.compare(out.payload, expected) === 0,
        size,
      );
    }
    {
      using cb = bindJsCallback(lib, { ret: "i32", params: [] }, () => 42);
      await series(
        "callback",
        1024,
        () => api.bounce(cb.handle),
        (v) => v === 42,
      );
    }
    for (const width of [1, 8]) {
      const results = Array.from({ length: 16 }, () => 0);
      const pumps: number[] = [];
      await measure(
        "async." + width,
        16,
        async () => {
          let polls = 0;
          const pump = () => {
            polls++;
            return api.drain();
          };
          for (let i = 0; i < 16; i += width) {
            const tasks = Array.from({ length: width }, () => api.answer());
            const values = await pumpUntil(Promise.allSettled(tasks), pump);
            for (const [j, v] of values.entries()) {
              if (v.status === "rejected") throw v.reason;
              results[i + j] = v.value;
            }
          }
          pumps.push(polls);
          return results;
        },
        (values) => values.every((v) => v === 42),
      );
      const row = rows.at(-1);
      if (row) row.pumpCalls = pumps.slice(warmup);
    }
    await Bun.sleep(1);
    const received = new Int32Array(32 * 64);
    const ends = new Int32Array(32);
    await measure(
      "stream",
      32,
      async () => {
        let count = 0;
        for (let i = 0; i < 32; i++) {
          for await (const value of api.items()) received[count++] = value;
          ends[i] = count;
        }
        return count;
      },
      (count) =>
        count === received.length &&
        ends.every((end, i) => end === (i + 1) * 64) &&
        received.every((v, i) => v === i % 64),
      { elements: received.length },
    );
    return rows;
  }

  // Controls and independent probes run after all directly comparable FFI calls.
  await measure(
    "rust.add",
    additions,
    () => api.native_sum_ns(),
    (v) => v > 0n,
    {},
    (v) => Number(v) / 1e6,
  );
  const params = json.functions.find((fn) => fn.name === "add")?.params;
  if (!params) throw new Error("missing add");
  await measure(
    "generic.args.add",
    additions,
    () => {
      let sum = 0;
      for (let i = 0; i < additions; i++) {
        const args = encodeNativeArgs(params, [i, 1], "add", json);
        sum += (args[0] as number) + (args[1] as number);
      }
      return sum;
    },
    (sum) => sum === 1250025000,
  );
  const tables = tablesOf(json);
  for (const size of [64, 4096]) {
    const packet = { id: 42, payload: data(size) };
    const wire = jsToWire(tables, "Packet", packet, "input");
    const numbers: number[] = [];
    encodeValue(numbers, wire);
    const encoded = new Uint8Array(numbers);
    const n = 128;
    await series(
      "record.map." + size,
      n,
      () => jsToWire(tables, "Packet", packet, "input"),
      (v) => Bun.deepEquals(v, wire),
    );
    await series(
      "wire.push." + size,
      n,
      () => {
        const out: number[] = [];
        encodeValue(out, wire);
        return out;
      },
      (out) => Bun.deepEquals(out, numbers),
    );
    await series(
      "wire.pack." + size,
      n,
      () => new Uint8Array(numbers),
      (out) => Buffer.compare(out, encoded) === 0,
    );
    await series(
      "wire.encode." + size,
      n,
      () => encodeArgs([jsToWire(tables, "Packet", packet, "input")]),
      (out) => Buffer.compare(out, encoded) === 0,
    );
    await series(
      "wire.decode." + size,
      n,
      () => wireToJs(tables, "Packet", decodeValue(encoded), "output"),
      (v) => Bun.deepEquals(v, packet),
    );
    await series(
      "js.copy." + size,
      n,
      () => packet.payload.slice(),
      (out) => out.buffer !== packet.payload.buffer && Buffer.compare(out, packet.payload) === 0,
      size,
    );
  }
  await series(
    "wire.i32",
    4096,
    () => {
      const out: number[] = [];
      encodeValue(out, 42);
      return out;
    },
    (out) => Bun.deepEquals(out, [1, 42, 0, 0, 0]),
  );
  const parts = Array.from({ length: 4 }, () => data(1024));
  const expected: number[] = [];
  encodeValue(expected, parts);
  const sequence = new Uint8Array(expected);
  await series(
    "wire.sequence.4096",
    128,
    () => encodeArgs([parts]),
    (out) => Buffer.compare(out, sequence) === 0,
  );
  await series(
    "wire.args.i32",
    4096,
    () => encodeArgs([42]),
    (out) =>
      out.length === 5 && out[0] === 1 && out[1] === 42 && out[2] === 0 && out[3] === 0 && out[4] === 0,
  );
  if (callbackTarget) {
    const handle = api.register_bytes_callback();
    try {
      for (const [size, n] of payloadCases) {
        const input = data(size);
        await series(
          "invokeCallback." + size,
          n,
          () => invokeCallback(lib, handle, input),
          (value) => value === size,
          size,
        );
      }
    } finally {
      revokeCallback(lib, handle);
    }
  }
  return rows;
}


// Run independently of measure() so observation cannot affect timing.
export async function callbackCounters(api: Api, lib: FfiLib) {
  const observerPath = import.meta.dir + "/../../../packages/bffi/src/runtime/wire-pool.ts";
  const observe = (await Bun.file(observerPath).exists())
    ? ((await import(observerPath)) as typeof import("../../../packages/bffi/src/runtime/wire-pool.ts"))
        .observeCallbackScratch
    : undefined;
  const snapshot = observe?.(lib);
  const handle = api.register_bytes_callback();
  try {
    return payloadCases.map(([size]) => {
      const input = data(size);
      const before = snapshot?.();
      for (let i = 0; i < 4; i++) {
        check(invokeCallback(lib, handle, input) === size, "invokeCallback." + size);
      }
      return {
        payloadBytesPerCall: size,
        calls: 4,
        before: before ?? null,
        after: snapshot?.() ?? null,
      };
    });
  } finally {
    revokeCallback(lib, handle);
  }
}
