// SPDX-License-Identifier: MIT
// Compile-only checks for the literal descriptors emitted by v1 codegen.
import type { ModuleJson, TsOf } from "#bffi";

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
