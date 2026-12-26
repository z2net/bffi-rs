import { requirePresent } from "./require-present.ts";
import { expect, test } from "bun:test";
import { parseFullContract, sealFullContract, type FullBody } from "../src/codegen/full.ts";
import { manageSession } from "../src/runtime/dispose.ts";
import { openFullSession, type FullDeliveryTransport, type Task } from "../src/runtime/full-delivery.ts";
import { fullValueCodec } from "../src/runtime/full-value.ts";
import source from "./testdata/full-1/mixed.json" with { type: "json" };

const fixture = structuredClone(source.body) as FullBody;
const pushRow = requirePresent(
  fixture.functions.find((fn) => fn.id === "push"),
  "push function",
);
pushRow.itemFailure = { kind: "family", id: "Failure" };
const { contract, rows } = parseFullContract(sealFullContract(fixture).source);
const codec = fullValueCodec(contract);
const row = (id: string) =>
  requirePresent(
    rows.find((entry) => entry.row.id === id),
    id,
  );
const i32 = { kind: "scalar", repr: "i32" } as const;

function join(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

function chunk(kind: number, item: Uint8Array) {
  const header = Uint8Array.of(8, 1, 0, 0, 0, kind, 0, 0, 0, 0);
  new DataView(header.buffer).setUint32(6, item.length, true);
  return join(header, item);
}

function e2(code: number, stage: string, typed = false) {
  const u64 = codec.encode({ kind: "scalar", repr: "u64" }, BigInt(code));
  const text = (value: string) => codec.encode({ kind: "utf8" }, value);
  const unit = Uint8Array.of(0);
  const header = Uint8Array.of(66, 70, 69, 82, 2, 0, 0, 0, 0, 0, 0, 0);
  const body = join(
    Uint8Array.of(7, 10, 0, 0, 0),
    u64,
    text(typed ? "typed" : "framework"),
    typed ? text("Failure") : unit,
    text("Vacant"),
    text("fixture"),
    typed ? Uint8Array.of(7, 0, 0, 0, 0) : unit,
    unit,
    text(stage),
    unit,
    unit,
  );
  new DataView(header.buffer).setUint32(8, body.length, true);
  return join(header, body);
}

function mock() {
  let pointer = 40n;
  let ticket = 100n;
  const memory = new Map<bigint, Uint8Array>();
  const buffers = new Map<bigint, Uint8Array>();
  const jobs: (() => void)[] = [];
  const taskCallbacks = new Map<
    bigint,
    Parameters<NonNullable<FullDeliveryTransport["taskTrampoline"]>>[0]
  >();
  const streamCallbacks = new Map<
    bigint,
    Parameters<NonNullable<FullDeliveryTransport["streamTrampoline"]>>[0]
  >();
  const tasks = new Map<bigint, bigint>();
  const streams = new Map<bigint, bigint>();
  const steps: (Uint8Array | "terminal" | "eof")[] = [];
  const calls = { next: 0, wake: 0, drop: 0, cancel: 0, retired: 0, closedTrampolines: 0 };
  let armed = Promise.withResolvers<void>();
  let lost = 0n;
  let busy = false;
  let failDrop = false;
  function store(bytes: Uint8Array) {
    buffers.set(++ticket, bytes);
    return ticket;
  }
  const ffi = {
    pointer(bytes) {
      memory.set(++pointer, bytes);
      return pointer;
    },
    call(_owner, index, _self, _ptr, _size, out) {
      const current = ++ticket;
      out[0] = current;
      if (rows[index]?.row.mode === "task") tasks.set(current, 0n);
      else streams.set(current, 0n);
      return 0;
    },
    direct: () => undefined,
    bufferLength(_owner, raw, length) {
      const bytes = buffers.get(raw);
      if (!bytes) return 4;
      length[0] = BigInt(bytes.length);
      return 0;
    },
    bufferCopyRelease(_owner, raw, destination) {
      const bytes = buffers.get(raw);
      if (!bytes) return 4;
      const address = BigInt(requirePresent(destination, "copy destination"));
      requirePresent(memory.get(address), "destination buffer").set(bytes);
      memory.delete(address);
      buffers.delete(raw);
      return 0;
    },
    bufferFree(_owner, raw) {
      return buffers.delete(raw) ? 0 : 4;
    },
    uncertainOutcome() {},
    open(_limit, out) {
      out[0] = 1n;
      return 0;
    },
    close(_owner, out) {
      streams.clear();
      if (busy || tasks.size) return 0;
      out[0] = 1n;
      calls.retired++;
      return 0;
    },
    lost(_owner, out) {
      out[0] = lost;
      lost = 0n;
      return 0;
    },
    pump(_owner, out) {
      out[0] = BigInt(jobs.length);
      for (const job of jobs.splice(0)) job();
      return 0;
    },
    snapshot() {
      return 0;
    },
    taskTrampoline(callback) {
      const key = ++pointer;
      taskCallbacks.set(key, callback);
      return {
        pointer: key,
        close() {
          taskCallbacks.delete(key);
          calls.closedTrampolines++;
        },
      };
    },
    taskAttach(_owner, raw, target) {
      tasks.set(raw, target);
      return 0;
    },
    taskCancel(_owner, raw, out) {
      calls.cancel++;
      const target = requirePresent(tasks.get(raw), "task target");
      const callback = requirePresent(taskCallbacks.get(target), "task callback");
      out[0] = 1n;
      jobs.push(() => {
        tasks.delete(raw);
        callback(raw, 17, 0n, store(e2(17, "async.reject")));
      });
      return 0;
    },
    taskDiscard(_owner, raw) {
      tasks.delete(raw);
      return 0;
    },
    streamTrampoline(callback) {
      const key = ++pointer;
      streamCallbacks.set(key, callback);
      return {
        pointer: key,
        close() {
          streamCallbacks.delete(key);
          calls.closedTrampolines++;
        },
      };
    },
    streamNext(_owner, raw, _max, out, error) {
      calls.next++;
      const next = steps.shift();
      if (next === "terminal") {
        streams.delete(raw);
        error[0] = store(e2(2, "stream.next"));
        return 2;
      }
      if (next === "eof") {
        streams.delete(raw);
        return 0;
      }
      if (!next) return 14;
      out[0] = store(next);
      return 0;
    },
    streamWake(_owner, raw, notify) {
      calls.wake++;
      streams.set(raw, notify);
      armed.resolve();
      return 0;
    },
    streamDrop(_owner, raw) {
      calls.drop++;
      if (failDrop) {
        failDrop = false;
        return 16;
      }
      return streams.delete(raw) ? 0 : 4;
    },
  } satisfies FullDeliveryTransport;

  return {
    ffi,
    calls,
    steps,
    buffers,
    setBusy(value: boolean) {
      busy = value;
    },
    denyDrop() {
      failDrop = true;
    },
    armed() {
      return armed.promise;
    },
    push(bytes: Uint8Array) {
      steps.push(bytes);
      for (const [raw, notify] of streams) {
        if (notify) jobs.push(() => streamCallbacks.get(notify)?.(raw));
      }
      armed = Promise.withResolvers();
    },
    loseTask() {
      for (const raw of tasks.keys()) {
        lost = raw;
        tasks.delete(raw);
        return;
      }
    },
  };
}

test("iter steps synchronously and never arms a wake", () => {
  const native = mock();
  native.steps.push(chunk(0, codec.encode(i32, 7)), "eof");
  const session = openFullSession(contract, native.ffi);
  const iter = session.bind(row("iter"))() as IterableIterator<number>;
  expect(iter[Symbol.iterator]()).toBe(iter);
  expect(iter.next()).toEqual({ done: false, value: 7 });
  expect(iter.next()).toEqual({ done: true, value: undefined });
  expect(iter.next().done).toBe(true);
  expect(native.calls.next).toBe(2);
  expect(native.calls.wake).toBe(0);
});

test("push distinguishes Pending, item error and terminal; return retries confirmed refusal", async () => {
  const native = mock();
  const session = openFullSession(contract, native.ffi, 1);
  const stream = session.bind(row("push"))() as AsyncIterableIterator<Error>;
  const pending = stream.next();
  await expect(stream.next()).rejects.toMatchObject({ code: 5 });
  await native.armed();
  native.push(chunk(1, e2(4096, "stream.item", true)));
  session.pump();
  expect((await pending).value).toMatchObject({ code: 4096, stage: "stream.item" });
  native.steps.push("terminal");
  await expect(stream.next()).rejects.toMatchObject({ code: 2, stage: "stream.next" });
  expect((await stream.next()).done).toBe(true);
  expect(native.buffers.size).toBe(0);

  const early = session.bind(row("push"))() as AsyncIterableIterator<number>;
  const wait = early.next();
  await native.armed();
  native.denyDrop();
  if (!early.return) throw new Error("Missing stream return method");
  await expect(early.return()).rejects.toMatchObject({ code: 16 });
  expect((await early.return()).done).toBe(true);
  expect((await wait).done).toBe(true);
  expect((await early.return()).done).toBe(true);
  expect(native.calls.drop).toBe(3);
});

test("task cancellation and lost delivery settle once; close times out and retries", async () => {
  const native = mock();
  const session = openFullSession(contract, native.ffi);
  const managed = manageSession(session);
  const task = managed.run((api) => api.bind(row("task"))() as Task<unknown>);
  const rejection = expect(task).rejects.toMatchObject({ code: 17 });
  expect(task.cancel()).toBe(true);
  expect(task.cancel()).toBe(false);
  expect(native.calls.closedTrampolines).toBe(0);
  session.pump();
  expect(native.calls.closedTrampolines).toBe(0);
  await rejection;
  expect(native.calls.closedTrampolines).toBe(1);
  expect(native.calls.cancel).toBe(1);

  const lost = session.bind(row("task"))() as Task<unknown>;
  const lostRejection = expect(lost).rejects.toMatchObject({ code: 19 });
  native.loseTask();
  session.pump();
  await lostRejection;
  expect(native.calls.closedTrampolines).toBe(2);

  native.setBusy(true);
  expect(await managed.close({ timeoutMs: 0, pump: session.pump })).toBe("timeout");
  expect(managed.state).toBe("closing");
  native.setBusy(false);
  expect(await managed.close({ timeoutMs: 50, pump: session.pump })).toBe("closed");
  expect(await managed.close({ timeoutMs: 0 })).toBe("closed");
  expect(native.calls.retired).toBe(1);
});
