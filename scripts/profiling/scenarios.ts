// SPDX-License-Identifier: MIT
import { bindJsCallback, pumpUntil, type FfiLib } from "@z2net/bffi";
import { streamLength, type Plan, type ProfileOptions } from "./config.ts";
import { memory, type Sample, type Snapshot } from "./metrics.ts";

export interface Fixture extends Disposable {
  provenance(): string;
  add(x: number, y: number): number;
  echo(bytes: Uint8Array): Uint8Array;
  bounce(handle: bigint): number;
  answer(): Promise<number>;
  drain(): bigint;
  items(): AsyncIterable<number>;
}

function check(ok: boolean, name: string) {
  if (!ok) throw new Error("unexpected fixture result in " + name);
}

type Counts = Omit<Sample, "durationMs">;
type Batch = () => Counts | Promise<Counts>;

function prepare(api: Fixture, row: Plan, options: ProfileOptions, handle?: bigint): Batch {
  const { iterations: n, concurrency } = options;
  switch (row.kind) {
    case "sync":
      return () => {
        let operations = 0;
        for (; operations < n; operations++) check(api.add(operations, 1) === operations + 1, "add");
        return { operations };
      };
    case "buffer": {
      const input = Uint8Array.from({ length: row.bytes }, (_, i) => (i * 31 + 1) & 255);
      const expected = input.slice();
      return () => {
        let operations = 0,
          bytes = 0;
        for (; operations < n; operations++) {
          const copy = api.echo(input);
          check(copy.buffer !== input.buffer && Buffer.compare(copy, expected) === 0, "echo");
          bytes += copy.length;
        }
        return { operations, bytes };
      };
    }
    case "callback": {
      if (handle === undefined) throw new Error("missing callback");
      return () => {
        let operations = 0;
        for (; operations < n; operations++) check(api.bounce(handle) === 42, "bounce");
        return { operations };
      };
    }
    case "async":
      return async () => {
        let operations = 0;
        while (operations < n) {
          const tasks: Promise<number>[] = [];
          try {
            const width = Math.min(concurrency, n - operations);
            for (let i = 0; i < width; i++) tasks.push(api.answer());
          } catch (cause) {
            if (tasks.length) await pumpUntil(Promise.allSettled(tasks), api.drain);
            throw cause;
          }
          const results = await pumpUntil(Promise.allSettled(tasks), api.drain);
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
            check(result.value === 42, "answer");
            operations++;
          }
        }
        return { operations };
      };
    case "stream":
      return async () => {
        let operations = 0,
          elements = 0;
        for (; operations < n; operations++) {
          let count = 0;
          for await (const item of api.items()) check(item === count++, "stream order");
          check(count === streamLength, "stream length");
          elements += count;
        }
        return { operations, elements };
      };
  }
}

export interface RawRow {
  name: string;
  samples: Sample[];
  before: Snapshot;
  after: Snapshot;
  error?: { stage: string; message: string };
}

export async function measure(
  api: Fixture,
  lib: FfiLib,
  row: Plan,
  options: ProfileOptions,
): Promise<RawRow> {
  const samples: Sample[] = [];
  let stage = "prepare";
  let before = memory();
  try {
    using callback =
      row.kind === "callback" ? bindJsCallback(lib, { ret: "i32", params: [] }, () => 42) : undefined;
    const batch = prepare(api, row, options, callback?.handle);
    for (let i = 0; i < options.warmup; i++) {
      stage = "warmup " + (i + 1);
      await batch();
    }
    before = memory();
    for (let i = 0; i < options.repeats; i++) {
      stage = "batch " + (i + 1);
      const t = performance.now();
      const result = batch();
      const counts = result instanceof Promise ? await result : result;
      const durationMs = performance.now() - t;
      check(
        durationMs > 0 && Number.isFinite(durationMs) && counts.operations === options.iterations,
        row.name,
      );
      samples.push({ ...counts, durationMs });
    }
    stage = "dispose";
    return { name: row.name, samples, before, after: memory() };
  } catch (cause) {
    return { name: row.name, samples, before, after: memory(), error: { stage, message: String(cause) } };
  }
}
