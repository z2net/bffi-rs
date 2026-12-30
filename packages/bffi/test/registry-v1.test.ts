import { expect, test } from "bun:test";
import { join } from "node:path";
import { suffix } from "bun:ffi";
import { runtimeSnapshot, loadRuntimeV2, manageSession, type SnapshotOptions, type TaskV2 } from "#bffi";

function fixture(dir: string) {
  const emit = Bun.spawnSync([join(dir, suffix === "dll" ? "runtime-v2.exe" : "runtime-v2")]);
  if (emit.exitCode !== 0) throw Error("fixture unavailable");
  return [
    emit.stdout.toString(),
    join(dir, suffix === "dll" ? "runtime_v2.dll" : "libruntime_v2." + suffix),
  ] as const;
}
const options = { lifecycle: "owner-v1", limit: 8, diagnostics: "registry-v1" } as const;
const target = join(import.meta.dir, "../../../target");
function sample(api: SnapshotOptions["api"]) {
  return runtimeSnapshot({ api, memory: false, registries: true }).registries;
}

test("unowned snapshot", () => {
  expect(sample(undefined)).toEqual({ status: "unavailable", reason: "no-owner" });
});

test.skipIf(!process.env.BFFI_OLD_FIXTURE)("old owner library remains usable", () => {
  const base = loadRuntimeV2(...fixture(process.env.BFFI_OLD_FIXTURE ?? ""), options);
  try {
    expect(sample(base)).toEqual({ status: "unavailable", reason: "missing-companion" });
    expect(base.functions.find?.(0n)).toBe(42);
  } finally {
    base.dispose();
  }
  const api = loadRuntimeV2(...fixture(process.env.BFFI_OLD_FIXTURE ?? ""), {
    ...options,
    diagnostics: "activity-v1",
  });
  try {
    expect(sample(api)).toEqual({ status: "unavailable", reason: "missing-companion" });
    expect(runtimeSnapshot({ api, activity: true }).activity).toMatchObject({
      pollingStatus: "missing-companion",
      pollingFutures: null,
    });
    expect(api.functions.find?.(0n)).toBe(42);
  } finally {
    api.dispose();
  }
});

test.skipIf(process.env.BFFI_V2_E2E !== "1")("owner-local task and pull stream handles", async () => {
  const args = fixture(join(target, "runtime-v2/release"));
  const a = loadRuntimeV2(...args, options),
    b = loadRuntimeV2(...args, options);
  const plain = loadRuntimeV2(...args, { lifecycle: "owner-v1", limit: 8 });
  expect(sample(plain)).toMatchObject({ reason: "not-enabled" });
  plain.dispose();
  const session = manageSession(a);
  try {
    expect(runtimeSnapshot({ api: a }).registries).toBeUndefined();
    const empty = {
      status: "available",
      scope: "owner-v1",
      classInstances: "0",
      taskHandles: "0",
      streamHandles: "0",
      pushWakeSlots: "0",
      callbacks: null,
      callbackReason: "no-owner-registry",
    } as const;
    expect(sample(a)).toEqual(empty);
    expect(sample({ ...a, ownerStats: b.ownerStats })).toMatchObject({ reason: "read-failed" });
    const task = a.functions.later?.(2n) as TaskV2;
    const result = task.catch((e: unknown) => e);
    const rows = a.functions.rows?.(0n) as AsyncIterableIterator<number>;
    expect(sample(a)).toEqual({ ...empty, taskHandles: "1", streamHandles: "1" });
    expect(sample(b)).toEqual(empty);
    await rows.return?.();
    expect(sample(a)).toEqual({ ...empty, taskHandles: "1" });
    expect(await session.close({ timeoutMs: 2000, pump: a.pump })).toBe("closed");
    expect(await result).toMatchObject({ code: 17 });
    expect(sample(a)).toEqual({ status: "unavailable", reason: "retired" });
    expect(sample(b)).toEqual(empty);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test.skipIf(process.env.BFFI_CLASSES_E2E !== "1")("class registrations follow explicit release", () => {
  const args = fixture(join(target, "classes/release"));
  const a = loadRuntimeV2(...args, { ...options, typed: true }),
    b = loadRuntimeV2(...args, { ...options, typed: true });
  try {
    const Counter = a.classes.counter;
    if (!Counter) throw Error("missing Counter");
    const x = new Counter(7) as { release(): void; doubled(): number; [Symbol.dispose](): void };
    expect(x.doubled()).toBe(14);
    expect(sample(a)).toMatchObject({ classInstances: "1" });
    expect(sample(b)).toMatchObject({ classInstances: "0" });
    x.release();
    expect(sample(a)).toMatchObject({ classInstances: "0" });
    const y = new Counter(1) as { release(): void };
    a.dispose();
    expect(sample(a)).toMatchObject({ reason: "retired" });
    y.release();
  } finally {
    a.dispose();
    b.dispose();
  }
});

test.skipIf(process.env.BFFI_PUSH_E2E !== "1")("only installed push wake slots count", async () => {
  const api = loadRuntimeV2(...fixture(join(target, "push/release")), { ...options, typed: true });
  const session = manageSession(api);
  try {
    api.functions.gate?.(false);
    const stream = api.functions.paused?.() as AsyncIterableIterator<number>;
    expect(sample(api)).toMatchObject({ streamHandles: "1", pushWakeSlots: "0" });
    const next = stream.next();
    await Promise.resolve();
    expect(sample(api)).toMatchObject({ streamHandles: "1", pushWakeSlots: "1" });
    api.functions.gate?.(true);
    await stream.return?.();
    expect((await next).done).toBe(true);
    expect(sample(api)).toMatchObject({ streamHandles: "0", pushWakeSlots: "0" });
  } finally {
    api.functions.gate?.(true);
    expect(await session.close({ timeoutMs: 2000, pump: api.pump })).toBe("closed");
  }
});
