// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { dlopen, ptr } from "bun:ffi";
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
  phase: "timing" | "accounting" | "latency" | "check";
}

const counterNames = [
  "entries",
  "frames",
  "frameBytes",
  "copies",
  "copyBytes",
  "releases",
  "liveCredits",
  "peakCredits",
  "reservations",
  "published",
  "reserveBytes",
  "storageAllocations",
  "bufferHeaders",
  "bufferCacheHits",
  "factory",
  "reset",
  "drop",
  "frameEvents",
  "frameGrowth",
  "canonicalKeyEvents",
  "canonicalKeyGrowth",
  "errorFrameEvents",
  "errorFrameGrowth",
  "errorPayloadEvents",
  "errorPayloadGrowth",
  "errorTextEvents",
  "errorTextGrowth",
  "decodedValueEvents",
  "decodedValueGrowth",
  "nativeEvents",
  "nativeGrowth",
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
  return Object.fromEntries(
    Object.keys(after).map((name) => {
      const start = before[name],
        stop = after[name];
      assert(typeof start === "bigint" && typeof stop === "bigint", "Missing fixture counter " + name);
      return [name, Number(stop - start)];
    }),
  );
}

function memory() {
  const { heapUsed, heapTotal, external, rss, arrayBuffers } = process.memoryUsage();
  return { heapUsed, heapTotal, external, rss, arrayBuffers };
}

type Counts = Record<string, number>;

function delta(before: Counts, after: Counts) {
  return Object.fromEntries(Object.entries(after).map(([k, n]) => [k, n - (before[k] ?? 0)]));
}

// Accounting only. Mirror openProjectedFullBinding, including its owner limit.
// Observe actual projected symbols and the destination of each native copy.
// Counts cover the transport boundary, not the JS engine or all malloc calls.
async function observeFull(lane: Lane, source: string) {
  const root = lane.runtime.slice(0, -"/index.ts".length);
  const { parseFullContract } = await import(root + "/codegen/full.ts");
  const { openFullImage } = await import(root + "/loader/full.ts");
  const { openFullSession } = await import(root + "/runtime/full-delivery.ts");
  const { fullResourceTransport } = await import(root + "/runtime/full-resource-transport.ts");
  const { fullTaskTrampoline, fullStreamTrampoline } = await import(root + "/runtime/full-trampoline.ts");
  const projection = parseFullContract(source);
  const image = openFullImage(projection, lane.library);
  const slots = new WeakSet<ArrayBufferLike>();
  const scratch = new WeakSet<ArrayBufferLike>();
  const results = new WeakSet<ArrayBufferLike>();
  const pointers = new Map<unknown, Uint8Array>();
  const js = { slots: 0, slotBytes: 0, frameEntries: 0, frameBytes: 0, scratchHits: 0,
    scratchNew: 0, scratchCapacityObserved: 0, resultCopies: 0, resultCopyBytes: 0 };
  const ffi: Counts = {};
  const entries: Counts = {};
  for (const row of projection.rows)
    entries[row.index] = 0;
  const symbols: Record<string, unknown> = {};
  const controls = new Map<string, unknown>();
  for (const { suffix, symbol } of projection.operations) {
    const fn = image.symbols[symbol];
    assert.equal(typeof fn, "function");
    ffi[suffix] = 0;
    const wrapped = (...args: unknown[]) => {
      ffi[suffix] = (ffi[suffix] ?? 0) + 1;
      const rowIndex = suffix.startsWith("direct_") ? Number(suffix.slice(7))
        : ["batch", "call", "exclusive_call"].includes(suffix) ? Number(args[1]) : undefined;
      if (rowIndex !== undefined) {
        assert(Object.hasOwn(entries, rowIndex), "Unknown contract entry");
        entries[rowIndex] = (entries[rowIndex] ?? 0) + 1;
      }
      for (const arg of args) {
        if (!(arg instanceof BigUint64Array || arg instanceof Uint32Array) || slots.has(arg.buffer)) continue;
        slots.add(arg.buffer);
        js.slots++;
        js.slotBytes += arg.buffer.byteLength;
      }
      const index = suffix === "batch" ? 2 : suffix === "call" || suffix === "exclusive_call" ? 3
        : suffix === "callback_invoke" ? 2 : -1;
      if (index >= 0) {
        const view = pointers.get(args[index]);
        assert(view, "Unobserved frame");
        js.frameEntries++;
        js.frameBytes += view.byteLength;
        if (scratch.has(view.buffer)) js.scratchHits++;
        else {
          scratch.add(view.buffer);
          js.scratchNew++;
          js.scratchCapacityObserved += view.buffer.byteLength;
        }
      }
      if (suffix === "buffer_copy_release") {
        const view = pointers.get(args[2]);
        assert(view && view.byteLength === Number(args[3]));
        results.add(view.buffer);
        js.resultCopies++;
        js.resultCopyBytes += view.length;
      }
      pointers.clear();
      return fn(...args);
    };
    symbols[symbol] = wrapped;
    controls.set(suffix, wrapped);
  }
  const get = (name: string) => controls.get(name);
  const session = openFullSession(projection.contract, {
    ...fullResourceTransport(projection, symbols),
    pointer(bytes: Uint8Array) {
      const address = ptr(bytes);
      pointers.set(address, bytes);
      return address;
    },
    open: get("open"), call: get("call"), pump: get("pump"), close: get("close"),
    lost: get("lost"), snapshot: get("snapshot"), batch: get("batch"),
    direct: (index: number) => get("direct_" + index), bufferLength: get("buffer_length"),
    bufferCopyRelease: get("buffer_copy_release"), bufferFree: get("buffer_free"),
    taskAttach: get("task_attach"), taskCancel: get("task_cancel"), taskDiscard: get("task_discard"),
    streamNext: get("stream_next"), streamWake: get("stream_wake"), streamDrop: get("stream_drop"),
    taskTrampoline: fullTaskTrampoline, streamTrampoline: fullStreamTrampoline,
    uncertainOutcome() { throw new Error("Uncertain transport outcome"); },
  }, 64, undefined, false, projection);
  const functions: Record<string, unknown> = {};
  const batch: Record<string, unknown> = {};
  for (const row of projection.rows) {
    if (row.classIndex !== null) continue;
    functions[row.row.name] = session.bind(row);
    if (row.row.batch) batch[row.row.name] = (args: unknown[]) => session.batch(row, args);
  }
  return {
    api: { ...functions, ...session, ...session.constructors, batch, contract: projection.contract },
    entries: () => ({ ...entries }),
    storage: () => ({ ...js }), ffi: () => ({ ...ffi }), results,
    diagnostics: () => ({ registry: session.registry(), activity: session.activity(), snapshot: session.snapshot() }),
    closeImage() {
      assert.equal(session.state, "closed");
      assert.equal(session.activeHandlers, 0);
      image.close();
    },
  };
}

async function prepare(lane: Lane, work: Work) {
  const runtime = await import(lane.runtime);
  const bindings = lane.loader === "generated" ? await import(lane.generated) : undefined;
  const source = await Bun.file(lane.descriptor).text();
  const descriptor = JSON.parse(source);
  const full = lane.profile === "full-1";
  const options = { bufferCopyRelease: lane.copyRelease === true };
  const observed = full && work.phase === "accounting" ? await observeFull(lane, source) : undefined;
  const legacyFfi: Counts = {};
  function genericV1() {
    if (work.phase !== "accounting" || work.scenario !== "bytes")
      return runtime.createApi(descriptor, lane.library, options);
    const lib = runtime.initializeLib(descriptor, lane.library, options);
    assert.equal(typeof lib.bffi_buffer_copy_release_v1 === "function", options.bufferCopyRelease);
    return runtime.createApiFromLib(descriptor, new Proxy(lib, {
      get(target, key) {
        const fn = Reflect.get(target, key);
        if (typeof fn !== "function" || typeof key !== "string") return fn;
        return (...args: unknown[]) => {
          legacyFfi[key] = (legacyFfi[key] ?? 0) + 1;
          return fn(...args);
        };
      },
    }));
  }
  const api = observed?.api ?? (full
    ? bindings ? bindings.load(lane.library) : runtime.load(source, lane.library)
    : bindings ? bindings.createApiFromJson(lane.library, options) : genericV1());
  assert.equal(descriptor.abiVersion ?? 1, full ? 2 : 1);
  if (full) {
    assert.equal(api.contract.profile, "full-1");
    assert.equal(api.contract.contractHash, descriptor.contractHash);
    assert.equal(api.contract.functions.find((f: { name: string }) => f.name === "add").route, "direct");
    assert.equal(api.contract.functions.find((f: { name: string }) => f.name === "add_frame").route, "frame");
  } else if (bindings) assert.deepEqual(bindings.moduleJson, descriptor);
  const route = { profile: lane.profile, abi: descriptor.abiVersion ?? 1, loader: lane.loader,
    entry: full ? bindings ? "load-generated" : "load" : bindings ? "createApiFromJson" : "createApi",
    contract: descriptor.contractHash ?? descriptor.module, copyRelease: full || options.bufferCopyRelease,
    scenario: work.scenario, controlHash: full ? api.contract.contractHash : descriptor.exportsHash,
    rows: full ? api.contract.functions.map((f: { name: string; route: string }, index: number) =>
      ({ name: f.name, route: f.route, index })) : descriptor.functions.map((f: { name: string }) => f.name) };
  const ffi = () => observed?.ffi() ?? { ...legacyFfi };

  const input = Uint8Array.from({ length: work.size ?? 64 }, (_, i) => (i * 31 + 1) & 255);
  const outputs: Uint8Array[] = [];
  let checksum = 0;
  const callbacks = ["callback", "native-invoke", "mixed"].includes(work.scenario);
  const legacy =
    !full && callbacks
      ? dlopen(lane.library, runtime.buildDeclarations(JSON.parse(source), { callbacks: true }))
      : undefined;
  const legacySymbols = legacy?.symbols;
  assert(full || !callbacks || legacySymbols, "Missing legacy callback symbols");
  type Ticket = { handle?: bigint; revoke?(): void; [Symbol.dispose]?(): void };
  let ticket: Ticket | undefined;
  let nativeTicket: unknown;
  let bounce: () => number;
  if (work.scenario === "callback" || work.scenario === "mixed") {
    const bound: Ticket = full
      ? api.callbacks.bind("empty", () => 42)
      : runtime.bindJsCallback(legacySymbols, { ret: "i32", params: [] }, () => 42);
    assert(
      bound &&
        (full
          ? typeof bound.revoke === "function"
          : typeof bound.handle === "bigint" && typeof bound[Symbol.dispose] === "function"),
    );
    ticket = bound;
    bounce = () => Number(api.bounce(full ? bound : bound.handle));
  }
  if (work.scenario === "native-invoke") {
    const raw = api.register_bytes_callback();
    nativeTicket = full ? api.callbacks.nativeTicket("native_bytes", raw) : raw;
  }
  const scalar = work.scenario === "getter" ? (full ? api.Scalar(2) : new api.scalar(2)) : null;
  const counters =
    full && work.phase === "accounting" && !work.workers ? openCounters(lane.library) : undefined;
  const snapshot = () => counters && counterSnapshot(counters);

  const bigint = 9007199254740993n;
  const pairs = (work.scenario === "batch" || (work.scenario === "frame" && work.operations === 16384))
    ? Array.from({ length: work.operations }, (_, i): [number, number] => [i, 1]) : undefined;
  const answers = pairs && new Float64Array(work.operations);
  const operations: Record<string, (i: number) => void> = {
    add: (i) => {
      checksum += api.add(i, 1);
    },
    frame: (i) => {
      const args = pairs?.[i];
      const value = args ? api.add_frame(args[0], args[1]) : api.add_frame(i, 1);
      if (answers) answers[i] = value;
      checksum += value;
    },
    getter: () => {
      checksum += scalar.count;
    },
    bigint: () => {
      if (api.echo_bigint(bigint) === bigint) checksum++;
    },
    bytes: () => {
      outputs.push(api.echo(input));
    },
    callback: () => {
      checksum += bounce();
    },
    "native-invoke": () => {
      checksum += Number(
        full
          ? api.callbacks.invoke(nativeTicket, input)
          : runtime.invokeCallback(legacySymbols, nativeTicket, input),
      );
    },
    mixed: (i) => {
      checksum += api.add(i, 1) + bounce();
      outputs.push(api.echo(input));
    },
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
  let args: number[][][] = [];
  if (work.scenario === "batch") {
    const width = work.width;
    assert(
      width !== undefined && Number.isSafeInteger(width) && width > 0 && work.operations % width === 0,
      "Invalid batch width",
    );
    assert(pairs);
    args = Array.from({ length: work.operations / width }, (_, i) => pairs.slice(i * width, (i + 1) * width));
  }
  const batch = () => {
    assert(answers);
    let i = 0;
    for (const values of args) {
      const rows = api.batch.add_frame(values);
      if (rows.length !== values.length) throw new Error("Missing batch result at " + i);
      for (const row of rows) {
        if (row.ok !== true) throw new Error("Failed batch item " + i);
        answers[i++] = row.value;
        checksum += row.value;
      }
    }
  };
  const start = () => {
    checksum = 0;
    outputs.length = 0;
    answers?.fill(NaN);
  };
  const operation =
    work.scenario === "batch"
      ? batch
      : Object.hasOwn(operations, work.scenario)
        ? operations[work.scenario]
        : undefined;
  assert(operation, "Unknown workload " + work.scenario);
  const workload = () => {
    if (work.scenario === "batch") batch();
    else for (let i = 0; i < work.operations; i++) operation(i);
  };
  const verify = () => {
    const count = work.operations;
    const sum = (count * (count + 1)) / 2;
    if (answers) for (let i = 0; i < count; i++) assert.equal(answers[i], i + 1);
    const expected: Record<string, number> = {
      add: sum,
      batch: sum,
      frame: sum,
      getter: count * 2,
      bigint: count,
      bytes: 0,
      callback: count * 42,
      "native-invoke": count * input.length,
      mixed: sum + count * 42,
      pool: 0,
      fresh: 0,
    };
    assert.equal(checksum, expected[work.scenario]);
    const expectedBytes = work.scenario === "bytes" || work.scenario === "mixed" ? count : 0;
    assert.equal(outputs.length, expectedBytes);
    const unique = new Set<ArrayBufferLike>();
    for (const output of outputs) {
      assert(output instanceof Uint8Array && !unique.has(output.buffer));
      unique.add(output.buffer);
      if (observed) assert(observed.results.has(output.buffer), "Intermediate output copy");
      assert.notEqual(output.buffer, input.buffer);
      assert.equal(Buffer.compare(output, input), 0);
    }
    return [checksum, expectedBytes * input.length];
  };
  const measure = (timed = true) => {
    start();
    const before = timed ? process.hrtime.bigint() : 0n;
    workload();
    const after = timed ? process.hrtime.bigint() : 0n;
    return {
      ns: Number(after - before),
      startNs: before.toString(),
      stopNs: after.toString(),
      ops: work.operations,
      checksum: verify(),
    };
  };

  return {
    route,
    measure,
    diagnostics: () => observed?.diagnostics(),
    accounting() {
      const before = snapshot();
      const jsBefore = observed?.storage();
      const ffiBefore = ffi();
      const entriesBefore = observed?.entries();
      const heapBefore = memory();
      counters?.symbols.bffi_fixture_accounting(1);
      const sample = measure(false);
      counters?.symbols.bffi_fixture_accounting(0);
      const heapAfter = memory();
      const after = snapshot();
      const jsAfter = observed?.storage();
      const ffiAfter = ffi();
      const entriesAfter = observed?.entries();
      return {
        sample, before, after, counters: before && after && counterDelta(before, after),
        heapBefore, heapAfter, heapDelta: delta(heapBefore, heapAfter),
        entriesBefore, entriesAfter,
        entries: entriesBefore && entriesAfter && delta(entriesBefore, entriesAfter),
        ffiBefore, ffiAfter, ffi: delta(ffiBefore, ffiAfter),
        jsBefore, jsAfter, jsRuntimeStorage: jsBefore && jsAfter && delta(jsBefore, jsAfter),
        owner: observed?.api.owner,
        diagnostics: !work.workers ? observed?.diagnostics() : undefined,
        adapter: full ? "openFullImage + openFullSession, selected loader verified separately before timing"
          : work.scenario === "bytes" ? "initializeLib + createApiFromLib, traced buffer symbols" : route.entry,
        scope: full ? "Projected transport, bound once, scoped native storage, final buffer identity checked"
          : "Legacy public results, buffer controls observed for generic echo",
        unavailable: full ? [] : ["N/A: legacy has no fixture counters for native allocation, slots, scratch, cache, frames, credits or tickets",
          "N/A: non-echo legacy FFI internals are not exported"],
      };
    },
    latency() {
      if (work.scenario === "batch" || work.operations < 10000) return null;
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
      return {
        ops: work.operations,
        unit: "ns",
        clock: "process.hrtime.bigint",
        overheadNs: clockNs,
        samples: ns,
        checksum: verify(),
      };
    },
    async close() {
      scalar?.[Symbol.dispose]();
      if (nativeTicket !== undefined) {
        if (full) {
          assert(
            nativeTicket &&
              typeof nativeTicket === "object" &&
              "revoke" in nativeTicket &&
              typeof nativeTicket.revoke === "function",
          );
          nativeTicket.revoke();
        } else runtime.revokeCallback(legacySymbols, nativeTicket);
      }
      if (ticket) {
        if (full) {
          assert(ticket.revoke);
          ticket.revoke();
        } else {
          const dispose = ticket[Symbol.dispose];
          assert(dispose);
          dispose.call(ticket);
        }
      }
      if (observed) await Promise.resolve();
      const final = observed?.diagnostics();
      if (final) {
        assert.equal(final.snapshot.outstanding, final.registry.poolIdle);
        assert.equal(final.snapshot.lost, 0n);
        for (const [key, n] of Object.entries(final.activity))
          if (key !== "owner") assert.equal(n, 0n, key);
        for (const [key, n] of Object.entries(final.registry))
          if (!["owner", "poolIdle", "poolBytes"].includes(key)) assert.equal(n, 0n, key);
      }
      try {
        if (full) assert.equal(await api.close({ pump: api.pump, timeoutMs: 1000 }), "closed");
        else api[Symbol.dispose]();
        const after = snapshot();
        if (after) assert.equal(after.liveCredits, 0n);
        observed?.closeImage();
        return { final, after, closed: true, order: [...(scalar ? ["dispose scalar"] : []),
          ...(ticket || nativeTicket !== undefined ? ["revoke callback"] : []),
          full ? "closed" : "disposed", ...(observed ? ["unload observer"] : [])] };
      } finally {
        counters?.close();
        legacy?.close();
      }
    },
  };
}

type Session = Awaited<ReturnType<typeof prepare>>;
type Sample = ReturnType<Session["measure"]>;
type Row = Sample | ReturnType<Session["accounting"]>;
type Init = { lane: Lane; work: Work; buffer: SharedArrayBuffer };
type Close = { command: "close" };
type Measure = { command: Work["phase"] };
type Diagnostics = { command: "diagnostics" };

function workerExchange(worker: Worker, message: Init): Promise<{ ready: true; route: Session["route"] }>;
function workerExchange(worker: Worker, message: Diagnostics): Promise<ReturnType<Session["diagnostics"]>>;
function workerExchange(
  worker: Worker,
  message: Close,
): Promise<{ cleanup: Awaited<ReturnType<Session["close"]>> }>;
function workerExchange(worker: Worker, message: Measure): Promise<Row>;
function workerExchange(worker: Worker, message: Init | Close | Measure | Diagnostics) {
  return new Promise<unknown>((resolve, reject) => {
    const fail = (event: Event) => {
      cleanup();
      reject(event);
    };
    const receive = (event: MessageEvent) => {
      cleanup();
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Worker did not reply"));
    }, 30000);
    function cleanup() {
      clearTimeout(timer);
      worker.removeEventListener("error", fail);
      worker.removeEventListener("message", receive);
    }
    worker.addEventListener("error", fail);
    worker.addEventListener("message", receive);
    // Dedicated Worker messages take a transfer list, never a Window target origin.
    worker.postMessage(message);
  });
}

if (isMainThread) {
  const [, , laneArg, workArg] = Bun.argv;
  assert(laneArg && workArg, "Expected lane and workload JSON");
  const lane: Lane = JSON.parse(laneArg);
  const work: Work = JSON.parse(workArg);
  assert(lane.profile === "v1" || lane.profile === "full-1");
  assert(lane.loader === "generic" || lane.loader === "generated");
  assert(["timing", "accounting", "latency", "check"].includes(work.phase));
  assert(typeof work.scenario === "string" && Number.isSafeInteger(work.operations) && work.operations > 0);
  assert(work.workers === undefined || (Number.isSafeInteger(work.workers) && work.workers > 0));
  assert.equal(Bun.version, "1.5.0");
  const width = work.workers ?? 0;
  let output: unknown;
  if (width) {
    assert.equal(work.operations % width, 0);
    const workers = Array.from({ length: width }, () => new Worker(import.meta.url));
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const global =
      lane.profile === "full-1" && work.phase === "accounting" ? openCounters(lane.library) : undefined;
    try {
      const ready = await Promise.all(
        workers.map((worker) =>
          workerExchange(worker, {
            lane,
            work: { ...work, operations: work.operations / width },
            buffer: gate.buffer,
          }),
        ),
      );
      const warmup: unknown[] = [], samples: unknown[] = [];
      const timed = work.phase === "timing";
      for (const entry of ready) assert.deepEqual(entry.route, ready[0]?.route);
      for (let i = 0; i < (timed ? 9 : work.phase === "check" ? 1 : 3); i++) {
        Atomics.store(gate, 0, 0);
        Atomics.store(gate, 1, 0);
        const command = i < 2 && work.phase === "accounting" ? "check" : work.phase;
        const exchangeStart = timed ? process.hrtime.bigint() : 0n;
        const replies = workers.map((worker) => workerExchange(worker, { command }));
        const deadline = performance.now() + 30000;
        while (Atomics.load(gate, 1) !== width) {
          assert(performance.now() < deadline, "Worker start barrier did not fill");
          await Bun.sleep(0);
        }
        const before = global && counterSnapshot(global);
        if (i >= 2) global?.symbols.bffi_fixture_accounting(1);
        const start = timed ? process.hrtime.bigint() : 0n;
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        const rows = await Promise.all(replies);
        const stop = timed ? process.hrtime.bigint() : 0n;
        const endToEndNs = Number(stop - exchangeStart);
        const stamps = rows.map((row) => ("sample" in row ? row.sample : row));
        const [initial] = stamps;
        assert(initial, "Missing worker sample");
        let earliest = BigInt(initial.startNs);
        let latest = BigInt(initial.stopNs);
        for (const stamp of stamps) {
          const first = BigInt(stamp.startNs),
            last = BigInt(stamp.stopNs);
          if (first < earliest) earliest = first;
          if (last > latest) latest = last;
        }
        const ns = Number(latest - earliest);
        global?.symbols.bffi_fixture_accounting(0);
        const after = global && counterSnapshot(global);
        const series = i < 2 && work.phase !== "check" ? warmup : samples;
        series.push({
            before, after, startNs: earliest.toString(), stopNs: latest.toString(),
            ns,
            endToEndNs, barrierToReplyNs: Number(stop - start),
            ops: work.operations,
            workers: rows,
            ...(before && after ? { counters: counterDelta(before, after) } : {}),
            checksum: stamps.map((stamp) => stamp.checksum),
          });
      }
      const diagnostics = global && await Promise.all(workers.map(worker => workerExchange(worker, { command: "diagnostics" })));
      const cleanup = await Promise.all(
        workers.map((worker) => workerExchange(worker, { command: "close" })),
      );
      const credits = global ? Number(counterSnapshot(global).liveCredits) : null;
      if (global) assert.equal(credits, 0);
      output = { route: ready[0]?.route, warmup, samples, diagnostics, cleanup, credits, final: global && counterSnapshot(global) };
    } finally {
      global?.close();
      for (const worker of workers) worker.terminate();
    }
  } else {
    const session = await prepare(lane, work);
    try {
      const timed = work.phase === "timing" || work.phase === "latency";
      const warmup = work.phase === "check" ? [] : [session.measure(timed), session.measure(timed)];
      output = {
        route: session.route, warmup,
        samples: work.phase === "timing" ? Array.from({ length: 7 }, () => session.measure())
          : work.phase === "check" ? [session.measure(false)] : [],
        latency: work.phase === "latency" ? session.latency() : null,
        accounting: work.phase === "accounting" ? session.accounting() : null,
      };
    } finally {
      Object.assign(output ?? {}, { cleanup: await session.close() });
    }
  }
  process.stdout.write(
    JSON.stringify({ ...(output as object), pid: process.pid, revision: Bun.revision }, (_key, value) => (typeof value === "bigint" ? value.toString() : value)) + "\n",
  );
} else {
  let session: Session;
  let gate: Int32Array;
  globalThis.addEventListener("message", async ({ data }: MessageEvent<Init | Close | Measure | Diagnostics>) => {
    try {
      if (!("command" in data)) {
        gate = new Int32Array(data.buffer);
        session = await prepare(data.lane, data.work);
        globalThis.postMessage({ ready: true, route: session.route });
        return;
      }
      if (data.command === "close") {
        globalThis.postMessage({ cleanup: await session.close() });
        return;
      }
      if (data.command === "diagnostics") {
        globalThis.postMessage(session.diagnostics());
        return;
      }
      Atomics.add(gate, 1, 1);
      assert.notEqual(Atomics.wait(gate, 0, 0, 30000), "timed-out");
      globalThis.postMessage(data.command === "accounting" ? session.accounting() : session.measure(data.command === "timing"));
    } catch (error) {
      globalThis.postMessage({ error: String(error) });
    }
  });
}
