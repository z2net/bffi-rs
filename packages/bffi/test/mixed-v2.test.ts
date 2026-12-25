import { unavailable } from "#bffi/runtime/error-v2.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadRuntimeV2,
  runtimeContract,
  renderRuntimeV2,
  inspectRuntimeV2,
  manageSession,
  pumpUntil,
  NativeErrorV2,
  CompatibilityError,
} from "#bffi";

test.skipIf(process.env.BFFI_MIXED_E2E !== "1")(
  "typed family and channel survive direct and managed delivery",
  async () => {
    const dir = join(import.meta.dir, "../../../target/mixed/release");
    const win = process.platform === "win32";
    const lib = join(
      dir,
      win ? "runtime_v2.dll" : process.platform === "darwin" ? "libruntime_v2.dylib" : "libruntime_v2.so",
    );
    const emitted = Bun.spawnSync([join(dir, win ? "runtime-v2.exe" : "runtime-v2")]);
    expect(emitted.exitCode).toBe(0);
    const source = emitted.stdout.toString();
    expect(unavailable(runtimeContract(source), 4097, "async.reject")).toMatchObject({
      detailUnavailable: true,
      category: "transport",
      secondaryReason: "storage-unavailable",
      errorId: undefined,
      payload: undefined,
    });
    const json = join(dir, "mixed.json"),
      file = join(dir, "mixed.gen.ts");
    await Bun.write(json, source);
    expect((await inspectRuntimeV2(json, { library: lib })).negotiatedCapabilities).toContain("async");
    expect(() => loadRuntimeV2(source, lib)).toThrow("PROFILE_MISMATCH");
    expect(() =>
      renderRuntimeV2(source.replace('"itemFailures":["read.v1"]', '"itemFailures":["unknown"]')),
    ).toThrow(CompatibilityError);
    await Bun.write(file, renderRuntimeV2(source));
    const { load } = await import(pathToFileURL(file).href);
    const owner = { lifecycle: "owner-v1", limit: 8 } as const;
    for (const api of [loadRuntimeV2(source, lib, { typed: true }), load(lib, owner)]) {
      const session = api.ownerStats() ? manageSession(api) : undefined;
      const f = api.functions;
      try {
        if (session) {
          const occupied = Array.from({ length: owner.limit }, () => f.rows(1n));
          expect(() => f.fetch(0n, "")).toThrow(expect.objectContaining({ code: 5, stage: "async.attach" }));
          for (const s of occupied) await s.return();
        }
        const key = (1n << 64n) - 1n;
        const common = {
          errorId: "read.v1",
          code: 4097,
          name: "Missing",
          message: "read\0failed",
          payload: [
            key,
            -8,
            "é\0",
            new Uint8Array([0, 255]),
            true,
            { absent: null, present: new Uint8Array() },
          ],
          detailUnavailable: false,
          cause: expect.objectContaining({ name: "Store", message: "cause\0é" }),
        };
        expect(f.add(20, 22)).toBe(42);
        expect(f.read(0n)).toBe("ok");
        await expect(Promise.resolve().then(() => f.read(key))).rejects.toMatchObject({
          ...common,
          stage: "sync.call",
        });
        expect(await pumpUntil(f.fetch(0n, "é"), api.pump)).toBe("oké");
        await expect(pumpUntil(f.fetch(key, ""), api.pump)).rejects.toMatchObject({
          ...common,
          stage: "async.reject",
        });
        await expect(pumpUntil(f.fetch(1n, ""), api.pump)).rejects.toMatchObject({
          name: "Empty",
          code: 4098,
          payload: undefined,
        });
        await expect(pumpUntil(f.fetch(2n, ""), api.pump)).rejects.toMatchObject({
          code: 18,
          detailUnavailable: true,
          stage: "async.reject",
          diagnostic: expect.objectContaining({ reason: "error-bytes" }),
        });
        expect(await pumpUntil(f.echo_bytes(false, new Uint8Array()), api.pump)).toBeNull();
        expect(await pumpUntil(f.echo_bytes(true, new Uint8Array()), api.pump)).toEqual(new Uint8Array());
        const input = new Uint8Array([1, 2]);
        const copied = f.echo_bytes(true, input);
        input.fill(0);
        expect(await pumpUntil(copied, api.pump)).toEqual(new Uint8Array([1, 2]));
        const excessive = f.rows(2n);
        await expect(excessive.next()).rejects.toMatchObject({
          code: 18,
          stage: "stream.next",
          detailUnavailable: true,
        });
        expect((await excessive.next()).done).toBe(true);
        const rows = f.rows(key);
        const item = (await rows.next()).value;
        expect(item).toBeInstanceOf(NativeErrorV2);
        expect(item).toMatchObject({ ...common, stage: "stream.item" });
        expect((await rows.next()).value).toBe("ok");
        await expect(rows.next()).rejects.toMatchObject({
          errorId: "source.v1",
          code: 4097,
          name: "Missing",
          message: "Missing",
          payload: [-(1n << 63n)],
          stage: "stream.producer",
        });
        expect((await rows.next()).done).toBe(true);
        const pending = f.fetch(3n, "");
        expect(pending.cancel()).toBe(true);
        await expect(pumpUntil(pending, api.pump)).rejects.toMatchObject({ code: 17, category: "cancelled" });
        if (session) {
          const live = f.rows(1n);
          const outcome = f.fetch(3n, "").catch((e: NativeErrorV2) => e.code);
          expect(await session.close({ pump: api.pump, timeoutMs: 2000 })).toBe("closed");
          expect(await outcome).toBe(17);
          expect((await live.next()).done).toBe(true);
          expect(api.ownerStats()).toMatchObject({ outstanding: 0n, pending: 0, retiring: 0 });
        }
      } finally {
        api.dispose();
      }
    }
  },
);
