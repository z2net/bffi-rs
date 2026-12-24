import { expect, test } from "bun:test";
import { CFunction, ptr } from "bun:ffi";
import { ErrorCode, wrapStream, type FfiLib, type ModuleJson } from "#bffi";
import { disposeLib } from "#bffi/runtime/dispose.ts";

const json: ModuleJson = { bffi: 1, module: "test", functions: [], classes: [] };

test("older native binaries never receive a legacy wake pointer", async () => {
  let pulls = 0;
  let drops = 0;
  let legacyRegistrations = 0;
  const lib: FfiLib = {
    bffi_stream_set_wake: () => {
      legacyRegistrations++;
      return 0;
    },
    bffi_stream_next: () => (++pulls === 1 ? ErrorCode.Pending : ErrorCode.Ok),
    bffi_stream_drop: () => {
      drops++;
      return ErrorCode.Ok;
    },
  };
  const stream = wrapStream(lib, 1n, "number", json);
  expect((await stream.next()).done).toBe(true);
  expect((await stream.next()).done).toBe(true);
  expect((await stream.return?.())?.done).toBe(true);
  expect(legacyRegistrations).toBe(0);
  expect(pulls).toBe(2);
  expect(drops).toBe(1);
});

test("v2 trampoline wakes a pending pull and is retired after native drop", async () => {
  let raw = 0n;
  let ready = false;
  let drops = 0;
  const lib: FfiLib = {
    bffi_stream_set_wake_v2: (_handle, address) => {
      raw = BigInt(address as bigint);
      return ErrorCode.Ok;
    },
    bffi_stream_next: () => (ready ? ErrorCode.Ok : ErrorCode.Pending),
    bffi_stream_drop: () => {
      drops++;
      raw = 0n;
      return ErrorCode.InvalidHandle;
    },
  };
  const stream = wrapStream(lib, 1n, "number", json);
  expect(raw).not.toBe(0n);
  const next = stream.next();
  // Only call the live trampoline. The native regression test verifies
  // stale queued jobs are suppressed after invalidation.
  const wake = CFunction({ ptr: raw, args: ["u64"], returns: "void" });
  ready = true;
  wake(0n);
  wake.close();
  expect((await next).done).toBe(true);
  expect((await stream.next()).done).toBe(true);
  expect(drops).toBe(1);
  expect(raw).toBe(0n);
});

test("native terminal failures release the iterator once", async () => {
  let drops = 0;
  const lib: FfiLib = {
    bffi_stream_next: () => ErrorCode.Error,
    bffi_stream_drop: () => {
      drops++;
      return ErrorCode.InvalidHandle;
    },
  };
  const stream = wrapStream(lib, 1n, "number", json);
  await expect(stream.next()).rejects.toThrow("bffi_stream_next failed");
  expect((await stream.next()).done).toBe(true);
  expect(drops).toBe(1);
});

test("return rejects a failed drop and can be retried", async () => {
  let drops = 0;
  const lib: FfiLib = {
    bffi_stream_next: () => ErrorCode.Pending,
    bffi_stream_drop: () => (++drops === 1 ? ErrorCode.Error : ErrorCode.Ok),
  };
  const stream = wrapStream<number>(lib, 1n, "number", json);
  await expect(stream.return?.()).rejects.toThrow("bffi_stream_drop failed");
  expect(drops).toBe(1);
  expect(await stream.return?.(7)).toEqual({ value: 7, done: true });
  expect(await stream.return?.()).toEqual({ value: undefined, done: true });
  expect((await stream.next()).done).toBe(true);
  stream[Symbol.dispose]();
  disposeLib(lib);
  expect(drops).toBe(2);
});

test("API dispose releases pending readers and clears ownership", async () => {
  let drops = 0;
  const lib: FfiLib = {
    bffi_stream_next: () => ErrorCode.Pending,
    bffi_stream_drop: () => {
      drops++;
      return ErrorCode.Ok;
    },
  };
  const stream = wrapStream(lib, 1n, "number", json);
  const pending = stream.next();
  disposeLib(lib);
  expect((await pending).done).toBe(true);
  expect((await stream.next()).done).toBe(true);
  expect(drops).toBe(1);
});

test("generated stream loader requests required stream ABI and probes v2", async () => {
  const { renderModule } = await import("#bffi/codegen/generate.ts");
  const source = renderModule({
    ...json,
    functions: [
      {
        name: "items",
        export: "bffi_items",
        docs: [],
        params: [],
        ret: { ts: "AsyncIterableIterator<number>", abi: "stream" },
        out: "handle",
      },
    ],
  });
  expect(source).toContain("initializeLib(moduleJson, libraryPath)");
  expect(source).not.toContain("import { dlopen }");
});

test("terminal stream errors drain the native message before release", async () => {
  const bytes = new TextEncoder().encode("producer stopped");
  const calls: string[] = [];
  const stream = wrapStream(
    {
      bffi_stream_next: () => ErrorCode.Error,
      bffi_stream_drop: () => {
        calls.push("drop");
        return ErrorCode.InvalidHandle;
      },
      bffi_error_take_last: () => 1n,
      bffi_error_name: () => 1,
      bffi_error_message_ptr: () => ptr(bytes),
      bffi_error_message_len: () => bytes.length,
      bffi_error_cause_ptr: () => null,
      bffi_error_cause_len: () => 0,
      bffi_error_free: () => {
        calls.push("free");
        return 0;
      },
    },
    1n,
    "number",
    json,
  );
  await expect(stream.next()).rejects.toMatchObject({
    message: "producer stopped",
    stage: "stream.next",
    code: ErrorCode.Error,
  });
  expect(calls).toEqual(["free", "drop"]);
});
