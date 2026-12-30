import type { FullProjection } from "../codegen/full.ts";
import { fullScalar, type fullValueCodec } from "./full-value.ts";
import {
  fullStatusError,
  fullTransportError,
  type FullPointer,
  type FullSlot,
  type makeFullSync,
} from "./full-sync.ts";

type Row = FullProjection["callbacks"][number];
type Signature = NonNullable<Row["trampoline"]>;
type Sync = ReturnType<typeof makeFullSync>;
type Codec = ReturnType<typeof fullValueCodec>;
type CallbackBody = (...args: (string | number | bigint | boolean)[]) => unknown;

declare const callbackBrand: unique symbol;
export interface FullCallbackTicket<Id extends string = string, Kind extends string = string> {
  readonly [callbackBrand]: { readonly id: Id; readonly kind: Kind };
  revoke(): void;
  [Symbol.dispose](): void;
}

export interface FullCallbackTransport {
  bind?(owner: bigint, index: number, trampoline: bigint, out: FullSlot, err: FullSlot): number;
  invoke(owner: bigint, ticket: bigint, p: FullPointer, len: bigint, out: FullSlot, err: FullSlot): number;
  revoke(owner: bigint, ticket: bigint, err: FullSlot): number;
  fail?(owner: bigint, ticket: bigint, p: FullPointer, len: bigint): number;
  trampoline?(signature: Signature, callback: (...args: unknown[]) => unknown): FullCallbackTrampoline;
  cstring?(value: unknown): string;
}
export interface FullCallbackTrampoline {
  readonly pointer: bigint;
  close(): void;
}

type Registration = { row: Row; raw: bigint; trampoline?: FullCallbackTrampoline; live: boolean };
const stage = "callback.invoke";
const utf8 = new TextEncoder();

export function fullCallbackState() {
  const tickets = new WeakMap<object, Registration>();
  return {
    tickets,
    validate(ticket: unknown, target: string, path: string) {
      const entry = typeof ticket === "object" && ticket !== null ? tickets.get(ticket) : undefined;
      if (!entry?.live || entry.row.callback.direction !== "js" || entry.row.callback.id !== target)
        throw new TypeError(path + " requires a live callback ticket of " + target);
      return entry.raw;
    },
  };
}

export function fullCallbacks(
  rows: readonly Row[],
  native: FullCallbackTransport | undefined,
  owner: bigint,
  sync: Sync,
  codec: Codec,
  pointer: (bytes: Uint8Array) => FullPointer,
  run: <T>(work: () => T) => T,
  defer: (trampoline: FullCallbackTrampoline) => void,
  quarantine: (trampoline: FullCallbackTrampoline) => void,
  state: ReturnType<typeof fullCallbackState>,
  limit: number,
) {
  const registrations = new Map<bigint, Registration>();
  let retiring = 0;
  function controls(): FullCallbackTransport {
    if (!native) throw new TypeError("missing full-1 callback controls");
    return native;
  }
  function record(ticket: FullCallbackTicket) {
    const registration = state.tickets.get(ticket);
    if (!registration?.live) throw fullStatusError(4, stage);
    return registration;
  }
  function retire(registration: Registration) {
    if (!registration.live) return;
    registration.live = false;
    registrations.delete(registration.raw);
    if (registration.trampoline) {
      const trampoline = registration.trampoline;
      retiring++;
      defer({
        pointer: trampoline.pointer,
        close() {
          try {
            trampoline.close();
          } finally {
            retiring--;
          }
        },
      });
    }
  }
  function revoke(registration: Registration) {
    if (!registration.live) return;
    run(() => {
      try {
        sync.control(stage, (_out, err) => controls().revoke(owner, registration.raw, err));
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 4) {
          retire(registration);
        } else if (
          typeof error === "object" &&
          error !== null &&
          "outcomeUnknown" in error &&
          error.outcomeUnknown
        ) {
          registration.live = false;
          registrations.delete(registration.raw);
          if (registration.trampoline) quarantine(registration.trampoline);
          throw error;
        } else throw error;
      }
      retire(registration);
    });
  }
  function wrap(registration: Registration): FullCallbackTicket {
    registrations.set(registration.raw, registration);
    const drop = () => revoke(registration);
    const ticket = Object.freeze({ revoke: drop, [Symbol.dispose]: drop });
    state.tickets.set(ticket, registration);
    return ticket as FullCallbackTicket;
  }
  function lookup(name: string, direction: "js" | "native") {
    const row = rows.find(
      (candidate) =>
        candidate.callback.direction === direction &&
        (candidate.callback.id === name || candidate.callback.name === name),
    );
    if (!row) throw new TypeError("unknown callback " + name);
    return row;
  }

  return {
    bind(name: string, body: CallbackBody): FullCallbackTicket {
      return run(() => {
        if (typeof body !== "function") throw new TypeError("callback handler must be a function");
        if (registrations.size + retiring >= limit) throw fullStatusError(5, stage);
        const row = lookup(name, "js");
        const signature = row.trampoline;
        const { bind, fail, trampoline, cstring } = controls();
        if (!signature || !bind || !fail || !trampoline || !cstring)
          throw new TypeError("missing JS callback channel");
        let entry: Registration | undefined;
        let stringResult: Uint8Array | undefined;
        const wrapped = trampoline(signature, (...raw) => {
          if (!entry?.live) return 0;
          if (row.callback.callKind === "once") retire(entry);
          try {
            const args = raw.map((value, index) => {
              const type = row.callback.params[index]?.type;
              if (type?.kind === "utf8") return cstring(value);
              if (type?.kind !== "scalar") throw new TypeError("unsupported direct callback argument");
              if (type.repr === "bool") return value === 1;
              return fullScalar(type.repr, value, "$.callback.args[" + index + "]") as number | bigint;
            });
            const result = body(...args);
            const type = row.callback.result;
            if (type.kind === "scalar") {
              const scalar = fullScalar(type.repr, result, "$.callback.result");
              return typeof scalar === "boolean" ? Number(scalar) : scalar;
            }
            if (
              type.kind !== "utf8" ||
              typeof result !== "string" ||
              !result.isWellFormed() ||
              result.includes("\0")
            )
              throw new TypeError("invalid callback result");
            if (result.length >= 64 * 1024 * 1024) throw new RangeError("callback result is too long");
            const encoded = utf8.encode(result);
            if (encoded.length >= 64 * 1024 * 1024) throw new RangeError("callback result is too long");
            stringResult = new Uint8Array(encoded.length + 1);
            stringResult.set(encoded);
            return pointer(stringResult);
          } catch (error) {
            let message = "JS callback threw";
            try {
              message = error instanceof Error ? error.message : String(error);
            } catch {}
            const bytes = new Uint8Array(4096);
            const { written = 0 } = utf8.encodeInto(message, bytes);
            const data = bytes.subarray(0, written);
            fail(owner, entry.raw, written ? pointer(data) : null, BigInt(written));
            return signature.result.ffi === "i64" || signature.result.ffi === "u64" ? 0n : 0;
          }
        });
        try {
          const result = sync.control(stage, (out, err) => bind(owner, row.index, wrapped.pointer, out, err));
          if (result.kind !== "value" || result.value === 0n)
            throw fullTransportError(stage, "missing callback ticket", true);
          entry = {
            row,
            raw: result.value,
            trampoline: {
              pointer: wrapped.pointer,
              close() {
                wrapped.close();
                stringResult = undefined;
              },
            },
            live: true,
          };
          return wrap(entry);
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "outcomeUnknown" in error &&
            error.outcomeUnknown
          )
            quarantine(wrapped);
          else wrapped.close();
          throw error;
        }
      });
    },
    /** Adapt a ticket returned by an explicitly declared native registration. */
    nativeTicket(name: string, raw: bigint): FullCallbackTicket {
      return run(() => {
        if (typeof raw !== "bigint" || raw <= 0n || raw > 0xffffffffffffffffn)
          throw new TypeError("invalid native callback ticket");
        const row = lookup(name, "native");
        if (raw >> 48n !== BigInt(row.index + 1) || registrations.has(raw)) throw fullStatusError(4, stage);
        if (registrations.size + retiring >= limit) throw fullStatusError(5, stage);
        return wrap({ row, raw, live: true });
      });
    },
    invoke(ticket: FullCallbackTicket, ...args: readonly unknown[]) {
      return run(() => {
        const entry = record(ticket);
        if (entry.row.callback.direction !== "native") throw new TypeError("expected a native callback");
        return sync.callbackFrame(entry.row.callback.params, args, (frame) => {
          try {
            const result = sync.control(
              stage,
              (out, err) =>
                controls().invoke(owner, entry.raw, pointer(frame), BigInt(frame.length), out, err),
              { buffer: true, failure: { kind: "converted" } },
            );
            if (result.kind !== "buffer") throw fullTransportError(stage, "missing callback result", true);
            if (entry.row.callback.callKind === "once") retire(entry);
            return codec.decode(entry.row.callback.result, result.bytes);
          } catch (error) {
            if (
              typeof error === "object" &&
              error !== null &&
              (("code" in error && error.code === 4) ||
                (entry.row.callback.callKind === "once" &&
                  (("category" in error && error.category === "converted") ||
                    ("code" in error && error.code === 2))))
            )
              retire(entry);
            throw error;
          }
        });
      });
    },
    revoke(ticket: FullCallbackTicket) {
      const registration = state.tickets.get(ticket);
      if (!registration) throw fullStatusError(4, stage);
      revoke(registration);
    },
    get registeredHandlers() {
      return registrations.size;
    },
    retire() {
      for (const registration of registrations.values()) retire(registration);
    },
  };
}
