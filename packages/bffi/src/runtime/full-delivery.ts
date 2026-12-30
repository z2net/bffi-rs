import { fullReportFields, type Contract, type Projection } from "../codegen/full.ts";
import { registerFullSession, type SessionCloseOptions, type SessionCloseResult } from "./dispose.ts";
import {
  fullStatusError,
  fullTransportError,
  makeFullSync,
  type FullSlot,
  type FullSyncTransport,
} from "./full-sync.ts";
import { fullValueCodec } from "./full-value.ts";
import { fullClasses, type FullClassTransport } from "./full-classes.ts";
import { fullCallbackState, fullCallbacks, type FullCallbackTransport } from "./full-callbacks.ts";

type Row = Projection["rows"][number];
type OwnerControl = (owner: bigint, out: FullSlot, error: FullSlot) => number;
type TaskNotify = (ticket: bigint, status: number, value: bigint, error: bigint) => void;
type StreamNotify = (ticket: bigint) => void;

export interface FullTrampoline {
  readonly pointer: bigint;
  close(): void;
}
export interface FullDeliveryTransport extends FullSyncTransport {
  open(limit: number, out: FullSlot, error: FullSlot): number;
  pump: OwnerControl;
  close: OwnerControl;
  lost: OwnerControl;
  snapshot: OwnerControl;
  registry?: OwnerControl;
  activity?: OwnerControl;
  classes?: FullClassTransport;
  callbacks?: FullCallbackTransport;
  taskAttach?(owner: bigint, ticket: bigint, notify: bigint, error: FullSlot): number;
  taskCancel?(owner: bigint, ticket: bigint, out: FullSlot, error: FullSlot): number;
  taskDiscard?(owner: bigint, ticket: bigint, error: FullSlot): number;
  streamNext?(owner: bigint, ticket: bigint, max: number, out: FullSlot, error: FullSlot): number;
  streamWake?(owner: bigint, ticket: bigint, notify: bigint, error: FullSlot): number;
  streamDrop?(owner: bigint, ticket: bigint, error: FullSlot): number;
  taskTrampoline?(notify: TaskNotify): FullTrampoline;
  streamTrampoline?(notify: StreamNotify): FullTrampoline;
}

export interface Task<T> extends Promise<T> {
  cancel(): boolean;
}

interface TaskRegistration {
  lost(): void;
}
interface StreamRegistration {
  retired(): void;
}

const done = (): IteratorResult<unknown> => ({ done: true, value: undefined });
function known(code: number, stage: string, message: string) {
  return fullStatusError(code, stage, { message });
}
function uncertain(error: unknown) {
  return (
    typeof error === "object" && error !== null && "outcomeUnknown" in error && error.outcomeUnknown === true
  );
}

/** Own one verified full-1 image session. H supplies the negotiated symbols. */
export function openFullSession(
  contract: Contract,
  ffi: FullDeliveryTransport,
  limit = 64,
  codecOverride?: ReturnType<typeof fullValueCodec>,
  nativeStack = false,
  projection?: Pick<Projection, "rows" | "callbacks">,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff)
    throw new RangeError("invalid owner limit");
  if ((contract.classes.length || contract.callbacks.length) && !projection)
    throw new TypeError("class and callback sessions require the sealed projection");
  const brands = fullCallbackState();
  const codec = contract.callbacks.length
    ? fullValueCodec(contract, brands.validate)
    : (codecOverride ?? fullValueCodec(contract));
  let unknown = false;
  const signalUnknown = () => {
    if (contract.profile === "fast-1") unknown = true;
  };
  const bootstrap = makeFullSync(contract, ffi, 0n, codec, nativeStack, signalUnknown);
  let owner: bigint;
  try {
    const opened = bootstrap.control("sync.call", (out, err) => ffi.open(limit, out, err));
    if (opened.kind !== "value" || opened.value === 0n)
      throw fullTransportError("sync.call", "invalid owner", contract.profile === "fast-1");
    owner = opened.value;
  } finally {
    bootstrap.dispose();
  }

  const sync = makeFullSync(contract, ffi, owner, codec, nativeStack, signalUnknown);
  const tasks = new Map<bigint, TaskRegistration>();
  const streams = new Map<bigint, StreamRegistration>();
  const participants = new Set<() => void>();
  const quarantined = new Set<FullTrampoline>();
  let phase: "open" | "closing" | "closed" = "open";
  let active = 0;
  let draining = false;
  let retired = false;
  let requesting = false;
  let cleanup = 0;
  const errors = { taskErrors: 0n, streamItemErrors: 0n, streamProducerErrors: 0n };

  function enter() {
    if (unknown || phase !== "open") throw known(4, "sync.call", "owner is closing");
    active++;
  }
  function leave() {
    active--;
  }
  const scope = { enter, leave };
  function run<T>(start: () => T): T {
    enter();
    try {
      return start();
    } finally {
      leave();
    }
  }
  function defer(trampoline: FullTrampoline) {
    cleanup++;
    queueMicrotask(() => {
      try {
        trampoline.close();
      } catch {
        quarantined.add(trampoline);
      } finally {
        cleanup--;
      }
    });
  }
  const classes = fullClasses(
    contract,
    projection?.rows ?? [],
    ffi.classes,
    owner,
    sync,
    run,
    (row, args, self) => (row.row.mode === "task" ? task(row, args, self) : stream(row, args, self)),
  );
  const callbacks = fullCallbacks(
    projection?.callbacks ?? [],
    ffi.callbacks,
    owner,
    sync,
    codec,
    (bytes) => ffi.pointer(bytes),
    run,
    defer,
    (trampoline) => {
      quarantined.add(trampoline);
      phase = "closing";
    },
    brands,
    limit,
  );

  function report<K extends string>(control: OwnerControl | undefined, keys: readonly K[]) {
    if (!control || retired) return null;
    const result = sync.control("sync.call", (out, err) => control.call(ffi, owner, out, err), {
      buffer: true,
    });
    if (result.kind !== "buffer") throw fullTransportError("sync.call", "missing diagnostics");
    const reader = codec.reader(result.bytes, 1024);
    const path = "$.diagnostics";
    if (reader.count(7, 0, path) !== keys.length)
      throw fullTransportError("sync.call", "invalid diagnostics width");
    const row = Object.create(null) as Record<K, bigint>;
    for (const key of keys) {
      reader.tag(10, path);
      row[key] = reader.view.getBigUint64(reader.take(8, path), true);
    }
    reader.done(path);
    if ((row as Record<string, bigint>).owner !== owner)
      throw fullTransportError("sync.call", "invalid diagnostics owner");
    return Object.freeze(row);
  }

  function rawControl(stage: string, control: OwnerControl) {
    const result = sync.control(stage, (out, err) => control.call(ffi, owner, out, err));
    if (result.kind !== "value") throw fullTransportError(stage, "invalid control response");
    return result.value;
  }

  function pump() {
    if (retired) return 0;
    const count = rawControl("sync.call", ffi.pump);
    if (count > 32n) throw fullTransportError("sync.call", "invalid pump count");
    for (let i = 0; i < limit; i++) {
      const ticket = rawControl("sync.call", ffi.lost);
      if (!ticket) break;
      tasks.get(ticket)?.lost();
    }
    return Number(count);
  }

  function requestClose() {
    if (phase === "closed" || retired || active || requesting) return;
    requesting = true;
    try {
      for (const participant of participants) participant();
      const ack = rawControl("owner.close", ffi.close);
      if (ack === 0n) return;
      if (ack !== 1n) throw fullTransportError("owner.close", "invalid close acknowledgement");
      retired = true;
      classes.retire();
      callbacks.retire();
      for (const pending of tasks.values()) pending.lost();
      for (const pending of streams.values()) pending.retired();
      for (const trampoline of quarantined) defer(trampoline);
      quarantined.clear();
      sync.dispose();
    } finally {
      requesting = false;
    }
  }

  const dispose = () => {
    if (phase === "open") phase = "closing";
    requestClose();
  };

  async function close(options: SessionCloseOptions): Promise<SessionCloseResult> {
    const { timeoutMs, pump: drain, signal } = options;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("invalid timeoutMs");
    if (phase === "closed") return "closed";
    if (draining) return "pending";
    draining = true;
    phase = "closing";
    const deadline = performance.now() + timeoutMs;
    try {
      if (active) await Promise.resolve();
      for (;;) {
        requestClose();
        if (unknown) return drain && performance.now() >= deadline ? "timeout" : "pending";
        if (retired && cleanup === 0 && quarantined.size === 0 && participants.size === 0) {
          phase = "closed";
          return "closed";
        }
        if (!drain || signal?.aborted) return "pending";
        if (performance.now() >= deadline) return "timeout";
        drain();
        // This yields between explicit drain passes; there is no idle pump.
        await Bun.sleep(0);
      }
    } finally {
      draining = false;
    }
  }
  registerFullSession(dispose, {
    get state() {
      return phase;
    },
    run,
    close,
  });

  function task(row: Row, args: readonly unknown[], self = 0n): Task<unknown> {
    const { taskTrampoline, taskAttach, taskCancel, taskDiscard } = ffi;
    if (!taskTrampoline || !taskAttach || !taskCancel || !taskDiscard)
      throw new TypeError("missing task controls");
    const stage = "async.attach";
    let ticket = 0n;
    let target: FullTrampoline | undefined;
    let settled = false;
    let cancellation = false;
    let cancelUnknown = false;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    function finish() {
      settled = true;
      tasks.delete(ticket);
      if (target) defer(target);
    }
    try {
      target = taskTrampoline.call(ffi, (raw, status, value, error) => {
        if (settled) return;
        try {
          if (raw !== ticket) throw fullTransportError("async.reject", "wrong task notification ticket");
          resolve(sync.completion(row, status, value, error));
        } catch (cause) {
          errors.taskErrors++;
          reject(cause);
        } finally {
          finish();
        }
      });
      ticket = sync.start(row, args, self);
      tasks.set(ticket, {
        lost() {
          if (settled) return;
          reject(fullTransportError("async.reject", "lost task delivery"));
          finish();
        },
      });
      const attached = target;
      sync.control(stage, (_, err) => taskAttach.call(ffi, owner, ticket, attached.pointer, err));
    } catch (error) {
      if (ticket && !uncertain(error)) {
        try {
          sync.control(stage, (_, err) => taskDiscard.call(ffi, owner, ticket, err));
        } catch {
          if (target) quarantined.add(target);
          target = undefined;
        }
      } else if (ticket && target) {
        quarantined.add(target);
        target = undefined;
      }
      if (target) defer(target);
      settled = true;
      tasks.delete(ticket);
      throw error;
    }
    return Object.assign(promise, {
      cancel() {
        if (settled || cancellation || cancelUnknown) return false;
        try {
          const result = sync.control(stage, (out, err) => taskCancel.call(ffi, owner, ticket, out, err));
          if (result.kind !== "value" || result.value > 1n)
            throw fullTransportError(stage, "invalid cancellation result");
          cancellation = result.value === 1n;
          return cancellation;
        } catch (error) {
          if (uncertain(error)) cancelUnknown = true;
          throw error;
        }
      },
    });
  }

  function stream(row: Row, args: readonly unknown[], self = 0n) {
    const { streamNext, streamWake, streamDrop, streamTrampoline } = ffi;
    const iter = row.row.mode === "iter";
    if (!streamNext || !streamDrop) {
      throw new TypeError("missing stream controls");
    }
    const stage = "stream.next";
    let ended = false;
    let ambiguous = false;
    let terminal = false;
    let target: FullTrampoline | undefined;
    let signal: (() => void) | undefined;
    let chain = Promise.resolve<unknown>(undefined);
    let queued = 0;
    // Even if ended locally after a transport issue, retain any wake through
    // confirmed native retirement.
    function finish() {
      if (ended) return;
      ended = true;
      streams.delete(ticket);
      const notify = signal;
      signal = undefined;
      notify?.();
      if (target) {
        defer(target);
        target = undefined;
      }
    }

    const nextNative = () => {
      return sync.control(stage, (out, err) => streamNext.call(ffi, owner, ticket, 1, out, err), {
        pending: true,
        buffer: true,
        failure: row.row.failure,
      });
    };

    const drop = () => {
      if (ended || ambiguous) return done();
      try {
        sync.control(stage, (_, err) => streamDrop.call(ffi, owner, ticket, err));
        finish();
        return done();
      } catch (error) {
        if (uncertain(error)) ambiguous = true;
        throw error;
      }
    };

    function read(result: ReturnType<typeof nextNative>): IteratorResult<unknown> {
      if (result.kind === "buffer") {
        const value = sync.chunk(row, result.bytes, 1)[0];
        if (value instanceof Error) errors.streamItemErrors++;
        return { done: false, value };
      }
      if (result.kind === "value" && result.value === 0n) {
        finish();
        return done();
      }
      throw fullTransportError(stage, "invalid immediate stream step");
    }

    function fail(error: unknown): never {
      errors.streamProducerErrors++;
      // Terminal consumes the native stream. Drop also handles malformed
      // chunks that were copied successfully with the stream still live.
      if (uncertain(error)) ambiguous = true;
      terminal = true;
      if (!ambiguous && !ended) {
        try {
          drop();
        } catch (failure) {
          if (typeof failure === "object" && failure !== null && "code" in failure && failure.code === 4)
            finish();
        }
      }
      throw error;
    }

    const step =
      !iter && streamTrampoline && streamWake
        ? async (): Promise<IteratorResult<unknown>> => {
            for (;;) {
              if (ended || ambiguous || terminal) return done();
              try {
                const result = nextNative();
                if (result.kind !== "pending") return read(result);
                target ??= streamTrampoline.call(ffi, (raw) => {
                  if (raw === ticket) {
                    const notify = signal;
                    signal = undefined;
                    notify?.();
                  }
                });
                const wake = Promise.withResolvers<void>();
                signal = wake.resolve;
                const registered = target;
                sync.control(stage, (_, err) => streamWake.call(ffi, owner, ticket, registered.pointer, err));
                // Native wake registration and the readiness check are atomic with
                // the producer's queue transition. Only a notification resumes next.
                await wake.promise;
              } catch (error) {
                return fail(error);
              }
            }
          }
        : undefined;

    if (!iter && !step) throw new TypeError("missing stream controls");
    const ticket = sync.start(row, args, self);
    streams.set(ticket, { retired: finish });

    if (!step) {
      const iterator: IterableIterator<unknown> = {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          if (ended || ambiguous || terminal) return done();
          try {
            const result = nextNative();
            if (result.kind === "pending") {
              drop();
              throw fullTransportError(stage, "iterator returned Pending");
            }
            return read(result);
          } catch (error) {
            return fail(error);
          }
        },
        return: drop,
      };
      return iterator;
    }

    const iterator: AsyncIterableIterator<unknown> = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next() {
        if (ended || ambiguous || terminal) return Promise.resolve(done());
        if (queued >= limit) return Promise.reject(known(5, stage, "stream request limit"));
        queued++;
        const next = chain.then(step).finally(() => {
          queued--;
        });
        chain = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
      async return() {
        return drop();
      },
    };
    return iterator;
  }

  return {
    owner,
    constructors: classes.constructors,
    pools: classes.pools,
    destination: classes.destination,
    claim: classes.claim,
    revokeExport: classes.revokeExport,
    callbacks,
    registry: () => report(ffi.registry, fullReportFields.registry),
    activity: () => {
      const native = report(ffi.activity, fullReportFields.activity);
      return (
        native &&
        Object.freeze({
          ...native,
          ...errors,
          registeredHandlers: BigInt(tasks.size + streams.size + callbacks.registeredHandlers),
        })
      );
    },
    pump,
    close,
    [Symbol.dispose]: dispose,
    get state() {
      return phase;
    },
    get activeHandlers() {
      return tasks.size + streams.size + callbacks.registeredHandlers + quarantined.size + cleanup;
    },
    participate(onClose: () => void) {
      return run(() => {
        participants.add(onClose);
        return () => participants.delete(onClose);
      });
    },
    snapshot() {
      const result = sync.control("sync.call", (out, err) => ffi.snapshot(owner, out, err), { buffer: true });
      if (result.kind !== "buffer") throw fullTransportError("sync.call", "missing snapshot");
      const reader = codec.reader(result.bytes, 1024);
      const path = "$.snapshot";
      if (reader.count(7, 0, path) !== 3) throw fullTransportError("sync.call", "invalid snapshot width");
      const u64 = () => {
        reader.tag(10, path);
        return reader.view.getBigUint64(reader.take(8, path), true);
      };
      const outstanding = u64(),
        lost = u64();
      reader.tag(4, path);
      const closing = reader.byte(path);
      if (closing > 1) throw fullTransportError("sync.call", "invalid snapshot closing flag");
      reader.done(path);
      return { outstanding, lost, closing: closing === 1 };
    },
    bind(row: Row) {
      if (row.classIndex !== null || row.entry !== "call") throw new TypeError("expected a free row");
      if (row.row.mode === "sync") {
        if (row.row.route === "direct") return sync.bind(row, false, scope);
        const call = sync.bind(row);
        return (...args: unknown[]) => run(() => call(...args));
      }
      return (...args: unknown[]) =>
        run(() => (row.row.mode === "task" ? task(row, args) : stream(row, args)));
    },
    batch: (row: Row, args: readonly unknown[]) => run(() => sync.batch(row, args)),
  };
}
