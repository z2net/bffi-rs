// SPDX-License-Identifier: MIT
// Compile-only checks for the literal descriptors emitted by v1 codegen.
import type {
  CallbackTicket,
  Duration,
  FullApi,
  FullContract,
  FullTypes,
  ModuleJson,
  Task,
  TsOf,
  WeakHandle,
} from "#bffi";

export const schema = {
  bffi: 1,
  module: "enums",
  functions: [],
  classes: [],
  records: [{ name: "Sample", docs: [], fields: [{ name: "id", docs: [], ts: "bigint" }] }],
  enums: [
    {
      name: "Axis",
      docs: [],
      variants: [
        { name: "Horizontal", docs: ["X"] },
        { name: "Vertical", docs: [] },
      ],
    },
    { name: "Empty", docs: [], variants: [{ name: "Unit", docs: [], fields: [] }] },
    {
      name: "Data",
      docs: [],
      variants: [{ name: "Ok", docs: [], fields: [{ name: "_0", docs: [], ts: "string" }] }],
    },
    {
      name: "Mixed",
      docs: [],
      variants: [
        { name: "Missing", docs: [] },
        {
          name: "Point",
          docs: [],
          fields: [
            { name: "axis", docs: [], ts: "Axis" },
            { name: "value", docs: [], ts: "bigint" },
          ],
        },
        { name: "Reset", docs: [], fields: [] },
      ],
    },
  ],
} as const satisfies ModuleJson;

type Same<A, B> = [A, B] extends [B, A] ? true : false;
type Assert<T extends true> = T;
type Axis = "Horizontal" | "Vertical";
type Point = { kind: "Point"; axis: Axis; value: bigint };
type Sample = { id: bigint };

export type EnumChecks = [
  Assert<Same<TsOf<"Axis", typeof schema>, Axis>>,
  Assert<Same<TsOf<"Empty", typeof schema>, "Unit">>,
  Assert<Same<TsOf<"Data", typeof schema>, { kind: "Ok"; _0: string }>>,
  Assert<Same<TsOf<"Mixed", typeof schema>, Point | { kind: "Missing" } | { kind: "Reset" }>>,
];

export type SequenceChecks = [
  Assert<Same<TsOf<"Sample[] | null", typeof schema>, Sample[] | null>>,
  Assert<Same<TsOf<"Promise<Sample[]>", typeof schema>, Promise<Sample[]>>>,
  Assert<Same<TsOf<"Promise<Sample[] | null>", typeof schema>, Promise<Sample[] | null>>>,
  Assert<Same<TsOf<"Promise<Axis[] | null>", typeof schema>, Promise<Axis[] | null>>>,
  Assert<Same<TsOf<"Promise<Unknown[]>", typeof schema>, "Promise<Unknown[]>">>,
];

// A sealed generated module uses the same mapped types as a literal IR.

const scalar = { kind: "scalar", repr: "u32" } as const;
const unit = { kind: "unit" } as const;
const base = {
  params: [],
  failure: null,
  itemFailure: null,
  mode: "sync",
  receiver: "none",
  resource: "buffer",
  route: "frame",
  batch: false,
} as const;
const box = {
  getters: [],
  methods: [],
  release: "release",
  ownership: "local",
  clone: false,
  pool: null,
  flavor: "instance",
} as const;
const pair = { kind: "tuple", items: [scalar, { kind: "tuple", items: [{ kind: "utf8" }] }] } as const;
const descriptor = {
  bffi: 3,
  abiVersion: 2,
  wireVersion: 3,
  errorVersion: 2,
  profile: "full-1",
  module: "test",
  moduleId: "test",
  contractHash: "type-only",
  required: [],
  controls: [],
  types: [
    {
      id: "State",
      name: "State",
      kind: "enum",
      variants: [
        { id: "Empty", name: "Empty", fields: [] },
        { id: "Ready", name: "Ready", fields: [{ id: "_0", name: "_0", type: scalar }] },
      ],
    },
  ],
  functions: [
    {
      ...base,
      id: "iter",
      name: "iter",
      mode: "iter",
      resource: "stream",
      result: { kind: "ref", id: "State" },
    },
    {
      ...base,
      id: "task",
      name: "task",
      mode: "task",
      resource: "task",
      result: { kind: "scalar", repr: "u64" },
    },
    { ...base, id: "push", name: "push", mode: "push", resource: "stream", result: { kind: "duration" } },
    {
      ...base,
      id: "checked",
      name: "checked",
      batch: true,
      params: [{ id: "n", name: "n", type: scalar, access: "value" }],
      result: scalar,
    },
    {
      ...base,
      id: "data",
      name: "data",
      result: {
        kind: "tuple",
        items: [
          { kind: "fixed", item: scalar, n: 3 },
          {
            kind: "map",
            key: { kind: "utf8" },
            value: { kind: "set", item: { kind: "nonzero", repr: "u64" } },
          },
        ],
      },
    },
  ],
  classes: [
    {
      ...box,
      id: "Draft",
      name: "Draft",
      constructor: {
        ...base,
        id: "constructor",
        name: "constructor",
        resource: "instance",
        result: { kind: "handle", resource: "instance", targetId: "Draft" },
      },
      methods: [{ ...base, id: "finish", name: "finish", receiver: "box", result: { kind: "bytes" } }],
    },
    {
      ...box,
      id: "Decoder",
      name: "Decoder",
      pool: { capacity: 2, maxBytes: 64 },
      constructor: {
        ...base,
        id: "constructor",
        name: "constructor",
        resource: "instance",
        result: { kind: "handle", resource: "instance", targetId: "Decoder" },
      },
    },
    {
      ...box,
      id: "Shared",
      name: "Shared",
      ownership: "shared",
      clone: true,
      constructor: {
        ...base,
        id: "constructor",
        name: "constructor",
        resource: "instance",
        params: [{ id: "pair", name: "pair", type: pair, access: "value" }],
        result: { kind: "handle", resource: "instance", targetId: "Shared" },
      },
    },
  ],
  callbacks: [
    { id: "event", name: "onEvent", direction: "js", callKind: "once", result: scalar, params: [] },
    {
      id: "native",
      name: "native",
      direction: "native",
      callKind: "mut",
      result: unit,
      params: [{ id: "n", name: "n", type: scalar, access: "value" }],
    },
  ],
} as const satisfies FullContract;

type Full = FullApi<typeof descriptor>;
type State = FullTypes<typeof descriptor>["State"];
type Shared = ReturnType<Full["Shared"]>;
type NonZeroU64 = ReturnType<Full["types"]["nonZeroU64"]>;
export type FullChecks = [
  Assert<Same<State, { kind: "Empty" } | { kind: "Ready"; _0: number }>>,
  Assert<Same<ReturnType<Full["iter"]>, IterableIterator<State>>>,
  Assert<Same<ReturnType<Full["task"]>, Task<bigint>>>,
  Assert<Same<ReturnType<Full["push"]>, AsyncIterableIterator<Duration>>>,
  Assert<
    Same<
      ReturnType<Full["data"]>,
      readonly [Uint32Array & { readonly length: 3 }, Map<string, Set<NonZeroU64>>]
    >
  >,
  Assert<Same<ReturnType<Shared["downgrade"]>, WeakHandle<Shared>>>,
];

export function negativeFullCases(api: Full) {
  const event: CallbackTicket<"event", "once"> = api.callbacks.bind("onEvent", () => 1);
  const native = api.callbacks.nativeTicket("native", 1n);
  api.callbacks.invoke(native, 1);
  api.callbacks.revoke(event);
  api.batch.checked([[2], [1]]);
  api.Draft().finish();
  api
    .Shared([1, ["ok"]])
    .clone()
    .retain();
  void new api.Shared([1, ["ok"]]);
  // @ts-expect-error The nested tuple contains a string.
  void new api.Shared([1, [2]]);
  // @ts-expect-error The callable constructor also requires the pair.
  api.Shared();
  // @ts-expect-error The native callback requires exactly one argument.
  api.callbacks.invoke(native, 1, 2);
  api.pools.Decoder.acquire().release();
  // @ts-expect-error A pooled class has no public constructor.
  void new api.Decoder();
  // @ts-expect-error A local class has no retain.
  api.Draft().retain();
  // @ts-expect-error Clone requires an explicit class declaration.
  api.Draft().clone();
  // @ts-expect-error A method does not expose a raw receiver slot.
  api.Draft().finish(1n);
  // @ts-expect-error Only the native callback direction can be invoked here.
  api.callbacks.invoke(event);
  // @ts-expect-error Wire U32 is a number even inside a native callback call.
  api.callbacks.invoke(native, 1n);
  // @ts-expect-error Factory returns a branded bigint.
  const bad: NonZeroU64 = 1n;
  return bad;
}
