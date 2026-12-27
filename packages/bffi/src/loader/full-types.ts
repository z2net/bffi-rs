import type { Contract, FullContract, FastContract } from "../codegen/full.ts";
import type { FullCallbackTicket } from "../runtime/full-callbacks.ts";
import type { FullDestination, FullHandoff } from "../runtime/full-classes.ts";
import type { openFullSession, Task } from "../runtime/full-delivery.ts";
import type { fullValueTypes } from "../runtime/full-value.ts";

export type { FullCallbackTicket as CallbackTicket, FullDestination, FullHandoff, Task };

export interface Duration {
  secs: bigint;
  nanos: number;
}

export interface WeakHandle<T> {
  upgrade(): T | null;
  release(): void;
  [Symbol.dispose](): void;
}

export type BatchResult<T> = { ok: true; value: T } | { ok: false; error: Error };
export type StructuralValue =
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | readonly StructuralValue[]
  | { fields: readonly StructuralValue[] };

type Scalars = {
  bool: boolean;
  i8: number;
  i16: number;
  i32: number;
  i64: bigint;
  u8: number;
  u16: number;
  u32: number;
  u64: bigint;
  f32: number;
  f64: number;
};
type FixedArrays = {
  i8: Int8Array;
  i16: Int16Array;
  i32: Int32Array;
  i64: BigInt64Array;
  u8: Uint8Array;
  u16: Uint16Array;
  u32: Uint32Array;
  u64: BigUint64Array;
  f32: Float32Array;
  f64: Float64Array;
};
type Factory = keyof typeof fullValueTypes;
type Class = Contract["classes"][number];
type Callback = Contract["callbacks"][number];
type Field = { readonly name: string; readonly type: unknown };
type Call = { readonly params: readonly Field[]; readonly result: unknown };

type Fields<F extends readonly Field[], C extends Contract> = {
  [P in F[number] as P["type"] extends { kind: "option" } ? never : P["name"]]: Value<P["type"], C>;
} & {
  [P in F[number] as P["type"] extends { kind: "option" } ? P["name"] : never]?: Value<P["type"], C>;
};
type Variants<V, C extends Contract> = V extends {
  name: infer N;
  fields: infer F extends readonly Field[];
}
  ? { kind: N } & Fields<F, C>
  : never;
type EnumValue<
  V extends { readonly name: string; readonly fields: readonly Field[] },
  C extends Contract,
> = V["fields"] extends readonly [] ? V["name"] : Variants<V, C>;
type DeclarationValue<D, C extends Contract> = D extends {
  kind: "enum";
  variants: readonly (infer V extends { name: string; fields: readonly Field[] })[];
}
  ? EnumValue<V, C>
  : D extends { kind: "record"; fields: infer F extends readonly Field[] }
    ? Fields<F, C>
    : never;

type Fixed<I, N, C extends Contract> = (I extends {
  kind: "scalar";
  repr: infer R extends keyof FixedArrays;
}
  ? FixedArrays[R]
  : readonly Value<I, C>[]) & { readonly length: N };
// Keep open descriptor arrays lazy when checking a generic rest parameter.
// Sealed tuples retain each literal position, including nested tuples.
interface TupleArray<I, C extends Contract> extends ReadonlyArray<Value<I, C>> {}
type Tuple<P extends readonly unknown[], C extends Contract> = number extends P["length"]
  ? TupleArray<P[number], C>
  : { readonly [K in keyof P]: Value<P[K], C> };
type Ticket<R extends Callback> = R extends Callback ? FullCallbackTicket<R["id"], R["callKind"]> : never;
type Value<D, C extends Contract> = D extends { kind: "scalar"; repr: infer R extends keyof Scalars }
  ? Scalars[R]
  : D extends { kind: "nonzero"; repr: infer R extends string }
    ? ReturnType<(typeof fullValueTypes)[Extract<`nonZero${Uppercase<R>}`, Factory>]>
    : D extends { kind: "utf8" }
      ? string
      : D extends { kind: "bytes" }
        ? Uint8Array
        : D extends { kind: "unit" }
          ? void
          : D extends { kind: "duration" }
            ? Duration
            : D extends { kind: "wire" }
              ? StructuralValue
              : D extends { kind: "ref"; id: infer I }
                ? DeclarationValue<Extract<C["types"][number], { id: I }>, C>
                : D extends { kind: "option"; item: infer I }
                  ? Value<I, C> | null
                  : D extends { kind: "seq"; item: infer I }
                    ? Value<I, C>[]
                    : D extends { kind: "fixed"; item: infer I; n: infer N }
                      ? Fixed<I, N, C>
                      : D extends { kind: "tuple"; items: infer P extends readonly unknown[] }
                        ? Tuple<P, C>
                        : D extends { kind: "map"; key: infer K; value: infer V }
                          ? Map<Value<K, C>, Value<V, C>>
                          : D extends { kind: "set"; item: infer I }
                            ? Set<Value<I, C>>
                            : D extends { kind: "handle"; resource: "callback"; targetId: infer I }
                              ? Ticket<Extract<C["callbacks"][number], { id: I }>>
                              : never;

type Types<C extends Contract> = {
  readonly [D in C["types"][number] as D["kind"] extends "error" ? never : D["name"]]: DeclarationValue<D, C>;
};
type Args<P extends readonly Field[], C extends Contract> = {
  readonly [K in keyof P]: Value<P[K]["type"], C>;
};
type FfiResult<F extends Call, C extends Contract> = F extends { mode: "task" }
  ? Task<Value<F["result"], C>>
  : F extends { mode: "iter" }
    ? IterableIterator<Value<F["result"], C>>
    : F extends { mode: "pull" | "push" }
      ? AsyncIterableIterator<Value<F["result"], C>>
      : Value<F["result"], C>;
type Fn<F extends Call, C extends Contract> = (...args: Args<F["params"], C>) => FfiResult<F, C>;

declare const instanceBrand: unique symbol;
type Handoff<K extends Class> = FullHandoff & { readonly classId: K["id"] };
type Instance<K extends Class, C extends Contract> = {
  readonly [instanceBrand]: readonly [C["moduleId"], K["id"]];
  release(): void;
  [Symbol.dispose](): void;
} & {
  readonly [F in K["methods"][number] as F["name"]]: Fn<F, C>;
} & {
  readonly [F in K["getters"][number] as F["name"]]: FfiResult<F, C>;
} & (K extends { clone: true } ? { clone(): Instance<K, C> } : unknown) &
  (K extends { ownership: "shared" }
    ? {
        retain(): Instance<K, C>;
        shareTo(destination: FullDestination): Handoff<K>;
        transferTo(destination: FullDestination): Handoff<K>;
        downgrade(): WeakHandle<Instance<K, C>>;
      }
    : unknown) &
  (K extends { flavor: "callable" } ? Fn<Extract<K["methods"][number], { name: "invoke" }>, C> : unknown);

type Constructor<K extends Class, C extends Contract> = {
  new (...args: Args<K["constructor"]["params"], C>): Instance<K, C>;
  (...args: Args<K["constructor"]["params"], C>): Instance<K, C>;
};
type Js<C extends Contract> = Extract<C["callbacks"][number], { direction: "js" }>;
type Native<C extends Contract> = Extract<C["callbacks"][number], { direction: "native" }>;
type CallbackName<R extends Callback> = R["name"] | R["id"];
type Named<R extends Callback, N> = R extends Callback ? (N extends CallbackName<R> ? R : never) : never;
type CallbackArgs<R extends Callback, C extends Contract> = R extends Callback ? Args<R["params"], C> : never;

type Callbacks<C extends Contract> = {
  bind<N extends CallbackName<Js<C>>>(name: N, body: Fn<Named<Js<C>, N>, C>): Ticket<Named<Js<C>, N>>;
  nativeTicket<N extends CallbackName<Native<C>>>(name: N, raw: bigint): Ticket<Named<Native<C>, N>>;
  invoke<T extends Ticket<Native<C>>>(
    ticket: T,
    ...args: CallbackArgs<NativeRow<C, T>, C>
  ): Value<NativeRow<C, T>["result"], C>;
  revoke(ticket: Ticket<C["callbacks"][number]>): void;
};
type NativeRow<C extends Contract, T> =
  T extends FullCallbackTicket<infer I, string> ? Extract<Native<C>, { id: I }> : never;

type Session = ReturnType<typeof openFullSession>;
type Shared<C extends Contract> = Extract<C["classes"][number], { ownership: "shared" }>;
type Members<C extends Contract> = {
  readonly [F in C["functions"][number] as F["name"]]: Fn<F, C>;
} & {
  readonly [K in C["classes"][number] as K["pool"] extends null ? K["name"] : never]: Constructor<K, C>;
};
type Pools<C extends Contract> = {
  readonly [K in C["classes"][number] as K["pool"] extends null ? never : K["name"]]: {
    acquire(): Instance<K, C>;
  };
};
type Batch<C extends Contract> = {
  readonly [F in C["functions"][number] as F["batch"] extends true ? F["name"] : never]: (
    rows: readonly Args<F["params"], C>[],
  ) => BatchResult<FfiResult<F, C>>[];
};

type Owner = Pick<
  Session,
  "pump" | "close" | "state" | "destination" | "registry" | "activity" | typeof Symbol.dispose
> & {
  dispose(): void;
  ownerStats: Session["snapshot"];
  readonly types: typeof fullValueTypes;
};
type DynamicMembers = { readonly [name: string]: unknown };
type DynamicCallbacks = Pick<Session["callbacks"], "bind" | "nativeTicket" | "invoke"> & {
  revoke(ticket: FullCallbackTicket): void;
};
type Dynamic<C extends Contract> = Owner &
  DynamicMembers & {
    readonly contract: C;
    readonly pools: Session["pools"];
    readonly batch: Readonly<Record<string, (rows: readonly unknown[]) => unknown>>;
    readonly callbacks: DynamicCallbacks;
    claim: Session["claim"];
    revokeExport: Session["revokeExport"];
  };

/** Public types are selected by sealed rows and never by capability bits alone. */
type Api<C extends Contract> = string extends C["moduleId"]
  ? Dynamic<C>
  : Owner &
      Members<C> & {
        readonly contract: C;
        readonly pools: Pools<C>;
        readonly batch: Batch<C>;
        readonly callbacks: Callbacks<C>;
        claim<H extends Handoff<Shared<C>>>(
          handoff: H,
        ): Instance<Extract<Shared<C>, { id: H["classId"] }>, C>;
        revokeExport(handoff: Handoff<Shared<C>>): void;
      };

export type FullTypes<C extends FullContract> = Types<C>;
export type FastTypes<C extends FastContract> = Types<C>;
export type FullApi<C extends FullContract> = Api<C>;
export type FastApi<C extends FastContract> = Api<C>;
export type DynamicFullApi = Dynamic<FullContract>;
export type DynamicFastApi = Dynamic<FastContract>;
