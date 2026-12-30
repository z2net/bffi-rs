import { test, expect, spyOn } from "bun:test";
import * as ffi from "bun:ffi";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "#bffi";
import { sealContractV2, parseContractV2, validateContractV2 } from "#bffi/codegen/schema-v2.ts";
import { inspectV2 } from "#bffi/inspect/v2.ts";

const body = await Bun.file(
  join(import.meta.dir, "../../../crates/bffi/tests/loader_json/v2-body.json"),
).text();
const artifact = sealContractV2(body);

test("Rust golden body, independent SHA-256 vector and explicit opt-in", () => {
  const manifest = parseContractV2(artifact);
  expect(manifest.contractHash).toBe(
    "sha256:a25a99cde40b6f91a1b24bb6fcbb149da83ce084f2ac63befcb525e9bcf2f9f9",
  );
  expect(manifest.functions.find((f) => f.id === "items")?.result.type).toEqual({
    kind: "scalar",
    repr: "i16",
  });
  expect(validateContractV2({ ...manifest, types: manifest.types.toReversed() })).toEqual(manifest);
  expect(() => sealContractV2('{"bffi":1}')).toThrow();
  expect(() => parseContractV2(artifact.replace('"bffi":2', '"bffi":2,"bffi":2'))).toThrow("canonical");
  expect(() => validateContractV2({ ...manifest, functions: [] })).toThrow("$.contractHash");
});

const invalid = (from: string, to: string, reason: string) => {
  const changed = artifact.replace(from, to);
  expect(changed).not.toBe(artifact);
  expect(() => parseContractV2(changed)).toThrow(reason);
};

test("semantic errors precede digest mismatch", () => {
  invalid('"repr":"f32"', '"repr":"i128"', "$.types[2].fields[2].type.item.item.repr");
  invalid('"id":"Sample","kind":"ref"', '"id":"Missing","kind":"ref"', "unknown record or enum");
  invalid(
    '{"item":{"id":"Sample","kind":"ref"},"kind":"seq"}',
    '{"id":"Sample","kind":"ref"}',
    "recursive inline",
  );
  invalid('"classId":"counter"', '"classId":"other"', ".resource.classId");
  invalid('"abi":"u64"', '"abi":"i64"', ".params[0].abi");
  invalid('"out":"handle"', '"out":"u64"', ".result.out");
  invalid('"copy-before-return"', '"value"', ".access");
  invalid('"code":4097', '"code":1', ".code");
  invalid('"kind":"task"', '"kind":"buffer"', ".resource.kind");
  invalid('"sourceAbiVersion":1', '"sourceAbiVersion":2', "sourceAbiVersion");
  invalid('"profile":', '"library":"example","profile":', "unknown field");
});

test("local static comparison catches width changes without loading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "contract-v2-"));
  const old = join(dir, "old.json"),
    next = join(dir, "next.json");
  const open = spyOn(ffi, "dlopen");
  const spawn = spyOn(Bun, "spawn");
  try {
    await Bun.write(old, artifact);
    await Bun.write(next, sealContractV2(body.replace('"repr":"f32"', '"repr":"f64"')));
    const report = await inspectV2(old, { compare: next });
    expect(report.loadable).toBe(false);
    expect(report.libraryCheck).toBe("unchecked");
    expect(report.comparison?.changes).toEqual([
      {
        path: "$.types[Sample].fields[2].type.item.item.repr",
        kind: "modified",
        before: "f32",
        after: "f64",
      },
    ]);
    await expect(
      inspectV2(old, { library: "local.so" } as unknown as Parameters<typeof inspectV2>[1]),
    ).rejects.toThrow("not loadable");
    await expect(inspect(old, { library: "local.so" })).rejects.toThrow("schema");
    expect(open).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
    spawn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
