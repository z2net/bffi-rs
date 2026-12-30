import { builtinDeclarations } from "#bffi/loader/loader.ts";
import { dlopen } from "bun:ffi";
import {
  loadRuntimeV2,
  manageSession,
  pumpUntil,
  runtimeSnapshot,
  renderRuntimeV2,
  inspectRuntimeV2,
  bindJsCallback,
  invokeCallback,
  revokeCallback,
  setJsThread,
  unsetJsThread,
} from "#bffi";
import type { FfiLib } from "#bffi/runtime/error.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test.skipIf(process.env.BFFI_CLASSES_E2E !== "1")(
  "owner-local Counter through generic and generated classes, method E1 and release after close",
  async () => {
    const dir = join(import.meta.dir, "../../../target/classes/release");
    const win = process.platform === "win32";
    const lib = join(
      dir,
      win ? "runtime_v2.dll" : process.platform === "darwin" ? "libruntime_v2.dylib" : "libruntime_v2.so",
    );
    const emitted = Bun.spawnSync([join(dir, win ? "runtime-v2.exe" : "runtime-v2")]);
    expect(emitted.exitCode).toBe(0);
    const source = emitted.stdout.toString();
    const json = join(dir, "classes.json"),
      file = join(dir, "classes.gen.ts");
    await Bun.write(json, source);
    expect((await inspectRuntimeV2(json, { library: lib })).negotiatedCapabilities).toContain("classes");
    expect(() => loadRuntimeV2(source, lib, { typed: true })).toThrow("PROFILE_MISMATCH");
    expect(() => renderRuntimeV2(source.replace("class-release", "types-free"))).toThrow(
      "UNSUPPORTED_DESCRIPTOR",
    );
    expect(() =>
      renderRuntimeV2(source.replace("bffi_owner1_get_counter_value", "bffi_get_counter_value")),
    ).toThrow("UNSUPPORTED_DESCRIPTOR");
    await Bun.write(file, renderRuntimeV2(source));
    // Dynamic import alone would skip the consumer's excess-property checks.
    if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
      await Bun.write(
        join(dir, "load-options.ts"),
        `
        import { load } from "./classes.gen.ts";
        declare const path: string;
        const options = { lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" } as const;
        load(path, options);
        load(path, { lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" });
        // @ts-expect-error unknown diagnostics protocol
        load(path, { lifecycle: "owner-v1", limit: 8, diagnostics: "unknown" });
        // @ts-expect-error classes require an owner
        load(path);
        // @ts-expect-error explicit undefined cannot bypass the owner requirement
        load(path, undefined);
      `,
      );
      const config = join(dir, "load-options.json");
      await Bun.write(
        config,
        JSON.stringify({ extends: "../../../tsconfig.json", files: ["load-options.ts"] }),
      );
      const result = Bun.spawnSync([process.execPath, "check", "--no-script", "-p", config]);
      if (result.exitCode !== 0) throw new Error(result.stdout.toString() + result.stderr.toString());
    }
    const { load } = await import(pathToFileURL(file).href);
    const owner = { lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" } as const;
    const a = loadRuntimeV2(source, lib, { ...owner, typed: true }),
      b = load(lib, owner);
    try {
      for (const api of [a, b]) {
        const snapshot = runtimeSnapshot({ api, memory: false });
        expect(snapshot.capabilities).toEqual(api.capabilities);
        expect(snapshot.capabilities).toContain("classes");
      }
      const Counter = a.classes.counter;
      if (!Counter) throw new Error("missing Counter");
      const x = new Counter(5) as { doubled(): number; release(): void; [Symbol.dispose](): void };
      const y = new b.classes.counter(7);
      expect(runtimeSnapshot({ api: b, registries: true }).registries).toMatchObject({
        status: "available",
        classInstances: "1",
      });
      expect(() => y.doubled.call(x)).toThrow("foreign");
      for (const z of [x, y]) {
        expect(z.doubled()).toBe(z.value * 2);
        expect(z.checked(1n)).toBe(BigInt(z.value + 1));
        try {
          z.checked(-7n);
          throw new Error("expected error");
        } catch (e) {
          expect(e).toMatchObject({ stage: "sync.call", code: 4097, errorId: "source.v1", payload: [-7n] });
        }
      }
      a.dispose();
      expect(() => x.doubled()).toThrow("closed");
      x.release();
      x.release();
      expect(y.value).toBe(7);
      y.release();
      y[Symbol.dispose]();
      expect(() => y.value).toThrow("released");
      expect(() => y.doubled()).toThrow("released");
    } finally {
      a.dispose();
      b.dispose();
    }
    const native = dlopen(lib, {
      ...builtinDeclarations({ callbacks: true }),
      fixture_wire_callback: { args: [], returns: "u64" },
      fixture_marker: { args: ["u64"], returns: "i32" },
    }).symbols;
    const ffi = native as unknown as FfiLib;
    setJsThread(ffi);
    try {
      const h = native.fixture_wire_callback();
      expect(h).not.toBe(0n);
      const value = { fields: [["hi", true], new Uint8Array([5, 6]), 1n << 63n] };
      try {
        expect(invokeCallback(ffi, h, value)).toEqual(value);
      } finally {
        revokeCallback(ffi, h);
      }
      const bound = bindJsCallback(ffi, { params: ["i32"], ret: "i32" }, () => {
        bound.revoke();
        return 9;
      });
      try {
        expect(native.fixture_marker(bound.handle)).toBe(9);
        expect(native.fixture_marker(bound.handle)).toBe(-1);
      } finally {
        bound[Symbol.dispose]();
      }
      await Bun.sleep(1);
    } finally {
      unsetJsThread(ffi);
    }
  },
);

test.skipIf(process.env.BFFI_EXTENDED_E2E !== "1")(
  "owner task borrows only during lookup and native callbacks revoke on close",
  async () => {
    const dir = join(import.meta.dir, "../../../target/extended/release");
    const win = process.platform === "win32";
    const lib = join(
      dir,
      win ? "runtime_v2.dll" : process.platform === "darwin" ? "libruntime_v2.dylib" : "libruntime_v2.so",
    );
    const emitted = Bun.spawnSync([join(dir, win ? "runtime-v2.exe" : "runtime-v2")]);
    expect(emitted.exitCode).toBe(0);
    const source = emitted.stdout.toString();
    const file = join(dir, "extended.gen.ts"),
      json = join(dir, "extended.json");
    await Bun.write(json, source);
    const inspected = await inspectRuntimeV2(json, { library: lib });
    expect(inspected.negotiatedCapabilities).toContain("async");
    expect(inspected.metadataEvidence.classes.find((c) => c.id === "reader")?.methods).toMatchObject([
      { id: "fetch", mode: "task", resource: { kind: "task", release: "attach-or-discard" } },
    ]);
    expect(inspected.metadataEvidence.classes.find((c) => c.id === "filter")).toMatchObject({
      callback: "registered-native",
    });
    expect(() =>
      renderRuntimeV2(source.replace("bffi_owner1_task_reader_fetch", "bffi_owner1_method_reader_fetch")),
    ).toThrow();
    expect(() => loadRuntimeV2(source, lib, { typed: true })).toThrow("PROFILE_MISMATCH");
    await Bun.write(file, renderRuntimeV2(source));
    const { load } = await import(pathToFileURL(file).href);
    const options = { lifecycle: "owner-v1", limit: 8, diagnostics: "activity-v1" } as const;
    const direct = loadRuntimeV2(source, lib, { ...options, typed: true }),
      generated = load(lib, options);
    const peer = new generated.classes.filter(3);
    const activity = (api: typeof direct) => runtimeSnapshot({ api, activity: true, memory: false }).activity;
    expect(activity(direct)).toMatchObject({ registeredHandlers: "0" });
    expect(activity(generated)).toMatchObject({ registeredHandlers: "1" });
    for (const api of [direct, generated]) {
      const session = manageSession(api);
      try {
        const reader = new api.classes.reader(42);
        expect(reader.base).toBe(42);
        expect(() => reader.fetch(-1n)).toThrow("$.params.key");
        const ok = reader.fetch(0n);
        reader.release();
        reader.release();
        expect(() => reader.fetch(0n)).toThrow("released");
        expect(await pumpUntil(ok, api.pump)).toBe(42);
        const filter = new api.classes.filter(2);
        expect(activity(api)).toMatchObject({ registeredHandlers: api === direct ? "1" : "2" });
        const fn = filter.invoke;
        expect([1, 2, 3].filter((v) => fn(0n, v))).toEqual([2, 3]);
        expect(() => fn(0n, 2 ** 32)).toThrow("$.params.value");
        const key = (1n << 64n) - 1n;
        const common = {
          errorId: "read.v1",
          code: 4097,
          name: "Missing",
          message: "read\0failed",
          nativeStack: undefined,
          cause: expect.objectContaining({ name: "Store", message: "cause\0é" }),
          payload: [
            key,
            -8,
            "é\0",
            new Uint8Array([0, 255]),
            true,
            { absent: null, present: new Uint8Array() },
          ],
        };
        await expect(Promise.resolve().then(() => fn(key, 0))).rejects.toMatchObject({
          ...common,
          stage: "sync.call",
        });
        filter.revoke();
        filter.revoke();
        expect(() => fn(0n, 2)).toThrow("revoked");
        expect(activity(api)).toMatchObject({ registeredHandlers: api === direct ? "0" : "1" });
        const second = new api.classes.reader(9);
        await expect(pumpUntil(second.fetch(key), api.pump)).rejects.toMatchObject({
          ...common,
          stage: "async.reject",
        });
        await expect(pumpUntil(second.fetch(2n), api.pump)).rejects.toMatchObject({
          code: 18,
          detailUnavailable: true,
          diagnostic: expect.objectContaining({ reason: "error-bytes" }),
        });
        const cancelled = second.fetch(3n);
        expect(cancelled.cancel()).toBe(true);
        await expect(pumpUntil(cancelled, api.pump)).rejects.toMatchObject({ code: 17 });
        const pending = second.fetch(3n);
        // Older Bun matchers wait immediately. Let close initiate cancellation first.
        const rejected = pending.then(
          () => undefined,
          (e: unknown) => e,
        );
        second.release();
        const live = new api.classes.filter(1);
        expect(await session.close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
        expect(await rejected).toMatchObject({ code: 17 });
        expect(activity(api)).toMatchObject({
          registeredHandlers: "0",
          taskErrors: "2",
          pollingStatus: "retired",
        });
        expect(() => live.invoke(0n, 1)).toThrow("revoked");
        live.release();
        if (api === direct) expect(peer.invoke(0n, 3)).toBe(true);
      } finally {
        api.dispose();
      }
    }
    expect(() => peer.invoke(0n, 3)).toThrow("revoked");
  },
);
