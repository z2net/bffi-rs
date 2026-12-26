/** Explicit trusted local library loading. No shared state or fallback to v1. */
import { bindRegistry, type Activity } from "#bffi/runtime/registry-v1.ts";
import { dlopen, JSCallback, ptr } from "bun:ffi";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { typedCodec, maxResponse } from "#bffi/runtime/typed-v2.ts";
import {
  isTyped,
  isCallbackClass,
  type SyncContract,
  isPush,
  runtimeContract,
  CompatibilityError,
  type RuntimeContract,
} from "#bffi/codegen/runtime-v2.ts";
import { readPointer, sym, type FfiLib } from "#bffi/runtime/error.ts";
import {
  decodeChunk,
  type ItemDecoder,
  decodeFailure,
  decodeSuccess,
  errorLimit,
  transport,
  unavailable,
  NativeErrorV2,
  type Stage,
} from "#bffi/runtime/error-v2.ts";
import { makeLibDisposer, registerDisposer } from "#bffi/runtime/dispose.ts";
import type { FfiType } from "./loader.ts";

type Binding = RuntimeContract["functions"][number];
type Delivery = { fn: Binding; decode: (b: Uint8Array, budget?: Parameters<ItemDecoder>[1]) => unknown };
export type TaskV2<T = number> = Promise<T> & { cancel(): boolean };
type ResultV2 = number | TaskV2 | AsyncIterableIterator<number | NativeErrorV2>;
const retained = new Set<JSCallback>();
const bits = ["typed-wire", "error-frame", "bounded", "async", "stream", "wake-revoke", "classes"] as const;

function declarations(m: RuntimeContract, owned: boolean) {
  const d: Record<string, { args: FfiType[]; returns: FfiType }> = Object.create(null);
  function status(name: string, ...args: FfiType[]) {
    d[name] = { args, returns: "u32" };
  }
  status("bffi_contract_probe_v2", "ptr", "u32");
  d.bffi_buffer = { args: ["u64"], returns: "ptr" };
  d.bffi_buffer_length = { args: ["u64"], returns: "u64" };
  status("bffi_types_free", "u64");
  status("bffi_v2_pump", "ptr", "ptr");
  if (m.required.includes("async")) {
    status("bffi_v2_async_attach", "u64", "u64", "ptr");
    status("bffi_v2_async_discard", "u64", "ptr");
    status("bffi_v2_async_cancel", "u64", "ptr");
  }
  if (m.required.includes("stream")) {
    status("bffi_v2_stream_next", "u64", "u32", "ptr", "ptr");
    status("bffi_v2_stream_drop", "u64", "ptr");
    status("bffi_v2_stream_set_wake", "u64", "u64", "ptr");
  }
  if (isTyped(m)) {
    const members = new Set<(typeof m.functions)[number]>();
    for (const c of m.classes) {
      members.add(c.constructor);
      for (const method of c.methods) members.add(method);
      status(c.release, "u64", "u64", "ptr");
      for (const g of c.fields) status(g.symbol, "u64", "u64", "ptr", "ptr");
    }
    for (const f of members.size ? [...m.functions, ...members] : m.functions) {
      const slots: FfiType[] = [];
      for (const { abi } of f.params) {
        switch (abi) {
          case "opt_number":
            slots.push("f64", "u8");
            break;
          case "opt_i64":
          case "opt_u64":
            slots.push(abi === "opt_i64" ? "i64" : "u64", "u8");
            break;
          case "opt_ptr_len":
            slots.push("ptr", "u64", "u8");
            break;
          case "ptr_len":
            slots.push("ptr", "u64");
            break;
          case "cstring":
            slots.push("ptr");
            break;
          case "bool":
            slots.push("u8");
            break;
          default:
            slots.push(abi);
        }
      }
      if (f.result.out !== null) slots.push("ptr");
      slots.push("ptr");
      if (members.has(f)) {
        if (f.result.abi !== "handle") slots.unshift("u64");
        status(f.symbol, "u64", ...slots);
        continue;
      }
      if (isPush(f)) {
        status(f.symbol, "u64", ...slots);
        continue;
      }
      status(f.symbol, ...slots);
      if (owned) status(`bffi_owner1_call_${f.mode}_${f.name}`, "u64", ...slots);
    }
  } else for (const f of m.functions) status(f.symbol, "u64", "ptr", "ptr");
  if (owned) {
    status("bffi_owner1_open", "u32", "ptr", "ptr");
    status("bffi_owner1_snapshot", "u64", "u32", "ptr", "ptr");
    status("bffi_owner1_pump", "u64", "ptr", "ptr");
    status("bffi_owner1_lost", "u64", "ptr", "ptr");
    if (!isTyped(m))
      for (const f of m.functions) status("bffi_owner1_call_" + f.id, "u64", "u64", "ptr", "ptr");
  }
  return d;
}

export function negotiate(
  m: RuntimeContract,
  library: string,
  owned = false,
  registry = false,
  activity = false,
) {
  const symbols = declarations(m, owned || !!m.classes.length || m.functions.some(isPush));
  let lib: FfiLib;
  try {
    if (
      !library ||
      library.includes("\0") ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(library) ||
      !statSync(library).isFile()
    )
      throw new Error("expected trusted local file");
    // Request the optional symbol in the same image as the mandatory
    // controls. Older libraries can still satisfy the exact original probe.
    if (registry) symbols.bffi_owner1_registry_v1 = { args: ["u64", "ptr", "ptr"], returns: "u32" };
    if (activity) symbols.bffi_owner1_activity_v1 = { args: ["u64", "ptr", "ptr"], returns: "u32" };
    // Drop only optional companions, in reverse order of introduction.
    for (;;) {
      try {
        lib = dlopen(resolve(library), symbols).symbols as unknown as FfiLib;
        break;
      } catch (error) {
        if (symbols.bffi_owner1_activity_v1) delete symbols.bffi_owner1_activity_v1;
        else if (symbols.bffi_owner1_registry_v1) delete symbols.bffi_owner1_registry_v1;
        else throw error;
      }
    }
  } catch (cause) {
    throw new CompatibilityError("load", "LIBRARY_OR_SYMBOL_UNAVAILABLE", library, { cause });
  }
  const bytes = new Uint8Array(64),
    view = new DataView(bytes.buffer);
  const status = sym(lib, "bffi_contract_probe_v2")(ptr(bytes), 64);
  if (status !== 0 || view.getUint32(0, true) !== 0x32464642)
    throw new CompatibilityError("probe", "INVALID_PROBE");
  for (const [i, version] of [m.abiVersion, m.bffi, m.wireVersion, m.errorVersion].entries()) {
    if (view.getUint32(4 + 4 * i, true) !== version)
      throw new CompatibilityError("negotiate", "UNSUPPORTED_VERSION");
  }
  if (view.getUint32(20, true) !== 1) throw new CompatibilityError("negotiate", "PROFILE_MISMATCH");
  const mask = view.getBigUint64(24, true);
  const capabilities = bits.filter((_, i) => (mask & (1n << BigInt(i))) !== 0n);
  if (m.required.some((k) => !capabilities.some((c) => c === k)))
    throw new CompatibilityError("negotiate", "CAPABILITY_REQUIRED");
  const digest = "sha256:" + Buffer.from(bytes.subarray(32)).toString("hex");
  if (digest !== m.contractHash) throw new CompatibilityError("negotiate", "CONTRACT_HASH_MISMATCH");
  return { lib, capabilities, symbols };
}

type Owner = { lifecycle: "owner-v1"; limit: number; diagnostics?: "registry-v1" | "activity-v1" };
type Session = ReturnType<typeof openRuntime>;
type TypedSession = Omit<Session, "functions"> & {
  functions: Record<string, (...args: unknown[]) => unknown>;
};
type LoadRuntimeV2 = {
  /** Explicit typed opt-in. All arguments are checked against the probed Rust descriptors. */
  (
    source: string,
    library: string,
    options: { typed: true } & (Owner | { lifecycle?: never; limit?: never }),
  ): TypedSession;
  /** Existing bounded-1 calls retain their original signatures. */
  (source: string, library: string, options?: Owner): Session;
};
export const loadRuntimeV2 = function (
  source: string,
  library: string,
  options?: Owner | ({ typed: true } & (Owner | { lifecycle?: never; limit?: never })),
): Session | TypedSession {
  if (
    options !== undefined &&
    (!options ||
      typeof options !== "object" ||
      ("diagnostics" in options &&
        options.diagnostics !== undefined &&
        (options.lifecycle !== "owner-v1" ||
          (options.diagnostics !== "registry-v1" && options.diagnostics !== "activity-v1"))) ||
      (!("typed" in options) && options.lifecycle !== "owner-v1") ||
      (options.lifecycle === undefined && options.limit !== undefined))
  )
    throw new RangeError("expected owner-v1 and a positive u32 limit");
  const m = runtimeContract(source);
  if (isTyped(m) !== (options !== undefined && "typed" in options && options.typed === true))
    throw new CompatibilityError("semantics", "PROFILE_MISMATCH");
  if (m.classes.length && options?.lifecycle !== "owner-v1")
    throw new CompatibilityError("semantics", "PROFILE_MISMATCH", "$.classes");
  if (m.functions.some(isPush) && options?.lifecycle !== "owner-v1")
    throw new CompatibilityError("semantics", "PROFILE_MISMATCH", "$.functions");
  return openRuntime(m, library, options?.lifecycle === undefined ? undefined : options);
} as LoadRuntimeV2;
function openRuntime(m: RuntimeContract, library: string, options?: Owner) {
  if (
    options !== undefined &&
    (options?.lifecycle !== "owner-v1" ||
      !Number.isInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 0xffffffff)
  )
    throw new RangeError("expected owner-v1 and a positive u32 limit");

  const activity: Activity | undefined =
    options?.diagnostics === "activity-v1"
      ? { registeredHandlers: 0n, taskErrors: 0n, streamItemErrors: 0n, streamProducerErrors: 0n }
      : undefined;
  const registry = !!activity || options?.diagnostics === "registry-v1";
  const { lib, capabilities, symbols } = negotiate(m, library, options !== undefined, registry, !!activity);
  const pending = new Map<bigint, (status: number, handle: bigint, lost?: boolean) => void>();
  let retiring = 0;
  function deferCompletion(cb: JSCallback) {
    // Keep each completion charged until its own deferred close returns.
    setTimeout(() => {
      cb.close();
      retained.delete(cb);
      retiring--;
    }, 0);
  }
  let jsRefused = 0;
  const limitJS = options?.limit ?? 0;
  let owner = 0n;
  if (options) {
    const slot = new BigUint64Array(1);
    call("bffi_owner1_open", "async.attach", [limitJS], slot);
    owner = slot[0] ?? 0n;
    if (!owner) return transport(m, "missing owner generation");
  }
  if (activity && symbols.bffi_owner1_activity_v1) {
    const polling = () => {
      const row = new BigUint64Array(2);
      call("bffi_owner1_activity_v1", "async.attach", [owner], row);
      if (row[0] !== owner || row[1] === undefined) return transport(m, "wrong activity generation");
      return row[1];
    };
    try {
      polling();
      activity.polling = polling;
    } catch {
      // An optional diagnostic failure must not strand the open context.
      activity.polling = () => {
        throw Error("activity unavailable");
      };
    }
  }
  let terminal: BigUint64Array | undefined;
  function snapshot(seal = false) {
    if (!owner) return undefined;
    const row = terminal ?? new BigUint64Array(14);
    if (!terminal) call("bffi_owner1_snapshot", "async.attach", [owner, Number(seal)], row);
    if (row[11] !== owner) return transport(m, "wrong owner generation");
    if (row[0] === 2n) terminal = row;
    return {
      state: row[0] === 2n ? "closed" : row[0] === 1n ? "closing" : "open",
      limit: row[1] ?? 0n,
      outstanding: row[2] ?? 0n,
      queued: row[3] ?? 0n,
      peak: row[4] ?? 0n,
      admitted: row[5] ?? 0n,
      refused: row[6] ?? 0n,
      delivered: row[7] ?? 0n,
      cancelled: row[8] ?? 0n,
      undelivered: row[9] ?? 0n,
      lost: row[10] ?? 0n,
      generation: row[11] ?? 0n,
      waitNs: row[12] ?? 0n,
      maxWaitNs: row[13] ?? 0n,
      pending: pending.size,
      retiring,
      jsRefused,
    };
  }
  const cleanup = new Set<() => unknown>();
  let closed = false;
  function buffer(handle: bigint, max: number, empty = false) {
    if (!handle) return transport(m, "missing result buffer");
    try {
      const n = Number(sym(lib, "bffi_buffer_length")(handle));
      if (!Number.isSafeInteger(n) || n < 0 || (!empty && n === 0) || n > max)
        return transport(m, "buffer outside profile");
      if (n === 0) return new Uint8Array();
      const address = sym(lib, "bffi_buffer")(handle);
      if (typeof address !== "number" || !address) return transport(m, "missing buffer");
      return new Uint8Array(readPointer(address, n));
    } finally {
      sym(lib, "bffi_types_free")(handle);
    }
  }
  function admitTask(mode: string) {
    if (owner && mode === "task" && pending.size + retiring >= limitJS) {
      jsRefused++;
      throw Object.assign(new Error("completion trampoline limit"), { code: 5, stage: "async.attach" });
    }
  }
  function failure(status: number, h: bigint, stage: Stage, fn?: Binding) {
    if (!h) return unavailable(m, status, stage);
    return decodeFailure(m, buffer(h, errorLimit), status, stage, fn);
  }
  function call(
    name: string,
    stage: Stage,
    args: unknown[],
    out?: BigUint64Array | Uint32Array | Uint8Array,
    fn?: Binding,
  ) {
    const err = new BigUint64Array(1);
    if (out) args.push(ptr(out));
    const status = Number(sym(lib, name)(...args, ptr(err)));
    const h = err[0] ?? 0n;
    if (status === 14 && !h && name === "bffi_v2_stream_next" && fn && isPush(fn)) return false;
    if (status) throw failure(status, h, stage, fn);
    if (h) {
      sym(lib, "bffi_types_free")(h);
      transport(m, "error slot on success");
    }
    return true;
  }
  function task(handle: bigint): TaskV2;
  function task(handle: bigint, d: Delivery): TaskV2<unknown>;
  function task(handle: bigint, d?: Delivery): TaskV2<unknown> {
    let callback: JSCallback | undefined;
    let settled = false;
    const cancel = () => {
      if (settled) return false;
      try {
        call("bffi_v2_async_cancel", "async.attach", [handle]);
        return true;
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === 4) return false;
        throw e;
      }
    };
    const promise = new Promise<unknown>((accept, reject) => {
      try {
        const complete = (status: number, h: bigint, lost = false) => {
          if (activity && status !== 0 && status !== 17 && !lost) activity.taskErrors++;
          if (owner) pending.delete(handle);
          else cleanup.delete(cancel);
          settled = true;
          const cb = callback;
          if (!cb) return;
          retiring++;
          try {
            if (status) reject(failure(status, h, "async.reject", d?.fn));
            else if (d) accept(d.decode(buffer(h, maxResponse)));
            else accept(decodeSuccess(m, buffer(h, 9)));
          } catch (cause) {
            reject(cause);
          } finally {
            deferCompletion(cb);
          }
        };
        callback = new JSCallback(complete, { args: ["u32", "u64"], returns: "void" });
        if (callback.ptr === null) throw new Error("missing completion trampoline");
        retained.add(callback);
        if (owner) pending.set(handle, complete);
        else cleanup.add(cancel);
        call("bffi_v2_async_attach", "async.attach", [handle, BigInt(callback.ptr)]);
      } catch (cause) {
        settled = true;
        pending.delete(handle);
        cleanup.delete(cancel);
        if (callback) {
          retained.delete(callback);
          callback.close();
        }
        try {
          call("bffi_v2_async_discard", "async.attach", [handle]);
        } catch (discard) {
          reject(new AggregateError([cause, discard], "attach and discard failed"));
          return;
        }
        reject(cause);
      }
    });
    return Object.assign(promise, { cancel });
  }
  // The trampoline only schedules a retry. JS drains after native pump
  // returns, so a terminal retry may close its trampoline immediately.
  const ready = new Set<() => void>();
  function stream(h: bigint): AsyncIterableIterator<number | NativeErrorV2>;
  function stream(h: bigint, d: Delivery): AsyncIterableIterator<unknown>;
  function stream(h: bigint, d?: Delivery): AsyncIterableIterator<unknown> {
    const max = d ? 1024 : 1;
    let done = false,
      armed = false,
      index = 0;
    let values: unknown[] = [];
    let wake: JSCallback | undefined;
    type Request = { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void };
    const requests: Request[] = [];
    function finish() {
      done = true;
      ready.delete(retry);
      cleanup.delete(drop);
      if (wake) {
        retained.delete(wake);
        wake.close();
        wake = undefined;
      }
      values = [];
      for (const r of requests) r.resolve({ done: true, value: undefined });
      requests.length = 0;
    }
    function drop() {
      if (done) return;
      call("bffi_v2_stream_drop", "stream.next", [h]);
      finish();
    }
    function retry() {
      armed = false;
      drain();
    }
    function arm() {
      if (!wake) {
        wake = new JSCallback(
          () => {
            ready.add(retry);
          },
          { args: ["u64"], returns: "void" },
        );

        retained.add(wake);
      }
      if (!wake.ptr) throw new Error("missing wake trampoline");
      armed = true;
      call("bffi_v2_stream_set_wake", "stream.next", [h, BigInt(wake.ptr)]);
    }
    function drain() {
      while (!armed && !done && requests.length) {
        if (index === values.length) {
          values = [];
          index = 0;
          const slot = new BigUint64Array(1);
          try {
            if (!call("bffi_v2_stream_next", "stream.next", [h, max], slot, d?.fn)) {
              try {
                arm();
              } catch (e) {
                requests.shift()?.reject(e);
                drop();
              }
              return;
            }
          } catch (e) {
            requests.shift()?.reject(e);
            if (activity && e instanceof NativeErrorV2 && e.stage === "stream.producer")
              activity.streamProducerErrors++;
            if (!(e instanceof Error && "code" in e && e.code === 16)) finish();
            return;
          }
          if (!slot[0]) {
            finish();
            return;
          }
          try {
            values = decodeChunk(
              m,
              buffer(slot[0], d ? maxResponse : errorLimit + 10),
              max,
              d?.fn,
              d?.decode,
            );
          } catch (e) {
            requests.shift()?.reject(e);
            drop();
            return;
          }
        }
        const value = values[index];
        if (activity && value instanceof NativeErrorV2 && value.stage === "stream.item")
          activity.streamItemErrors++;
        values[index++] = undefined;
        requests.shift()?.resolve({ done: false, value });
      }
    }
    cleanup.add(drop);
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        if (done) return Promise.resolve({ done: true as const, value: undefined });
        if (requests.length >= 256)
          return Promise.reject(
            Object.assign(new Error("stream pending limit"), { code: 5, stage: "stream.next" }),
          );
        return new Promise<IteratorResult<unknown>>((accept, reject) => {
          requests.push({ resolve: accept, reject });
          drain();
        });
      },
      async return() {
        drop();
        return { done: true, value: undefined };
      },
      async throw(cause) {
        drop();
        throw cause;
      },
    };
  }
  const classes: Record<string, new (...args: unknown[]) => { release(): void; [Symbol.dispose](): void }> =
    Object.create(null);
  const functions: Record<string, (id: bigint) => ResultV2> = Object.create(null);
  if (isTyped(m)) {
    const codec = typedCodec(m);
    function delivery(f: SyncContract["functions"][number]): Delivery {
      return { fn: f, decode: (b, budget) => codec.response(f, b, budget) };
    }
    for (const c of m.classes) {
      // The class closure brands receivers per session. Never expose a raw ticket.
      const tickets = new WeakMap<object, bigint>();
      const callback = isCallbackClass(c);
      const revokers = new WeakMap<object, () => void>();
      let invoke: ((this: object, ...args: unknown[]) => unknown) | undefined;
      function ticket(self: object) {
        const id = tickets.get(self);
        if (id === undefined) throw new TypeError("foreign class owner");
        if (!id) throw new Error(callback ? "callback revoked" : "instance released");
        if (closed) throw new Error("runtime closed");
        return id;
      }
      class Instance {
        constructor(...args: unknown[]) {
          if (closed) throw new Error("runtime closed");
          const slot = new BigUint64Array(1);
          call(
            c.constructor.symbol,
            "sync.call",
            [owner, ...codec.args(c.constructor, args)],
            slot,
            c.constructor,
          );
          const id = slot[0];
          if (!id) throw new Error("missing instance ticket");
          tickets.set(this, id);
          if (invoke) {
            // The JS callback captures this registration only. No raw receiver
            // or executable address crosses isolates. Close retires it as well.
            const revoke = Instance.prototype.release.bind(this);
            revokers.set(this, revoke);
            cleanup.add(revoke);
            if (activity) activity.registeredHandlers++;
            Object.defineProperties(this, {
              invoke: { value: invoke.bind(this) },
              revoke: { value: revoke },
            });
          }
        }
        release() {
          const id = tickets.get(this);
          if (id === undefined) throw new TypeError("foreign class owner");
          if (!id) return;
          tickets.set(this, 0n);
          const revoke = revokers.get(this);
          if (revoke) {
            cleanup.delete(revoke);
            if (activity) activity.registeredHandlers--;
            revokers.delete(this);
          }
          call(c.release, "sync.call", [owner, id]);
        }
        [Symbol.dispose]() {
          this.release();
        }
      }
      for (const g of c.fields)
        Object.defineProperty(Instance.prototype, g.name, {
          get(this: object) {
            const slot = new BigUint64Array(1);
            call(g.symbol, "sync.call", [owner, ticket(this)], slot);
            return scalar(g.out, new DataView(slot.buffer));
          },
        });
      for (const f of c.methods) {
        const method = function (this: object, ...args: unknown[]) {
          const id = ticket(this);
          const out = f.result.out === null ? undefined : new BigUint64Array(1);
          const slots = [owner, id, ...codec.args(f, args)];
          if (f.mode === "task") {
            admitTask(f.mode);
            call(f.symbol, "async.attach", slots, out, f);
            const handle = out?.[0];
            if (!handle) return transport(m, "missing method task handle");
            return task(handle, delivery(f));
          }
          call(f.symbol, "sync.call", slots, out, f);
          if (out && f.result.out) return scalar(f.result.out, new DataView(out.buffer));
        };
        if (callback) invoke = method;
        Object.defineProperty(Instance.prototype, f.name, { value: method });
      }
      classes[c.name] = Instance;
    }

    const entries: Record<string, (...args: unknown[]) => unknown> = functions as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    for (const f of m.functions)
      entries[f.name] = (...values) => {
        if (closed) throw new Error("runtime closed");
        const args = codec.args(f, values);
        if (closed) throw new Error("runtime closed");
        if (owner) args.unshift(owner);
        const out = f.result.out === null ? undefined : new BigUint64Array(1);
        admitTask(f.mode);
        call(
          owner && !isPush(f) ? `bffi_owner1_call_${f.mode}_${f.name}` : f.symbol,
          f.mode === "task" ? "async.attach" : "sync.call",
          args,
          out,
          f,
        );
        if (!out) return;
        const d = new DataView(out.buffer);
        switch (f.result.out) {
          case "handle": {
            const h = out[0] ?? 0n;
            if (f.mode !== "sync") {
              if (!h) return transport(m, "missing delivery handle");
              return f.mode === "task" ? task(h, delivery(f)) : stream(h, delivery(f));
            }
            if (!h && f.result.type.kind === "option") return null;
            return codec.response(f, buffer(h, maxResponse, true));
          }
          default:
            return scalar(f.result.out, d);
        }
      };
  } else
    for (const fn of m.functions) {
      const name = owner ? "bffi_owner1_call_" + fn.id : fn.symbol;
      functions[fn.id] = (id) => {
        if (closed) throw new Error("runtime closed");
        if (typeof id !== "bigint" || id < 0n || id > 0xffffffffffffffffn)
          throw Object.assign(new RangeError("expected u64"), { code: 8, path: "$.params.id" });
        admitTask(fn.mode);
        const out = fn.mode === "sync" ? new Uint32Array(1) : new BigUint64Array(1);
        call(name, fn.mode === "task" ? "async.attach" : "sync.call", owner ? [owner, id] : [id], out);
        if (out instanceof Uint32Array) return out[0] ?? 0;
        if (!out[0]) return transport(m, "missing task or stream handle");
        return fn.mode === "task" ? task(out[0]) : stream(out[0]);
      };
    }
  function dispose() {
    if (terminal || (closed && !owner)) return;
    closed = true;
    const errors: unknown[] = [];
    for (const run of cleanup)
      try {
        run();
      } catch (e) {
        errors.push(e);
      }
    if (errors.length) throw new AggregateError(errors, "v2 disposal failed");
    if (owner) snapshot(true);
  }
  function pump() {
    const out = new BigUint64Array(1);
    if (terminal) return 0n;
    if (owner) {
      call("bffi_owner1_pump", "async.attach", [owner], out);
      // A dropped ticket cannot call JS. Reap the generation-tagged
      // handle on its own isolate and settle the unreachable promise.
      const lost = new BigUint64Array(1);
      for (let i = 0; i < 32 && pending.size; i++) {
        call("bffi_owner1_lost", "async.attach", [owner], lost);
        if (!lost[0]) break;
        const complete = pending.get(lost[0]);
        if (!complete) return transport(m, "unknown undelivered task");
        complete(19, 0n, true);
      }
    } else call("bffi_v2_pump", "async.attach", [], out);
    for (const resume of ready) {
      ready.delete(resume);
      resume();
    }
    return out[0] ?? 0n;
  }
  const api = {
    classes,
    functions,
    capabilities,
    pump,
    dispose,
    ownerStats: () => snapshot(),
    [Symbol.dispose]: dispose,
  };
  if (owner) {
    if (registry)
      bindRegistry(
        api,
        symbols.bffi_owner1_registry_v1
          ? () => {
              const row = new BigUint64Array(5);
              call("bffi_owner1_registry_v1", "async.attach", [owner], row);
              if (row[0] !== owner) return transport(m, "wrong owner generation");
              return row;
            }
          : undefined,
        activity,
      );
    registerDisposer(lib, dispose);
    api[Symbol.dispose] = makeLibDisposer(
      lib,
      () => snapshot()?.state === "closed" && pending.size === 0 && retiring === 0,
    )[Symbol.dispose];
  }
  return api;
}

function scalar(kind: string | null, d: DataView) {
  switch (kind) {
    case "bool":
      return d.getUint8(0) !== 0;
    case "i8":
      return d.getInt8(0);
    case "u8":
      return d.getUint8(0);
    case "i16":
      return d.getInt16(0, true);
    case "u16":
      return d.getUint16(0, true);
    case "i32":
      return d.getInt32(0, true);
    case "u32":
      return d.getUint32(0, true);
    case "i64":
      return d.getBigInt64(0, true);
    case "u64":
      return d.getBigUint64(0, true);
    case "f32":
      return d.getFloat32(0, true);
    case "f64":
      return d.getFloat64(0, true);

    default:
      throw new TypeError("expected scalar class result");
  }
}
