// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import { isMainThread } from "node:worker_threads";

interface Lane {
  runtime: string;
  descriptor: string;
  library: string;
  generated: string;
  observer?: string;
  profile: "v1" | "full-1";
  fixture?: "scalar";
  loader: "generic" | "generated";
  copyRelease?: boolean;
}

interface Work {
  scenario: string;
  operations: number;
  size?: number;
  width?: number;
  workers?: number;
  phase: "timing" | "accounting" | "latency";
}

const counterNames = [
  "entries", "frames", "frameBytes", "copies", "copyBytes", "releases", "liveCredits",
  "peakCredits", "reservations", "published", "reserveBytes", "storageAllocations",
  "bufferHeaders", "bufferCacheHits", "factory", "reset", "drop", "frameEvents", "frameGrowth",
  "canonicalKeyEvents", "canonicalKeyGrowth", "errorFrameEvents", "errorFrameGrowth",
  "errorPayloadEvents", "errorPayloadGrowth", "errorTextEvents", "errorTextGrowth",
  "decodedValueEvents", "decodedValueGrowth", "nativeEvents", "nativeGrowth",
];

function openCounters(library: string) {
  return dlopen(library, {
    bffi_fixture_accounting: { args: ["u8"], returns: "void" },
    bffi_fixture_counter: { args: ["u32"], returns: "u64" },
  });
}

function counterSnapshot(image: ReturnType<typeof openCounters>) {
  return Object.fromEntries(counterNames.map((name, i) => [name, image.symbols.bffi_fixture_counter(i)]));
}

function counterDelta(before: Record<string, bigint>, after: Record<string, bigint>) {
  return Object.fromEntries(Object.keys(after).map(name => [name, Number(after[name]! - before[name]!)]));
}

async function prepare(lane: Lane, work: Work) {
  const runtime = await import(lane.runtime);
  const bindings = await import(lane.generated);
  const source = await Bun.file(lane.descriptor).text();
  const full = lane.profile === "full-1";
  const options = { bufferCopyRelease: lane.copyRelease === true };
  const observed = full && work.phase === "accounting"
    ? await (await import(lane.observer!)).loadResources(lane.library, lane.descriptor, true) : undefined;
  const api = observed ? {
    ...Object.fromEntries(["add", "add_frame", "echo", "echo_bigint", "bounce", "register_bytes_callback"]
      .map(name => [name, (...args: unknown[]) => observed.call(name, ...args)])),
    ...observed.session.constructors,
    ...observed.session,
    batch: { add_frame: (args: unknown[]) => observed.batch("add_frame", args) },
  } : full
    ? lane.loader === "generated" ? bindings.load(lane.library) : runtime.load(source, lane.library)
    : lane.loader === "generated" ? bindings.createApiFromJson(lane.library, options)
      : runtime.createApi(JSON.parse(source), lane.library, options);
  assert(!full || (observed?.projection.contract ?? api.contract).profile === "full-1");

  const input = Uint8Array.from({ length: work.size ?? 64 }, (_, i) => (i * 31 + 1) & 255);
  const outputs: Uint8Array[] = [];
  let checksum = 0;
  const callbacks = ["callback", "native-invoke", "mixed"].includes(work.scenario);
  const legacy = !full && callbacks ? dlopen(lane.library,
    runtime.buildDeclarations(JSON.parse(source), { callbacks: true })) : undefined;
  let ticket: { handle?: bigint; revoke?(): void; [Symbol.dispose]?(): void } | undefined;
  let nativeTicket: unknown;
  if (work.scenario === "callback" || work.scenario === "mixed") {
    ticket = full ? api.callbacks.bind("empty", () => 42)
      : runtime.bindJsCallback(legacy!.symbols, { ret: "i32", params: [] }, () => 42);
  }
  if (work.scenario === "native-invoke") {
    const raw = api.register_bytes_callback();
    nativeTicket = full ? api.callbacks.nativeTicket("native_bytes", raw) : raw;
  }
  const scalar = work.scenario === "getter" ? (full ? api.Scalar(2) : new api.scalar(2)) : null;
  const counters = full && work.phase === "accounting" && !work.workers ? openCounters(lane.library) : undefined;
  const snapshot = () => counters && counterSnapshot(counters);
  const memory = () => {
    const { heapUsed, heapTotal, external, rss, arrayBuffers } = process.memoryUsage();
    return { heapUsed, heapTotal, external, rss, arrayBuffers };
  };
  const bounce = () => Number(api.bounce(full ? ticket : ticket!.handle));

  const bigint = 9007199254740993n;
  const operations: Record<string, (i: number) => void> = {
    add: i => { checksum += api.add(i, 1); },
    frame: i => { checksum += api.add_frame(i, 1); },
    getter: () => { checksum += scalar.count; },
    bigint: () => { if (api.echo_bigint(bigint) === bigint) checksum++; },
    bytes: () => { outputs.push(api.echo(input)); },
    callback: () => { checksum += bounce(); },
    "native-invoke": () => {
      checksum += Number(full ? api.callbacks.invoke(nativeTicket, input)
        : runtime.invokeCallback(legacy!.symbols, nativeTicket, input));
    },
    mixed: i => { checksum += api.add(i, 1) + bounce(); outputs.push(api.echo(input)); },
    pool: () => {
      const decoder = api.pools.Decoder.acquire();
      checksum += decoder.value();
      decoder.release();
    },
    fresh: () => {
      const decoder = api.FreshDecoder();
      checksum += decoder.value();
      decoder.release();
    },
  };
  const operation = operations[work.scenario];
  assert(work.scenario === "batch" || operation, "Unknown workload " + work.scenario);
  const args = work.scenario === "batch" ? Array.from({ length: work.operations / work.width! },
    (_, batch) => Array.from({ length: work.width! }, (_, i) => [batch * work.width! + i, 1])) : [];
  const batchOutput: { ok: boolean; value: number }[][] = [];
  const batch = () => {
    for (const values of args) batchOutput.push(api.batch.add_frame(values));
  };
  const start = () => { checksum = 0; outputs.length = 0; batchOutput.length = 0; };
  const workload = () => {
    if (work.scenario === "batch") batch();
    else for (let i = 0; i < work.operations; i++) operation!(i);
  };
  const verify = () => {
    const count = work.operations;
    const sum = count * (count + 1) / 2;
    if (work.scenario === "batch") {
      for (const rows of batchOutput) {
        assert.equal(rows.length, work.width);
        for (const row of rows) {
          assert.equal(row.ok, true);
          checksum += row.value;
        }
      }
    }
    const expected: Record<string, number> = {
      add: sum, batch: sum, frame: sum, getter: count * 2, bigint: count, bytes: 0,
      callback: count * 42, "native-invoke": count * input.length, mixed: sum + count * 42,
      pool: 0, fresh: 0,
    };
    assert.equal(checksum, expected[work.scenario]);
    const expectedBytes = work.scenario === "bytes" || work.scenario === "mixed" ? count : 0;
    assert.equal(outputs.length, expectedBytes);
    for (const output of outputs) {
      assert.notEqual(output.buffer, input.buffer);
      assert.equal(Buffer.compare(output, input), 0);
    }
    return [checksum, expectedBytes * input.length];
  };
  const measure = () => {
    start();
    const before = process.hrtime.bigint();
    workload();
    const after = process.hrtime.bigint();
    return { ns: Number(after - before), startNs: before.toString(), stopNs: after.toString(),
      ops: work.operations, checksum: verify() };
  };

  return {
    measure,
    accounting() {
      const before = snapshot();
      const jsBefore = observed?.storage();
      counters?.symbols.bffi_fixture_accounting(1);
      const sample = measure();
      counters?.symbols.bffi_fixture_accounting(0);
      const after = snapshot();
      const jsAfter = observed?.storage();
      const delta = before && after && counterDelta(before, after);
      return {
        sample, counters: delta ?? null, memory: memory(),
        registry: full ? api.registry() : null, activity: full ? api.activity() : null,
        // These do not stand for all allocator calls.
        scope: full ? "native explicit storage and JS FFI transport observations" : "W16 internal counts unavailable",
        jsRuntimeStorage: jsBefore && jsAfter ? Object.fromEntries(
          Object.keys(jsAfter).map(key => [key, jsAfter[key] - jsBefore[key]]),
        ) : null,
      };
    },
    latency() {
      if (!operation || work.operations < 10000) return null;
      const ns: number[] = [];
      const clockNs: number[] = [];
      start();
      for (let i = 0; i < work.operations; i++) {
        let tick = process.hrtime.bigint();
        clockNs.push(Number(process.hrtime.bigint() - tick));
        tick = process.hrtime.bigint();
        operation(i);
        ns.push(Number(process.hrtime.bigint() - tick));
      }
      return { unit: "ns", clock: "process.hrtime.bigint", overheadNs: clockNs, samples: ns, checksum: verify() };
    },
    async close() {
      scalar?.[Symbol.dispose]();
      if (nativeTicket !== undefined) {
        if (full) (nativeTicket as { revoke(): void }).revoke();
        else runtime.revokeCallback(legacy!.symbols, nativeTicket);
      }
      if (ticket) {
        if (full) ticket.revoke!();
        else ticket[Symbol.dispose]!();
      }
      try {
        if (full) assert.equal(await api.close({ pump: api.pump, timeoutMs: 1000 }), "closed");
        else api[Symbol.dispose]();
        const after = snapshot();
        if (after) assert.equal(after.liveCredits, 0n);
        observed?.closeImage();
        return after ? { credits: Number(after.liveCredits), drops: Number(after.drop), factory: Number(after.factory) } : null;
      } finally {
        counters?.close();
        legacy?.close();
      }
    },
  };
}

function workerExchange(worker: Worker, message: unknown) {
  return new Promise<any>((resolve, reject) => {
    const fail = (event: Event) => { cleanup(); reject(event); };
    const receive = (event: MessageEvent) => {
      cleanup();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error("Worker did not reply")); }, 30000);
    function cleanup() {
      clearTimeout(timer);
      worker.removeEventListener("error", fail);
      worker.removeEventListener("message", receive);
    }
    worker.addEventListener("error", fail);
    worker.addEventListener("message", receive);
    worker.postMessage(message);
  });
}

if (isMainThread) {
  const lane: Lane = JSON.parse(Bun.argv[2]!);
  const work: Work = JSON.parse(Bun.argv[3]!);
  assert.equal(Bun.version, "1.5.0");
  const width = work.workers ?? 0;
  let output: unknown;
  if (width) {
    assert.equal(work.operations % width, 0);
    const workers = Array.from({ length: width }, () => new Worker(import.meta.url));
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const global = lane.profile === "full-1" && work.phase === "accounting" ? openCounters(lane.library) : undefined;
    try {
      await Promise.all(workers.map(worker => workerExchange(worker, {
        lane, work: { ...work, operations: work.operations / width }, buffer: gate.buffer,
      })));
      const samples = [];
      for (let i = 0; i < (work.phase === "timing" ? 9 : 3); i++) {
        Atomics.store(gate, 0, 0);
        Atomics.store(gate, 1, 0);
        const replies = workers.map(worker => workerExchange(worker, { command: work.phase }));
        const deadline = performance.now() + 30000;
        while (Atomics.load(gate, 1) !== width) {
          assert(performance.now() < deadline, "Worker start barrier did not fill");
          await Bun.sleep(0);
        }
        const before = global && counterSnapshot(global);
        if (i >= 2) global?.symbols.bffi_fixture_accounting(1);
        const start = process.hrtime.bigint();
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const rows = await Promise.all(replies);
        const endToEndNs = Number(process.hrtime.bigint() - start);
        const stamps = rows.map(row => row.sample ?? row);
        let earliest = BigInt(stamps[0].startNs);
        let latest = BigInt(stamps[0].stopNs);
        for (const stamp of stamps) {
          const first = BigInt(stamp.startNs), last = BigInt(stamp.stopNs);
          if (first < earliest) earliest = first;
          if (last > latest) latest = last;
        }
        const ns = Number(latest - earliest);
        global?.symbols.bffi_fixture_accounting(0);
        const after = global && counterSnapshot(global);
        if (i >= 2) {
          samples.push({
            ns, endToEndNs, ops: work.operations, workers: rows,
            ...(before && after ? { counters: counterDelta(before, after) } : {}),
            checksum: rows.map(row => row.sample?.checksum ?? row.checksum),
          });
        }
      }
      const cleanup = await Promise.all(workers.map(worker => workerExchange(worker, { command: "close" })));
      const credits = global ? Number(counterSnapshot(global).liveCredits) : null;
      if (global) assert.equal(credits, 0);
      output = { samples, cleanup, credits };
    } finally {
      global?.close();
      for (const worker of workers) worker.terminate();
    }
  } else {
    const session = await prepare(lane, work);
    const warmup = [session.measure(), session.measure()];
    try {
      output = {
        warmup,
        samples: work.phase === "timing" ? Array.from({ length: 7 }, session.measure) : [],
        latency: work.phase === "latency" ? session.latency() : null,
        accounting: work.phase === "accounting" ? session.accounting() : null,
      };
    } finally {
      Object.assign(output ?? {}, { cleanup: await session.close() });
    }
  }
  console.log(JSON.stringify(output, (_key, value) => typeof value === "bigint" ? value.toString() : value));
} else {
  let session: Awaited<ReturnType<typeof prepare>>;
  let gate: Int32Array;
  self.onmessage = async ({ data }) => {
    try {
      if (!data.command) {
        gate = new Int32Array(data.buffer);
        session = await prepare(data.lane, data.work);
        self.postMessage({ ready: true });
        return;
      }
      if (data.command === "close") {
        self.postMessage({ cleanup: await session.close() });
        return;
      }
      Atomics.add(gate, 1, 1);
      assert.notEqual(Atomics.wait(gate, 0, 0, 30000), "timed-out");
      self.postMessage(data.command === "accounting" ? session.accounting() : session.measure());
    } catch (error) {
      self.postMessage({ error: String(error) });
    }
  };
}
