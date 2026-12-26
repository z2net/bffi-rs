import { builtinDeclarations } from "#bffi/loader/loader.ts";
import type { FfiLib } from "#bffi/runtime/error.ts";
import { expect, spyOn, test } from "bun:test";
import * as ffi from "bun:ffi";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  bindJsCallback,
  CompatibilityError,
  createApi,
  inspectRuntimeV2,
  loadRuntimeV2,
  manageSession,
  type TaskV2,
  NativeErrorV2,
  pumpUntil,
  renderRuntimeV2,
  runtimeContract,
  runtimeSnapshot,
  sealContractV2,
} from "#bffi";

const root = join(import.meta.dir, "../../..");
const dir = join(root, "target/runtime-v2/release");
const library = join(
  dir,
  process.platform === "win32"
    ? "runtime_v2.dll"
    : process.platform === "darwin"
      ? "libruntime_v2.dylib"
      : "libruntime_v2.so",
);
const gate = process.env.BFFI_V2_E2E === "1";

function emit(...args: string[]) {
  const result = Bun.spawnSync([
    join(dir, process.platform === "win32" ? "runtime-v2.exe" : "runtime-v2"),
    ...args,
  ]);
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

test("static profile and oversized metadata cannot initiate native work", async () => {
  const body = await Bun.file(join(root, "crates/bffi/tests/loader_json/v2-body.json")).text();
  const open = spyOn(ffi, "dlopen");
  try {
    expect(() => loadRuntimeV2(sealContractV2(body), library)).toThrow("PROFILE_MISMATCH");
    expect(() => runtimeContract(" ".repeat(8 * 1024 * 1024 + 1))).toThrow("METADATA_LIMIT");
    expect(open).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

test.skipIf(!gate)("real dual library, explicit negotiation and static Inspector", async () => {
  const source = emit();
  const json = join(dir, "runtime.json");
  await Bun.write(json, source);
  expect((await inspectRuntimeV2(json)).libraryCheck).toBe("unchecked");
  const checked = await inspectRuntimeV2(json, { library, compare: json });
  expect(checked.comparison?.equal).toBe(true);
  expect(checked.negotiatedCapabilities).toContain("wake-revoke");
  expect(checked.libraryCheck).toBe("abi-capabilities-and-hash");
  const version = source.replace('"abiVersion":2', '"abiVersion":3');
  expect(() => loadRuntimeV2(version, library)).toThrow("UNSUPPORTED_VERSION");
  expect(() => renderRuntimeV2(source.replace('"repr":"u64"', '"repr":"i64"'))).toThrow(CompatibilityError);
  expect(() => runtimeContract(source.replace('"async",', ""))).toThrow("CAPABILITY_REQUIRED");
  const { contractHash, ...body } = JSON.parse(source);
  body.moduleId = "other.family";
  const changed = source.replace("fixture.lookup", body.moduleId);
  expect(() => runtimeContract(changed)).toThrow("canonical-hash");
  const digest =
    "sha256:" +
    new Bun.CryptoHasher("sha256").update("bffi.contract.v2\0").update(JSON.stringify(body)).digest("hex");
  expect(() => loadRuntimeV2(changed.replace(contractHash, digest), library)).toThrow(
    "negotiate $ CONTRACT_HASH_MISMATCH",
  );
  using legacy = createApi(JSON.parse(emit("legacy")), library);
  expect((legacy.lookup as unknown as (id: bigint) => number)(0n)).toBe(42);
});

test.skipIf(!gate)(
  "generic and generated use the same Rust sync, task, stream and E1 channels",
  async () => {
    const source = emit();
    const output = join(dir, "runtime.gen.ts");
    await Bun.write(output, renderRuntimeV2(source));
    const { load } = await import(pathToFileURL(output).href);
    for (const api of [loadRuntimeV2(source, library), load(library)]) {
      const { find, later, rows } = api.functions;
      try {
        expect(find(0n)).toBe(42);
        expect(() => find(-1n)).toThrow(RangeError);
        expect(() => find(1n << 64n)).toThrow(RangeError);
        expect(await pumpUntil(later(0n), api.pump)).toBe(42);
        expect(await Array.fromAsync(rows(0n))).toEqual([7, 42, 42]);
        const id = (1n << 64n) - 1n;
        const common = {
          name: "Missing",
          message: "Missing",
          payload: [id],
          moduleId: "fixture.lookup",
          errorId: "LookupError",
          category: "typed",
          detailLevel: "typed",
          code: 4097,
        };
        await expect(Promise.resolve().then(() => find(id))).rejects.toMatchObject({
          ...common,
          stage: "sync.call",
        });
        await expect(pumpUntil(later(id), api.pump)).rejects.toMatchObject({
          ...common,
          stage: "async.reject",
        });
        const s = rows(id);
        expect(await s.next()).toEqual({ done: false, value: 7 });
        const item = (await s.next()).value;
        expect(item).toBeInstanceOf(NativeErrorV2);
        expect(item).toMatchObject({ ...common, stage: "stream.item" });
        expect((await s.next()).value).toBe(42);
        await expect(s.next()).rejects.toMatchObject({ ...common, stage: "stream.producer" });
        expect((await s.next()).done).toBe(true);
        await expect(pumpUntil(later(3n), api.pump)).rejects.toMatchObject({
          message: "missing\0item",
          cause: { message: "fixture cause" },
          payload: [3n],
        });
        await expect(pumpUntil(later(4n), api.pump)).rejects.toMatchObject({
          code: 18,
          detailUnavailable: true,
          diagnostic: { reason: "error-bytes", limit: 1048576n },
        });
        await expect(pumpUntil(later(5n), api.pump)).rejects.toMatchObject({ code: 15, category: "timeout" });
        const pending = later(2n);
        expect(pending.cancel()).toBe(true);
        expect(pending.cancel()).toBe(false);
        await expect(pumpUntil(pending, api.pump)).rejects.toMatchObject({ code: 17, category: "cancelled" });
        const stream = rows(id);
        await stream.next();
        await stream.return();
        expect((await stream.next()).done).toBe(true);
        const outstanding = later(2n),
          active = rows(id);
        api.dispose();
        await expect(pumpUntil(outstanding, api.pump)).rejects.toMatchObject({ code: 17 });
        expect((await active.next()).done).toBe(true);
        expect(() => find(0n)).toThrow("closed");
      } finally {
        api.dispose();
      }
    }
  },
  10000,
);

test.skipIf(!gate)("owner credit survives cancellation until the native poll exits", async () => {
  const source = emit();
  const api = loadRuntimeV2(source, library, { lifecycle: "owner-v1", limit: 2, diagnostics: "activity-v1" });
  const session = manageSession(api);
  const control = ffi.dlopen(library, {
    fixture_polling: { args: [], returns: "u32" },
    fixture_release: { args: [], returns: "void" },
  }).symbols;
  const task = api.functions.later?.(6n) as TaskV2;
  const outcome = task.catch((error: NativeErrorV2) => error.code);
  try {
    const deadline = performance.now() + 2000;
    while (!control.fixture_polling() && performance.now() < deadline) await Bun.sleep(1);
    expect(control.fixture_polling()).toBe(1);
    expect(runtimeSnapshot({ api, activity: true }).activity).toMatchObject({ pollingFutures: "1" });
    expect(await session.close({ timeoutMs: 0 })).toBe("pending");
    expect(await session.close({ timeoutMs: 15, pump: api.pump })).toBe("timeout");
    expect(await outcome).toBe(17);
    expect(runtimeSnapshot({ api, activity: true }).activity).toMatchObject({
      pollingFutures: "1",
      taskErrors: "0",
    });
    expect(api.ownerStats()).toMatchObject({ state: "closing", outstanding: 1n, cancelled: 1n, queued: 0n });
    expect(() => api.functions.find?.(0n)).toThrow("closed");
  } finally {
    control.fixture_release();
  }
  expect(await session.close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
  expect(await session.close({ timeoutMs: 0 })).toBe("closed");
  expect(api.ownerStats()).toMatchObject({ state: "closed", pending: 0, retiring: 0, outstanding: 0n });
  expect(api.pump()).toBe(0n);
});

test.skipIf(!gate)("bounded FIFO, queued winner and independent owners", async () => {
  const source = emit();
  const options = { lifecycle: "owner-v1", limit: 40 } as const;
  const output = join(dir, "managed.gen.ts");
  await Bun.write(output, renderRuntimeV2(source));
  const { load } = await import(pathToFileURL(output).href);
  const a = loadRuntimeV2(source, library, options);
  const b = load(library, options);
  const sa = manageSession(a),
    sb = manageSession(b);
  expect(a.ownerStats()?.generation).not.toBe(b.ownerStats().generation);
  const stream = a.functions.rows?.(0n) as AsyncIterableIterator<number>;
  const batch = Array.from({ length: 39 }, () => a.functions.later?.(0n) as TaskV2);
  const deadline = performance.now() + 2000;
  while (a.ownerStats()?.queued !== 39n && performance.now() < deadline) await Bun.sleep(1);
  expect(a.ownerStats()).toMatchObject({ peak: 39n, outstanding: 40n });
  expect(() => a.functions.later?.(0n)).toThrow("TableFull");
  expect(b.functions.find(0n)).toBe(42);
  expect(batch[0]?.cancel()).toBe(false);
  expect(a.pump()).toBe(32n);
  expect(await sa.close({ timeoutMs: 0 })).toBe("pending");
  Bun.gc(true);
  expect(await sa.close({ pump: a.pump, timeoutMs: 2000 })).toBe("closed");
  expect(await Promise.all(batch)).toEqual(Array(39).fill(42));
  expect((await stream.next()).done).toBe(true);
  expect(a.ownerStats()).toMatchObject({
    queued: 0n,
    outstanding: 0n,
    delivered: 39n,
    refused: 1n,
    undelivered: 0n,
  });
  expect(await pumpUntil(b.functions.later(0n), b.pump)).toBe(42);
  expect(await sb.close({ pump: b.pump, timeoutMs: 2000 })).toBe("closed");
});

test.skipIf(!gate)("ready owners rotate within one bounded pump and retire after delivery", async () => {
  const source = emit();
  const options = { lifecycle: "owner-v1", limit: 64 } as const;
  const a = loadRuntimeV2(source, library, options),
    b = loadRuntimeV2(source, library, options);
  const sa = manageSession(a),
    sb = manageSession(b);
  try {
    // Cancel a parked task on the JS thread. try_deliver publishes the
    // ticket before cancel returns, so this test needs no timing assumptions.
    const queue = (api: typeof a) => {
      const task = api.functions.later?.(2n) as TaskV2;
      const outcome = task.catch((error: NativeErrorV2) => error.code);
      expect(task.cancel()).toBe(true);
      return { task, outcome };
    };
    const flood = Array.from({ length: 64 }, () => queue(a).outcome);
    const one = queue(b);
    expect(a.ownerStats()?.queued).toBe(64n);
    expect(b.ownerStats()?.queued).toBe(1n);
    expect(b.pump()).toBe(32n);
    expect(b.ownerStats()).toMatchObject({ cancelled: 1n, retiring: 1, pending: 0 });
    expect(a.ownerStats()).toMatchObject({ cancelled: 31n, pending: 33, retiring: 31 });
    expect(() => a.functions.later?.(0n)).toThrow("completion trampoline limit");
    expect(one.task.cancel()).toBe(false);
    Bun.gc(true);
    expect(a.pump()).toBe(32n);
    expect(a.pump()).toBe(1n);
    expect(await one.outcome).toBe(17);
    expect(await Promise.all(flood)).toEqual(Array(64).fill(17));
  } finally {
    expect(await sa.close({ timeoutMs: 3000, pump: a.pump })).toBe("closed");
    expect(await sb.close({ timeoutMs: 3000, pump: b.pump })).toBe("closed");
  }
  expect(a.ownerStats()).toMatchObject({ retiring: 0, cancelled: 64n, jsRefused: 1, undelivered: 0n });
});

test.skipIf(!gate)(
  "activity counts observed errors, excludes buffered items and isolates owners",
  async () => {
    const source = emit();
    const options = { lifecycle: "owner-v1", limit: 8, diagnostics: "activity-v1" } as const;
    const a = loadRuntimeV2(source, library, options),
      b = loadRuntimeV2(source, library, options);
    const read = (api: typeof a) => runtimeSnapshot({ api, activity: true, memory: false }).activity;
    try {
      expect(runtimeSnapshot({ api: a }).activity).toBeUndefined();
      expect(read({ ...a, ownerStats: b.ownerStats })).toMatchObject({ reason: "read-failed" });
      const stream = a.functions.rows?.(1n) as AsyncIterableIterator<unknown>;
      expect((await stream.next()).value).toBe(7);
      expect(read(a)).toMatchObject({ streamItemErrors: "0" });
      expect((await stream.next()).value).toBeInstanceOf(NativeErrorV2);
      expect((await stream.next()).value).toBe(42);
      await expect(stream.next()).rejects.toMatchObject({ stage: "stream.producer" });
      expect((await stream.next()).done).toBe(true);
      const task = a.functions.later?.(1n) as TaskV2;
      await expect(pumpUntil(task, a.pump)).rejects.toMatchObject({ stage: "async.reject" });
      expect(read(a)).toMatchObject({
        pollingFutures: "0",
        taskErrors: "1",
        streamItemErrors: "1",
        streamProducerErrors: "1",
      });
      expect(read(b)).toMatchObject({
        pollingFutures: "0",
        taskErrors: "0",
        streamItemErrors: "0",
        streamProducerErrors: "0",
      });
    } finally {
      for (const api of [a, b])
        expect(await manageSession(api).close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
    }
    expect(read(a)).toMatchObject({ pollingFutures: null, pollingStatus: "retired", taskErrors: "1" });
  },
);

test.skipIf(!gate)("a nested owner pump returns before callback retirement", async () => {
  const api = loadRuntimeV2(emit(), library, { lifecycle: "owner-v1", limit: 1 });
  const session = manageSession(api);
  const lib = ffi.dlopen(library, {
    ...builtinDeclarations({ callbacks: true }),
    fixture_marker: { args: ["u64"], returns: "i32" },
  }).symbols;
  const task = api.functions.later?.(2n) as TaskV2;
  const outcome = task.catch((e: NativeErrorV2) => e.code);
  const bound = bindJsCallback(lib as unknown as FfiLib, { params: ["i32"], ret: "i32" }, () => {
    bound.revoke();
    return Number(api.pump());
  });
  try {
    expect(task.cancel()).toBe(true);
    expect(lib.fixture_marker(bound.handle)).toBe(1);
    expect(api.ownerStats()).toMatchObject({ pending: 0, retiring: 1, cancelled: 1n });
    Bun.gc(true);
    expect(lib.fixture_marker(bound.handle)).toBe(-1);
    expect(await outcome).toBe(17);
  } finally {
    bound[Symbol.dispose]();
    expect(await session.close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
  }
  expect(api.ownerStats()?.retiring).toBe(0);
});

test.skipIf(!gate)("owner observes undelivered after slot retirement and rejects exactly once", async () => {
  const source = emit();
  expect(() => loadRuntimeV2(source, library, { lifecycle: "owner-v1", limit: 0 })).toThrow(RangeError);
  const api = loadRuntimeV2(source, library, { lifecycle: "owner-v1", limit: 1 });
  const session = manageSession(api);
  const pending = session.run((a) => a.functions.later?.(2n)) as TaskV2;
  const result = pending.catch((e: NativeErrorV2) => e.code);
  expect(() => api.functions.later?.(0n)).toThrow("trampoline limit");
  const { bffi_callback_unset_thread: unset } = ffi.dlopen(library, {
    bffi_callback_unset_thread: { args: [], returns: "u32" },
  }).symbols;
  expect(unset()).toBe(0);
  expect(await session.close({ timeoutMs: 0 })).toBe("pending");
  expect(api.ownerStats()).toMatchObject({ lost: 1n, undelivered: 1n, jsRefused: 1 });
  expect(await session.close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
  expect(await result).toBe(19);
  expect(api.ownerStats()).toMatchObject({
    lost: 0n,
    undelivered: 1n,
    pending: 0,
    retiring: 0,
    outstanding: 0n,
  });
});
