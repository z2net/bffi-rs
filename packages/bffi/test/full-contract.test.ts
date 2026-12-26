import { requirePresent } from "./require-present.ts";
import { expect, test } from "bun:test";
import {
  CompatibilityError,
  parseFullContract,
  sealFullContract,
  verifyFullProbe,
  type FullBody,
  type FullSlot,
} from "../src/codegen/full.ts";
import empty from "./testdata/full-1/empty.json" with { type: "json" };
import mixed from "./testdata/full-1/mixed.json" with { type: "json" };
import objects from "./testdata/full-1/objects.json" with { type: "json" };

const fixtures = [empty, mixed, objects];
const ffiTypes = [
  "u8",
  "u32",
  "i32",
  "u64",
  "i64",
  "f64",
  "ptr",
  "cstring",
] as const satisfies readonly FullSlot["ffi"][];

function isFfiType(value: string): value is (typeof ffiTypes)[number] {
  return ffiTypes.some((type) => type === value);
}

test("full-1 sealed descriptors, probe, index and Bun signatures match the shared fixture", async () => {
  const rust = Bun.file(new URL("../../../crates/bffi/src/full/full-1-abi.json", import.meta.url));
  const ts = Bun.file(new URL("../src/codegen/full-1-abi.json", import.meta.url));
  expect(await rust.text()).toBe(await ts.text());
  for (const fixture of fixtures) {
    const parsed = parseFullContract(fixture.source);
    const sealed = sealFullContract(fixture.body as FullBody);
    expect(sealed.source).toBe(fixture.source);
    expect(parsed).toEqual(sealed);
    expect(parsed.mask).toBe(BigInt(fixture.mask));
    expect(parsed.controls).toEqual(fixture.body.controls);
    expect(parsed.rows.map((r) => [r.row.id, r.classIndex, r.entry])).toEqual(fixture.rows);
    expect(parsed.rows.map((r) => r.index)).toEqual(fixture.rows.map((_, i) => i));
    for (const [suffix, args] of Object.entries(fixture.direct)) {
      if (!args.every(isFfiType)) throw new Error("Invalid FFI argument in " + suffix);
      expect(parsed.operations.find((op) => op.suffix === suffix)?.bun).toEqual({ args, returns: "u32" });
    }
    const probe = Uint8Array.from(fixture.probe.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
    verifyFullProbe(probe, parsed);
    probe[24] = requirePresent(probe[24], "probe mask byte") ^ 4;
    expect(() => verifyFullProbe(probe, parsed)).toThrow("PROBE_MASK");
  }
  expect(parseFullContract(mixed.source).rows[6]?.row.params).toHaveLength(17);
});

function fails(fn: () => unknown, path: string, reason: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CompatibilityError);
    expect((error as CompatibilityError).path).toBe(path);
    expect((error as CompatibilityError).reason).toBe(reason);
    return;
  }
  throw new Error("Expected a CompatibilityError");
}

test("full-1 rejects corruption before library access", () => {
  const cases = [
    [empty.source.replace('"bffi":3', '"bffi":3,"bffi":3'), "$.bffi", "DUPLICATE"],
    [
      empty.source.replace('"buffer_copy_release","buffer_free"', '"buffer_free","buffer_copy_release"'),
      "$.controls[1]",
      "NONCANONICAL_ORDER",
    ],
    ["[".repeat(65) + "]".repeat(65), "$", "STRUCTURE_LIMIT"],
    [empty.source.replace('"bounded",', ""), "$.required[0]", "PROJECTION_MISMATCH"],
    [empty.source.replace('"bffi":3', '"bffi":4'), "$.bffi", "UNSUPPORTED_VERSION"],
    [empty.source.replace('"buffer_free",', ""), "$.controls[1]", "PROJECTION_MISMATCH"],
    [mixed.source.replace('"batch":false,', ""), "$.functions[0].batch", "MISSING_FIELD"],
  ] as const;
  for (const [source, path, reason] of cases) fails(() => parseFullContract(source), path, reason);
  const body = structuredClone(mixed.body) as FullBody;
  const named = body.types.find((t) => t.id === "Nested");
  if (named?.kind !== "record") throw new Error("Missing recursive fixture");
  const field = requirePresent(named.fields[0], "Nested field");
  field.type = { kind: "ref", id: "Nested" };
  fails(() => sealFullContract(body), "$.types[1].fields[0].type.id", "INLINE_CYCLE");
  const task = body.functions.find((f) => f.id === "task");
  if (task?.result.kind !== "map" || task.result.value.kind !== "tuple")
    throw new Error("Missing tuple fixture");
  field.type = { kind: "seq", item: { kind: "ref", id: "Nested" } };
  task.result.value.items.reverse();
  expect(sealFullContract(body).contract.contractHash).not.toBe(
    parseFullContract(mixed.source).contract.contractHash,
  );
  const pooled = structuredClone(objects.body) as FullBody;
  requirePresent(pooled.classes[1], "pooled class").ownership = "shared";
  fails(() => sealFullContract(pooled), "$.classes[1].pool", "POOL_CLASS_CONTEXT");
  const handle = structuredClone(objects.body) as FullBody;
  requirePresent(handle.functions[0], "handle function").route = "direct";
  fails(() => sealFullContract(handle), "$.functions[0].route", "ROUTE_CONTEXT");
});
