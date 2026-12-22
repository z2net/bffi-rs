/**
 * Stream delivery (B2.1, pull-chunk): a `#[bffi_stream]` export
 * returns a stream handle (`u64`); the generic `bffi_stream_next`
 * export pulls up to `max` items as one `TAG_SEQ` transient buffer
 * (`0` handle = exhausted) and `bffi_stream_drop` releases the
 * iterator early. The wrapper turns the handle into a JS
 * `AsyncIterableIterator` - `for await (const item of ...)` works -
 * with an adaptive chunk budget and a GC finalizer for the drop.
 */
import type { FfiLib } from "#bffi/runtime/error.ts";
import { ErrorCode, makeTakeError, sym, symOptional } from "#bffi/runtime/error.ts";
import { makeReadBuffer } from "#bffi/runtime/buffer.ts";
import { decodeAt } from "#bffi/runtime/wire.ts";
import { tablesOf, wireToJs, type CompositeTables } from "#bffi/loader/composite.ts";
import type { ModuleJson } from "#bffi/loader/loader.ts";
import { dlopen, JSCallback, type FFITypeOrString } from "bun:ffi";
import { registerDisposer } from "#bffi/runtime/dispose.ts";

type Declaration = { args: FFITypeOrString[]; returns: FFITypeOrString };

/** Probe the additive v2 symbol alongside the required declarations:
 * no second successful library load and no use of unsafe legacy wakes. */
export function openStreamLib(path: string, declarations: Record<string, Declaration>): FfiLib {
  try {
    return dlopen(path, {
      ...declarations,
      bffi_stream_set_wake_v2: { args: ["u64", "u64"], returns: "u32" },
    }).symbols as unknown as FfiLib;
  } catch {
    // Older native builds lack v2. The normal required-symbol load
    // still reports any actual missing symbol or invalid binary.
    return dlopen(path, declarations).symbols as unknown as FfiLib;
  }
}

interface StreamResource {
  done: boolean;
  queue: unknown[];
  wakeCb: JSCallback | null;
  wakeNotify: (() => void) | null;
  dispose: () => void;
}

/** The registry lives beyond any individual iterator. Its held value
 * and the API disposer never capture the iterator or its GC token. */
const streamFinalizers = new FinalizationRegistry<StreamResource>((resource) => {
  try {
    resource.dispose();
  } catch {
    // Native release could not be established. Do not close a
    // potentially still registered trampoline.
  }
});

function createResource(lib: FfiLib, handle: bigint): StreamResource {
  const dropSym = sym(lib, "bffi_stream_drop");
  const resource: StreamResource = {
    done: false,
    queue: [],
    wakeCb: null,
    wakeNotify: null,
    dispose: () => {},
  };
  const dispose = (): void => {
    if (resource.done) return;
    const status = Number(dropSym(handle));
    if (status !== ErrorCode.Ok && status !== ErrorCode.InvalidHandle) {
      // Only a successful release or stale handle proves revocation.
      throw new Error(`bffi_stream_drop failed: ${String(status)}`);
    }
    resource.done = true;
    resource.queue = [];
    resource.wakeNotify?.();
    resource.wakeNotify = null;
    resource.wakeCb?.close();
    resource.wakeCb = null;
    closers.delete(dispose);
    streamFinalizers.unregister(resource);
  };
  resource.dispose = dispose;
  const closers = registerDisposer(lib, dispose);
  // Only the capability-versioned symbol promises queued revocation.
  // Never register a callback against an old native binary.
  const setWake = symOptional(lib, "bffi_stream_set_wake_v2");
  if (setWake) {
    const cb = new JSCallback(() => resource.wakeNotify?.(), {
      args: ["u64"],
      returns: "void",
    });
    if (cb.ptr !== null) {
      resource.wakeCb = cb;
      const status = Number(setWake(handle, BigInt(cb.ptr)));
      if (status !== ErrorCode.Ok) {
        resource.wakeCb = null;
        cb.close();
      }
    } else {
      cb.close();
    }
  }
  return resource;
}

/** The initial chunk budget; doubled on full chunks, capped here. */
const INITIAL_MAX = 32;
const MAX_BUDGET = 1024;

/** The pending-wait fallback when a wake fires between the Pending
 * return and the wait registration (a lost wake-up must not hang
 * the pull; the wake makes the common case instant). */
const PENDING_FALLBACK_MS = 4;

/**
 * Wraps a bffi stream handle into a JS `AsyncIterableIterator`.
 * Items decode through the module's composite tables by `itemTs`
 * (the inner type of the descriptor's
 * `AsyncIterableIterator<T>` return).
 *
 * A push producer's wake trampoline (best-effort, older builds
 * without `bffi_stream_set_wake_v2` keep the poll-retry contract)
 * resolves the Pending wait instantly through the event loop; the
 * bounded timer stays as the lost-wake-up fallback.
 */
export function wrapStream<T = unknown>(
  lib: FfiLib,
  handle: bigint,
  itemTs: string,
  json: ModuleJson,
): AsyncIterableIterator<T> & Disposable {
  const takeError = symOptional(lib, "bffi_error_take_last") ? makeTakeError(lib) : undefined;
  const readBuffer = makeReadBuffer(lib);
  const tables: CompositeTables = tablesOf(json);
  const nextSym = sym(lib, "bffi_stream_next");
  const resource = createResource(lib, handle);
  let max = INITIAL_MAX;

  const waitForWake = async (): Promise<void> => {
    if (resource.wakeCb === null) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return;
    }
    await new Promise<void>((resolve) => {
      const notify = (): void => {
        clearTimeout(timer);
        if (resource.wakeNotify === notify) resource.wakeNotify = null;
        resolve();
      };
      const timer = setTimeout(notify, PENDING_FALLBACK_MS);
      resource.wakeNotify = notify;
    });
  };

  const iterator: AsyncIterableIterator<T> & { [Symbol.dispose](): void } = {
    [Symbol.asyncIterator](): AsyncIterableIterator<T> {
      return iterator;
    },
    next(): Promise<IteratorResult<T>> {
      const pull = async (): Promise<IteratorResult<T>> => {
        // Poll contract: an empty live buffer reports Pending - the
        // wake trampoline (when registered) resumes the wait the
        // moment the producer delivers; the bounded timer covers a
        // lost wake-up.
        while (resource.queue.length === 0 && !resource.done) {
          const out = new BigUint64Array(1);
          const status = nextSym(handle, max, out);
          if (status === ErrorCode.Pending) {
            await waitForWake();
            continue;
          }
          if (status !== ErrorCode.Ok) {
            const error = takeError?.(Number(status)) ?? new Error(`bffi_stream_next failed: ${String(status)}`);
            throw Object.assign(error, { stage: "stream.next", code: Number(status) });
          }
          const chunkHandle = out[0] ?? 0n;
          if (chunkHandle === 0n) {
            resource.dispose();
            break;
          }
          const bytes = readBuffer(chunkHandle);
          const decoded = decodeAt(bytes, 0).value;
          if (!Array.isArray(decoded)) {
            throw new Error("stream chunk payload is not a sequence");
          }
          for (const [index, raw] of decoded.entries()) {
            // Error items arrive as Error instances - yielded as-is.
            resource.queue.push(
              raw instanceof Error
                ? raw
                : wireToJs(tables, itemTs, raw, `stream[${String(index)}]`),
            );
          }
          if (decoded.length === max && max < MAX_BUDGET) {
            max = Math.min(max * 2, MAX_BUDGET);
          }
        }
        if (resource.queue.length > 0) {
          const value = resource.queue.shift() as T;
          return { value, done: false };
        }
        return { value: undefined as T, done: true };
      };
      return pull().catch((error: unknown) => {
        resource.dispose();
        throw error;
      });
    },
    return(value?: T): Promise<IteratorResult<T>> {
      // Early exit: release the native stream; further next() calls
      // report done (the handle drop is sticky by contract).
      resource.dispose();
      return Promise.resolve({ value: value as T, done: true });
    },
    [Symbol.dispose](): void {
      resource.dispose();
    },
  };
  streamFinalizers.register(iterator, resource, resource);
  return iterator;
}

/** Extracts the item type from an `AsyncIterableIterator<T>` ts
 * name (also the Result form `...<T | Error>`); `null` when the
 * name is not a stream type. */
export function streamItemTs(ts: string): string | null {
  const match = /^AsyncIterableIterator<(.+?)>(?: \| Error)?$/.exec(ts);
  if (!match) {
    return null;
  }
  let item = match[1] ?? "";
  if (item.endsWith(" | Error")) {
    item = item.slice(0, -" | Error".length);
  }
  return item;
}
