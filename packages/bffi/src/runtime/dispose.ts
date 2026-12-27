/**
 * The per-library disposal registry: JS-side resources whose native
 * counterparts must be retired deterministically (JS-bound callback
 * trampolines, stream wakes) register a closer here, and
 * {@link makeLibDisposer} - attached to every `Api` as
 * `[Symbol.dispose]` - runs all of them. This is the JS half of the
 * `using` contract (Bun 1.4 executes it natively): `await using api =
 * await bffi({...})` requests cancellation. Keep pumping until delivery.
 */
import type { FfiLib } from "#bffi/runtime/error.ts";

/** The closer sets, keyed by the dlopen'ed symbol table object. */
const REGISTRY = new WeakMap<FfiLib, Set<() => void>>();
// These closers request retirement. Only their final cleanup can remove them.
const DEFERRED = new WeakSet<() => void>();
const OWNERS = new WeakMap<Disposable[typeof Symbol.dispose], FfiLib>();
const ACK = new WeakMap<FfiLib, () => boolean>();
const DISPOSING = new WeakSet<FfiLib>();

/** Registers a closer for `lib`; returns the live set (removing the
 * closer from it unregisters - an explicitly revoked callback no
 * longer needs the Api-level dispose). */
export function registerDisposer(lib: FfiLib, closer: () => void, deferred = false): Set<() => void> {
  let set = REGISTRY.get(lib);
  if (set === undefined) {
    set = new Set();
    REGISTRY.set(lib, set);
  }
  if (deferred) DEFERRED.add(closer);
  set.add(closer);
  return set;
}

/** Runs every registered closer for `lib` and retains unfinished deliveries.
 * Idempotent per close: the closers themselves are idempotent. */
export function disposeLib(lib: FfiLib): void {
  const set = REGISTRY.get(lib);
  if (set === undefined || DISPOSING.has(lib)) return;
  DISPOSING.add(lib);
  const errors: unknown[] = [];
  try {
    const pending = Array.from(set);
    for (const closer of pending) {
      if (!set.has(closer)) continue;
      try {
        closer();
        if (!DEFERRED.has(closer)) set.delete(closer);
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    DISPOSING.delete(lib);
    if (set.size === 0) REGISTRY.delete(lib);
  }
  if (errors.length > 0) throw new AggregateError(errors, "bffi disposal failed");
}

/**
 * The `[Symbol.dispose]` implementation every Api carries: retires
 * the JS-side trampolines created against this library. The dlopen'ed
 * library stays loaded because pending deliveries can still call into it.
 */
export function makeLibDisposer(lib: FfiLib, acknowledged?: () => boolean): { [Symbol.dispose](): void } {
  const dispose = (): void => disposeLib(lib);
  OWNERS.set(dispose, lib);
  if (acknowledged) ACK.set(lib, acknowledged);
  return { [Symbol.dispose]: dispose };
}

export interface SessionCloseOptions {
  /** Synchronous non-blocking owner-thread drain. Omit for request only. */
  pump?: () => unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type SessionCloseResult = "closed" | "pending" | "timeout";

interface SessionState {
  phase: "open" | "closing" | "closed";
  active: number;
  draining: boolean;
}

const SESSIONS = new WeakMap<FfiLib, SessionState>();

interface FullSessionHooks {
  readonly state: SessionState["phase"];
  run<R>(start: () => R): R;
  close(options: SessionCloseOptions): Promise<SessionCloseResult>;
}

const FULL_SESSIONS = new WeakMap<Disposable[typeof Symbol.dispose], FullSessionHooks>();

/** Register the full-1 owner lifecycle without changing legacy session state. */
export function registerFullSession(dispose: Disposable[typeof Symbol.dispose], hooks: FullSessionHooks) {
  FULL_SESSIONS.set(dispose, hooks);
}

/** Transfer an API into an explicit admission gate. Start native work
 * synchronously inside run, and await its result outside. Never retain
 * the raw API or start operations through aliases after transfer. */
export function manageSession<T extends Disposable>(api: T) {
  const full = FULL_SESSIONS.get(api[Symbol.dispose]);
  if (full) {
    return {
      get state() {
        return full.state;
      },
      run<R>(start: (api: T) => R): R {
        return full.run(() => start(api));
      },
      close: (options: SessionCloseOptions) => full.close(options),
    };
  }
  const lib = OWNERS.get(api[Symbol.dispose]);
  if (!lib) throw new TypeError("expected an API from this bffi runtime");
  const state: SessionState = SESSIONS.get(lib) ?? { phase: "open", active: 0, draining: false };
  SESSIONS.set(lib, state);
  const finished = (): boolean =>
    !DISPOSING.has(lib) && !REGISTRY.get(lib)?.size && (ACK.get(lib)?.() ?? true);
  return {
    get state(): SessionState["phase"] {
      return state.phase;
    },
    run<R>(start: (api: T) => R): R {
      if (state.phase !== "open") throw new Error("bffi session is closing or closed");
      state.active++;
      try {
        return start(api);
      } finally {
        state.active--;
      }
    },
    async close({ pump, timeoutMs, signal }: SessionCloseOptions): Promise<SessionCloseResult> {
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("invalid timeoutMs");
      if (state.phase === "closed") return "closed";
      if (state.draining) return "pending";
      state.phase = "closing";
      state.draining = true;
      const deadline = performance.now() + timeoutMs;
      try {
        // A callback can request close before its enclosing export
        // has returned the handle that still needs to be attached.
        if (state.active || DISPOSING.has(lib)) await Bun.sleep(0);
        disposeLib(lib);
        while (!finished()) {
          if (!pump || signal?.aborted) return "pending";
          if (performance.now() >= deadline) return "timeout";
          pump();
          // Let native stacks unwind and deferred trampoline cleanup run.
          await Bun.sleep(0);
        }
        state.phase = "closed";
        return "closed";
      } finally {
        state.draining = false;
      }
    },
  };
}

/** The memory-pressure listener: a synchronous GC pass drives the
 * registry finalizers. Captures nothing, so it lives at module scope
 * and `process.off` always receives the exact reference `process.on`
 * got. */
const memoryPressureListener = (level: "warning" | "critical"): void => {
  void level;
  // A synchronous collection runs the registry finalizers: native
  // handles behind unreachable wrappers are released now.
  Bun.gc(true);
};

/**
 * Installs the Bun 1.4 memory-pressure hook: when the OS signals low
 * memory (`process.on("memoryPressure")`), a synchronous GC pass
 * drives the FinalizationRegistry finalizers, releasing native class
 * handles and stream drops EARLY instead of waiting for the next
 * natural collection. Returns the uninstaller. Idempotent to install.
 */
export function installMemoryPressureGC(): () => void {
  if (installed) {
    return () => {};
  }
  installed = true;
  process.on("memoryPressure", memoryPressureListener);
  return () => {
    process.off("memoryPressure", memoryPressureListener);
    installed = false;
  };
}

let installed = false;
