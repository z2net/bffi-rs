import { expect, test } from "bun:test";
import { suffix } from "bun:ffi";
import { join } from "node:path";
import { loadRuntimeV2, manageSession, type TaskV2 } from "#bffi";
import { runtimeSnapshot } from "#bffi/diagnostics.ts";

test("absent and failed reads are distinct and private details are omitted", () => {
  const snap = runtimeSnapshot({
    session: { state: "private" },
    error: { stage: "private", category: "typed", payload: [123n], cause: new Error("private") },
    memory: false,
  });
  expect(snap).toEqual({
    version: 1,
    session: "unknown",
    capabilities: null,
    owner: { status: "unavailable" },
    memory: { status: "disabled" },
    error: { stage: "unknown", category: "typed" },
  });
  const failed = runtimeSnapshot({
    api: {
      capabilities: [],
      ownerStats() {
        throw Error("private");
      },
    },
    error: {
      get stage() {
        throw Error("private");
      },
    },
  });
  expect(failed.owner.status).toBe("error");
  expect(JSON.stringify(failed)).not.toContain("private");
});

test.skipIf(process.env.BFFI_V2_E2E !== "1")(
  "real owner snapshots follow cancellation through acknowledged close",
  async () => {
    const dir = join(import.meta.dir, "../../../target/runtime-v2/release");
    const library = join(dir, suffix === "dll" ? "runtime_v2.dll" : "libruntime_v2." + suffix);
    const emit = Bun.spawnSync([join(dir, suffix === "dll" ? "runtime-v2.exe" : "runtime-v2")]);
    expect(emit.exitCode).toBe(0);
    const source = emit.stdout.toString();
    const plain = loadRuntimeV2(source, library);
    expect(runtimeSnapshot({ api: plain }).owner.status).toBe("unavailable");
    plain.dispose();
    const api = loadRuntimeV2(source, library, { lifecycle: "owner-v1", limit: 8 });
    const session = manageSession(api);
    function check() {
      const snap = runtimeSnapshot({ api, session });
      expect(snap.capabilities).toEqual(api.capabilities);
      expect(snap.session).toBe(session.state);
      const row = api.ownerStats();
      if (!row || snap.owner.status !== "available") throw Error("missing counters");
      const { state, pending, retiring, jsRefused, generation, ...native } = row;
      expect(generation).toBeGreaterThan(0n);
      expect(state).toBe(snap.owner.state);
      expect(snap.owner.js).toEqual({ pending, retiring, jsRefused });
      expect<Record<string, string>>(snap.owner.native).toEqual(
        Object.fromEntries(Object.entries(native).map(([k, v]) => [k, String(v)])),
      );
      expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
      return snap;
    }
    expect(check()).toMatchObject({
      session: "open",
      memory: { status: "available" },
      owner: { native: { outstanding: "0" } },
    });
    const task = api.functions.later?.(2n) as TaskV2;
    const outcome = task.catch((e: unknown) => runtimeSnapshot({ error: e }).error);
    expect(check().owner).toMatchObject({ js: { pending: 1 }, native: { outstanding: "1" } });
    expect(await session.close({ timeoutMs: 0 })).toBe("pending");
    expect(runtimeSnapshot({ api, session }).session).toBe("closing");
    expect(await session.close({ timeoutMs: 2000, pump: api.pump })).toBe("closed");
    expect(await outcome).toEqual({ stage: "async.reject", category: "cancelled" });
    expect(check()).toMatchObject({
      session: "closed",
      owner: {
        state: "closed",
        native: { outstanding: "0", cancelled: "1" },
        js: { pending: 0, retiring: 0 },
      },
    });
    const final = api.ownerStats();
    if (!final) throw Error("no terminal stats");
    const exact = runtimeSnapshot({
      api: { capabilities: [], ownerStats: () => ({ ...final, waitNs: 2n ** 64n - 1n }) },
    });
    expect(exact.owner).toMatchObject({ native: { waitNs: "18446744073709551615" } });
  },
);
