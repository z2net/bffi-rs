import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRuntimeV2, renderRuntimeV2, inspectRuntimeV2, manageSession, pumpUntil } from "#bffi";

test.skipIf(process.env.BFFI_PUSH_E2E !== "1")(
  "typed batches, independent owner wakes and producer retirement",
  async () => {
    const dir = join(import.meta.dir, "../../../target/push/release");
    const win = process.platform === "win32";
    const lib = join(
      dir,
      win ? "runtime_v2.dll" : process.platform === "darwin" ? "libruntime_v2.dylib" : "libruntime_v2.so",
    );
    const emitted = Bun.spawnSync([join(dir, win ? "runtime-v2.exe" : "runtime-v2")]);
    expect(emitted.exitCode).toBe(0);
    const source = emitted.stdout.toString();
    const json = join(dir, "stream.json"),
      file = join(dir, "stream.gen.ts");
    await Bun.write(json, source);
    expect((await inspectRuntimeV2(json, { library: lib })).negotiatedCapabilities).toContain("wake-revoke");
    expect(() => loadRuntimeV2(source, lib, { typed: true })).toThrow("PROFILE_MISMATCH");
    await Bun.write(file, renderRuntimeV2(source));
    const { load } = await import(pathToFileURL(file).href);
    const owner = { lifecycle: "owner-v1", limit: 8 } as const;
    const a = loadRuntimeV2(source, lib, { ...owner, typed: true }),
      b = load(lib, owner);
    const sa = manageSession(a),
      sb = manageSession(b);
    async function waitCount(n: number) {
      const until = performance.now() + 2000;
      while (b.functions.produced() !== n && performance.now() < until) await Bun.sleep(1);
      expect(b.functions.produced()).toBe(n);
    }
    try {
      for (const api of [a, b]) {
        for (const mode of ["many", "events"]) {
          const it = api.functions[mode](1050);
          const read = async () => {
            const values = [];
            for (let i = 0; i < 1050; i++) values.push((await it.next()).value);
            expect(values).toEqual(Array.from({ length: 1050 }, (_, i) => String(i)));
            expect((await it.next()).value).toMatchObject({
              errorId: "read.v1",
              code: 4097,
              stage: "stream.item",
              cause: expect.objectContaining({ name: "Store" }),
            });
            expect((await it.next()).value).toBe("ok");
            await expect(it.next()).rejects.toMatchObject({
              errorId: "source.v1",
              code: 4097,
              stage: "stream.producer",
              payload: [-(1n << 63n)],
            });
            expect((await it.next()).done).toBe(true);
          };
          await pumpUntil(read(), api.pump);
        }
      }
      const unit = b.functions.events(0);
      expect((await pumpUntil(unit.next() as Promise<IteratorResult<unknown>>, b.pump)).value).toMatchObject({
        code: 4098,
        stage: "stream.item",
        payload: undefined,
      });
      await unit.return();
      const slow = a.functions.slow?.() as AsyncIterableIterator<number>;
      await waitCount(256);
      expect(await pumpUntil(b.functions.fetch(0n, "!"), b.pump)).toBe("ok!");
      expect(b.functions.produced()).toBe(256);
      // A producer may be between taking the 256th value and publishing it.
      // Drain one full window before requiring the other full window.
      const window = await pumpUntil(Promise.all(Array.from({ length: 256 }, () => slow.next())), a.pump);
      expect(window.map((r) => r.value)).toEqual(Array.from({ length: 256 }, (_, i) => i));
      await waitCount(512);
      await slow.return?.();
      expect((await slow.next()).done).toBe(true);
      b.functions.gate(false);
      const it = a.functions.paused?.() as AsyncIterableIterator<number>;
      await waitCount(1);
      let settled = false;
      const first = it.next().then((v) => {
        settled = true;
        return v;
      });
      const second = it.next();
      b.functions.gate(true);
      await waitCount(2);
      b.pump();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(await pumpUntil(first, a.pump)).toEqual({ done: false, value: 42 });
      expect((await pumpUntil(second, a.pump)).done).toBe(true);
      b.functions.gate(false);
      const stopped = b.functions.paused();
      await waitCount(1);
      const outstanding = stopped.next();
      b.functions.gate(true);
      await waitCount(2);
      await stopped.return();
      expect((await outstanding).done).toBe(true);
      b.pump();
      b.functions.gate(false);
      const live = a.functions.paused?.() as AsyncIterableIterator<number>;
      await waitCount(1);
      const batch = Array.from({ length: 256 }, () => live.next());
      await expect(live.next()).rejects.toMatchObject({ code: 5, stage: "stream.next" });
      expect(await sa.close({ timeoutMs: 0 })).toBe("pending");
      expect((await Promise.all(batch)).every((x) => x.done)).toBe(true);
      expect(a.ownerStats()?.outstanding).toBe(1n);
      b.functions.gate(true);
      expect(await sa.close({ pump: a.pump, timeoutMs: 2000 })).toBe("closed");
      expect(a.ownerStats()?.outstanding).toBe(0n);
      expect(await sb.close({ pump: b.pump, timeoutMs: 2000 })).toBe("closed");
      expect(b.ownerStats().outstanding).toBe(0n);
    } finally {
      if (b.ownerStats()?.state === "open") b.functions.gate(true);
      a.dispose();
      b.dispose();
    }
  },
  10000,
);
