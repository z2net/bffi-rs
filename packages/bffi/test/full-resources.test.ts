import { requirePresent } from "./require-present.ts";
import { expect, test } from "bun:test";
import { loadResources, type Handle } from "./full-resources.native.ts";
import type { FullDestination, FullHandoff } from "../src/runtime/full-classes.ts";
import type { Task } from "../src/runtime/full-delivery.ts";

const library = process.env.BFFI_FULL_RESOURCE_LIBRARY ?? "";
const descriptor = process.env.BFFI_FULL_RESOURCE_DESCRIPTOR ?? "";

function connectWorker() {
  const worker = new Worker(new URL("./full-resources.worker.ts", import.meta.url).href);
  return {
    worker,
    exchange: <T>(message: unknown) =>
      new Promise<T>((resolve, reject) => {
        const cleanup = () => {
          worker.removeEventListener("message", receive);
          worker.removeEventListener("error", fail);
          clearTimeout(timeout);
        };
        const receive = (event: MessageEvent) => {
          cleanup();
          resolve(event.data as T);
        };
        const fail = (event: Event) => {
          cleanup();
          reject(event);
        };
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error("Worker response timeout"));
        }, 5000);
        worker.addEventListener("message", receive);
        worker.addEventListener("error", fail);
        // A dedicated Worker has no target origin.
        worker.postMessage(message);
      }),
  };
}

test.skipIf(!library || !descriptor)("full-1 resource controls across Bun and Worker owners", async () => {
  const { session, projection, call, batch, closeImage } = await loadResources(library, descriptor);
  const { worker, exchange } = connectWorker();
  const peer = connectWorker();
  let ownerClosed = false;
  let peerClosed = false;

  try {
    const [{ destination }, { destination: peerDestination }] = await Promise.all([
      exchange<{ destination: FullDestination }>({ library, descriptor }),
      peer.exchange<{ destination: FullDestination }>({ library, descriptor }),
    ]);
    const add = projection.rows.find((row) => row.classIndex === null && row.row.name === "add");
    expect(add?.row.route).toBe("direct");
    expect(call("add", 20, 22)).toBe(42);
    expect(call("add", 0xffffffff, 2)).toBe(1);
    expect(
      batch("add_frame", [
        [20, 22],
        [0xffffffff, 2],
      ]),
    ).toEqual([
      { ok: true, value: 42 },
      { ok: true, value: 1 },
    ]);
    const values = new Map([["payload", [9007199254740993n, { secs: 2n, nanos: 3 }]]]);
    const set = new Set([999, 1]);
    const fixed = new Uint32Array([5, 8]);
    expect(call("echo_values", fixed, values, set)).toEqual([new Uint32Array([5, 8]), values, set]);
    expect(() => call("echo_values", [5, 8], values, set)).toThrow("wrong fixed array type");
    expect(() => call("echo_values", new Int32Array([5, 8]), values, set)).toThrow("wrong fixed array type");
    expect(() => call("echo_values", new Uint32Array([5]), values, set)).toThrow("wrong container length");
    expect(() =>
      call("echo_values", fixed, new Map([["payload", [0n, { secs: 0n, nanos: 1 }]]]), set),
    ).toThrow("expected nonzero integer");
    const draft = requirePresent(session.constructors.Draft, "Draft")(new Uint8Array([1, 2])) as unknown as {
      count: number;
      contents(): Uint8Array;
      reenter(callback: unknown): number;
      append(input: Uint8Array): number;
      finish(reject: boolean): Uint8Array;
    };
    expect(draft.count).toBe(2);
    expect(draft.contents()).toEqual(new Uint8Array([1, 2]));
    const checkLoan = session.callbacks.bind("number", () => {
      expect(() => draft.append(new Uint8Array([3]))).toThrow();
      return 17;
    });
    expect(draft.reenter(checkLoan)).toBe(17);
    checkLoan.revoke();
    expect(() => draft.finish(true)).toThrow();
    expect(() => draft.contents()).toThrow();

    const text = session.callbacks.bind("text", (input, n) => String(input) + ":" + String(n));
    expect(call("invoke_text", text, "héllo", 0xffffffffffffffffn)).toBe("héllo:18446744073709551615");
    const twice = session.callbacks.bind("number", (n) => Number(n) * 2);
    expect(call("invoke_number", twice, 3)).toBe(6);
    expect(call("invoke_number", twice, 7)).toBe(14);
    twice.revoke();
    const once = session.callbacks.bind("once", () => {
      throw new Error("throw after entry");
    });
    expect(() => call("invoke_once", once, 1)).toThrow();
    expect(() => call("invoke_once", once, 1)).toThrow();
    let nested = false;
    const mutable = session.callbacks.bind("mutable", (n) => {
      try {
        call("invoke_mut", mutable, n);
      } catch {
        nested = true;
      }
      mutable.revoke();
      return Number(n);
    });
    expect(call("invoke_mut", mutable, 5)).toBe(5);
    expect(nested).toBe(true);
    expect(() => call("invoke_mut", mutable, 5)).toThrow();

    const wire = session.callbacks.nativeTicket("wire", call("register_wire") as bigint);
    const payload = { fields: [123n, [true, "wire"], new Uint8Array([0, 27])] };
    expect(session.callbacks.invoke(wire, payload)).toEqual(payload);
    wire.revoke();
    const nativeOnce = session.callbacks.nativeTicket("native_once", call("register_once") as bigint);
    expect(() => session.callbacks.invoke(nativeOnce, 3)).toThrow("native once entered");
    expect(() => session.callbacks.invoke(nativeOnce, 3)).toThrow("Native status 4");

    let deliveries = 0;
    const timed = session.callbacks.bind("once", (n) => {
      deliveries++;
      return Number(n);
    });
    call("start_wait", timed, 12, 1n);
    const deadline = performance.now() + 1000;
    while (call("wait_status") === 0xffffffff && performance.now() < deadline) await Bun.sleep(1);
    expect(call("wait_status")).toBe(15);
    session.pump();
    expect(deliveries).toBe(0);
    expect(call("invoke_once", timed, 42)).toBe(42);
    expect(deliveries).toBe(1);

    const revoked = session.callbacks.bind("once", (n) => {
      deliveries++;
      return Number(n);
    });
    const previous = call("wait_pending");
    call("start_wait", revoked, 11, 5000n);
    const queueDeadline = performance.now() + 1000;
    while (call("wait_pending") === previous && performance.now() < queueDeadline) await Bun.sleep(1);
    expect(call("wait_pending")).not.toBe(previous);
    revoked.revoke();
    expect(session.pump()).toBe(1);
    const resultDeadline = performance.now() + 1000;
    while (call("wait_status") === 0xffffffff && performance.now() < resultDeadline) await Bun.sleep(1);
    expect(call("wait_status")).toBe(4);
    expect(deliveries).toBe(1);

    expect(await exchange({ prepareCallback: true })).toEqual({ queued: true });
    expect(await peer.exchange({ pump: true })).toEqual({ pumped: 0, deliveries: 0, status: null });
    expect(session.pump()).toBe(0);
    expect(await exchange({ pump: true })).toEqual({ pumped: 1, deliveries: 1, status: 0 });

    const source = requirePresent(
      session.constructors.SharedCounter,
      "SharedCounter",
    )(8) as unknown as Handle;
    const retained = source.retain();
    const weak = source.downgrade();
    const copied = source.shareTo(destination);
    expect(await peer.exchange({ handoff: copied, reject: true })).toEqual({ rejected: true });
    expect(await exchange({ handoff: copied })).toEqual({ value: 8, duplicate: true, callbacks: 0n });
    const cancelled = source.shareTo(destination);
    session.revokeExport(cancelled);
    expect(await exchange({ handoff: cancelled, reject: true })).toEqual({ rejected: true });
    expect(retained.next()).toBe(9);
    const moved: FullHandoff = source.transferTo(destination);
    expect(() => source.next()).toThrow();
    expect(await exchange({ handoff: moved })).toEqual({ value: 10, duplicate: true, callbacks: 0n });
    const upgraded = weak.upgrade();
    requirePresent(upgraded, "upgraded handle").release();
    retained.release();
    expect(weak.upgrade()).toBeNull();
    weak.release();

    const asyncOwned = requirePresent(
      session.constructors.OwnedCounter,
      "OwnedCounter",
    )(22) as unknown as Handle & { read(): Task<number> };
    const future = asyncOwned.read();
    asyncOwned.release();
    const progress = { finished: false };
    void future.finally(() => {
      progress.finished = true;
    });
    const taskDeadline = performance.now() + 1000;
    while (!progress.finished && performance.now() < taskDeadline) {
      session.pump();
      await Bun.sleep(0);
    }
    expect(progress.finished).toBe(true);
    expect(await future).toBe(22);

    const pool = requirePresent(session.pools.Decoder, "Decoder pool");
    const first = pool.acquire();
    const release = first.release;
    if (typeof release !== "function") throw new Error("Missing Decoder release");
    release();
    const second = pool.acquire();
    expect(() => (first.value as () => number)()).toThrow();
    release();
    expect((second.value as () => number)()).toBe(0);
    expect(session.registry()?.poolLeased).toBe(1n);
    const pending = requirePresent(
      session.constructors.SharedCounter,
      "SharedCounter",
    )(0) as unknown as Handle;
    pending.shareTo(peerDestination);
    expect(session.registry()?.pendingExports).toBe(1n);
    expect(await peer.exchange({ close: true })).toEqual({ closed: "closed" });
    peerClosed = true;
    expect(session.registry()?.pendingExports).toBe(0n);
    pending.release();
    expect(await exchange({ close: true })).toEqual({ closed: "closed" });
    ownerClosed = true;
    if (typeof second.release !== "function") throw new Error("Missing Decoder release");
    second.release();
    text.revoke();
    timed.revoke();
  } finally {
    await Promise.allSettled([
      ownerClosed ? Promise.resolve() : exchange({ close: true }),
      peerClosed ? Promise.resolve() : peer.exchange({ close: true }),
    ]);
    worker.terminate();
    peer.worker.terminate();
    expect(await session.close({ timeoutMs: 1000, pump: session.pump })).toBe("closed");
    closeImage();
  }
});
