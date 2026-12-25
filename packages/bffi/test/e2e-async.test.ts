/**
 * Real async resolver lifecycle. Build the isolated fixture:
 * cargo build --release --manifest-path packages/bffi/test/testdata/async-fixture/Cargo.toml --target-dir target/async-fixture
 * BFFI_E2E=1 bun test packages/bffi/test/e2e-async.test.ts
 */
import { expect, spyOn, test } from "bun:test";
import { dlopen, JSCallback } from "bun:ffi";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { createApi, renderModule, wrapTask, pumpUntil, type FfiLib, sym } from "#bffi";
import { disposeLib, manageSession } from "#bffi/runtime/dispose.ts";

const binary =
  process.platform === "win32"
    ? "async_fixture.dll"
    : process.platform === "darwin"
      ? "libasync_fixture.dylib"
      : "libasync_fixture.so";
const path = join(import.meta.dir, "..", "..", "..", "target", "async-fixture", "release", binary);
const gate = process.env.BFFI_E2E === "1";

test.skipIf(!gate)(
  "async: GC, one-shot delivery, NUL rejection and disposal",
  async () => {
    const native = dlopen(path, {
      fixture_spawn: { args: ["u32"], returns: "u64" },
      fixture_pump: { args: [], returns: "u64" },
      bffi_async_attach: { args: ["u64", "u64", "u64", "pointer"], returns: "u32" },
      bffi_async_cancel: { args: ["u64"], returns: "u32" },
      bffi_callback_set_thread: { args: [], returns: "u32" },
      bffi_buffer: { args: ["u64"], returns: "ptr" },
      bffi_buffer_length: { args: ["u64"], returns: "u64" },
      bffi_types_free: { args: ["u64"], returns: "u32" },
      bffi_error_take_last: { args: [], returns: "u64" },
      bffi_error_name: { args: ["u64"], returns: "u32" },
      bffi_error_message_ptr: { args: ["u64"], returns: "ptr" },
      bffi_error_message_len: { args: ["u64"], returns: "u64" },
      bffi_error_cause_ptr: { args: ["u64"], returns: "ptr" },
      bffi_error_cause_len: { args: ["u64"], returns: "u64" },
      bffi_error_free: { args: ["u64"], returns: "u32" },
    });
    const lib = native.symbols as unknown as FfiLib;
    expect(sym(lib, "bffi_callback_set_thread")()).toBe(0);
    const spawn = (kind: number): bigint => native.symbols.fixture_spawn(kind);
    const pump = (): unknown => native.symbols.fixture_pump();
    const close = spyOn(JSCallback.prototype, "close");
    try {
      const handles = Array.from({ length: 64 }, () => spawn(0));
      const promises = handles.map((handle) => wrapTask(lib, handle));
      Bun.gc(true);
      expect(await pumpUntil(Promise.all(promises), pump)).toEqual(Array(64).fill(42));
      for (const handle of handles) {
        expect(native.symbols.bffi_async_cancel(handle)).toBe(4);
      }
      await expect(pumpUntil(wrapTask(lib, spawn(1)), pump)).rejects.toThrow("before\\0after");
      await expect(pumpUntil(wrapTask(lib, spawn(1)), pump)).rejects.toMatchObject({ stage: "async.reject" });
      const pending = wrapTask(lib, spawn(2));
      disposeLib(lib);
      Bun.gc(true);
      await expect(pumpUntil(pending, pump)).rejects.toThrow("task cancelled");
      // Duplicate / stale handles reject without dangling callbacks.
      await expect(wrapTask(lib, handles[0] ?? 0n)).rejects.toMatchObject({
        stage: "async.attach",
        code: 4,
      });
      await Bun.sleep(5);
      expect(close).toHaveBeenCalledTimes(2 * (handles.length + 4));
    } finally {
      close.mockRestore();
    }
  },
  10_000,
);

test.skipIf(!gate)(
  "mixed Rust descriptors drive both real API factories",
  async () => {
    const dir = dirname(path);
    const emit = Bun.spawnSync([
      join(dir, process.platform === "win32" ? "async-fixture.exe" : "async-fixture"),
    ]);
    expect(emit.exitCode).toBe(0);
    const json = JSON.parse(emit.stdout.toString());
    const pump = dlopen(path, { fixture_pump: { args: [], returns: "u64" } }).symbols.fixture_pump;
    expect(() => createApi(json, path, { async: false })).toThrow("disabled ABI group");
    expect(() => createApi(json, path, { stream: false })).toThrow("disabled ABI group");
    for (const stale of [true, false]) {
      const manifest = stale ? { ...json, exportsHash: "0" } : json;
      const output = join(dir, stale ? "stale.gen.ts" : "mixed.gen.ts");
      await Bun.write(output, renderModule(manifest));
      const { createApiFromJson } = await import(pathToFileURL(output).href);
      for (const load of [() => createApiFromJson(path), () => createApi(manifest, path)]) {
        if (stale) {
          expect(load).toThrow("exports hash mismatch");
          continue;
        }
        using api = load();
        try {
          api.lookup(99n);
          throw new Error("lookup must reject");
        } catch (error) {
          expect(error).toMatchObject({ name: "Missing", code: 0x1001, payload: [99n] });
        }
        expect(await pumpUntil(api.answer(), pump)).toBe(42);
        expect(await Array.fromAsync(api.items())).toEqual([1, 2, 3]);
        expect(api.signed(-(1n << 63n))).toBe(-(1n << 63n));
        expect(api.unsigned((1n << 64n) - 1n)).toBe((1n << 64n) - 1n);
        expect(() => api.signed(1n << 63n)).toThrow(RangeError);
        expect(() => api.unsigned(-1n)).toThrow(RangeError);
        expect(api.signed(null)).toBe(7n);
        expect(api.unsigned(null)).toBe(8n);
        expect(api.size(null)).toBe(-1);
        expect(api.size(new Uint8Array())).toBe(0);
        expect(api.size(new Uint8Array([5, 6]))).toBe(2);
        expect(api.maybe_text(true)).toBe("");
        expect(api.maybe_text(false)).toBeNull();
        expect(api.maybe_bytes(true)).toEqual(new Uint8Array());
        expect(api.maybe_bytes(false)).toBeNull();
        using counter = new api.counter(9);
        expect(counter.value).toBe(9);
        expect(counter.doubled()).toBe(18);
        counter.release();
        expect(() => counter.doubled()).toThrow();
        const stream = api.items();
        api[Symbol.dispose]();
        expect(await manageSession(api).close({ pump, timeoutMs: 1000 })).toBe("closed");
        expect((await stream.next()).done).toBeTrue();
      }
    }
  },
  10000,
);

function send(worker: Worker, data: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    worker.addEventListener("message", (event) => resolve(event.data), { once: true });
    worker.addEventListener("error", (event) => reject(event.error ?? new Error(event.message)), {
      once: true,
    });
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker channel
    worker.postMessage(data);
  });
}
const spawn = () => new Worker(join(import.meta.dir, "testdata", "session-worker.ts"));

test.skipIf(!gate)(
  "mixed sessions close independently in two Workers",
  async () => {
    const emit = Bun.spawnSync([
      join(dirname(path), process.platform === "win32" ? "async-fixture.exe" : "async-fixture"),
    ]);
    expect(emit.exitCode).toBe(0);
    const json = JSON.parse(emit.stdout.toString());
    const a = spawn();
    const b = spawn();
    try {
      expect(
        await Promise.all([send(a, { path, json, marker: 1 }), send(b, { path, json, marker: 2 })]),
      ).toEqual(["ready", "ready"]);
      expect(await send(a, "close")).toBe("closed");
      expect(await send(b, "close")).toBe("closed");
    } finally {
      a.terminate();
      b.terminate();
    }
  },
  15000,
);
