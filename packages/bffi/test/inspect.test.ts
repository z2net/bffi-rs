import { afterAll, expect, spyOn, test } from "bun:test";
import * as ffi from "bun:ffi";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, buildDeclarations, renderModule } from "#bffi";

const dir = mkdtempSync(join(tmpdir(), "bffi-inspect-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fn = {
  name: "get",
  export: "bffi_get",
  docs: [],
  params: [{ name: "id", ts: "bigint | null", abi: "opt_u64" }],
  ret: { ts: "Promise<Item>", abi: "task" },
  out: "handle",
};
const schema = {
  bffi: 1,
  module: "test",
  functions: [fn],
  classes: [],
  records: [{ name: "Item", docs: [], fields: [{ name: "color", ts: "Color", docs: [] }] }],
  enums: [{ name: "Color", docs: [], variants: [{ name: "Red", docs: [] }] }],
};

async function file(name: string, value: unknown) {
  const path = join(dir, name);
  await Bun.write(path, JSON.stringify(value));
  return path;
}

test("static inspection ignores extra paths, does not build, write or load", async () => {
  const path = await file("legacy.json", { ...schema, library: "never.so" });
  const malformed = join(dir, "broken.json");
  await Bun.write(malformed, "{");
  const missing = await file("missing.json", { ...schema, functions: undefined });
  const unsupported = await file("version.json", { ...schema, bffi: 2 });
  const nested = structuredClone(schema);
  nested.records[0]?.fields.splice(0, 1, { name: "color", ts: "Missing[]", docs: [] });
  const badType = await file("nested.json", nested);
  const entries = readdirSync(dir);
  const write = spyOn(Bun, "write");
  const open = spyOn(ffi, "dlopen");
  const spawn = spyOn(Bun, "spawn");
  const sync = spyOn(Bun, "spawnSync");
  try {
    const report = await inspect(path);
    expect(report.expected).toEqual({ abiVersion: 1, exportsHash: null });
    expect(report.features).toEqual({ async: true, runtime: true, stream: false, callbacks: false });
    expect(report.libraryCheck).toBe("unchecked");
    expect(report.rustSignatures).toBeNull();
    expect(report.declarations.bffi_get?.args).toEqual(["u64", "u8", "pointer"]);
    expect(report.manifest.records).toEqual(schema.records);
    expect(report.manifest.enums).toEqual(schema.enums);
    expect(report.manifest).not.toHaveProperty("library");
    for (const [input, stage] of [
      [malformed, "parse"],
      [missing, "missing-field"],
      [unsupported, "schema-version"],
      [join(dir, "absent.json"), "read"],
    ] as const) {
      await expect(inspect(input)).rejects.toMatchObject({ stage, path: input });
    }
    const issue = "$.records[0].fields[0].ts: unknown wire type";
    expect(() => renderModule(nested)).toThrow(issue);
    await expect(inspect(badType)).rejects.toThrow(issue);
    await expect(inspect(path, { compare: badType, library: "never.so" })).rejects.toMatchObject({
      stage: "abi",
      path: badType,
    });
    expect(write).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual(entries);
  } finally {
    write.mockRestore();
    open.mockRestore();
    spawn.mockRestore();
    sync.mockRestore();
  }
});

test("validates both manifests before touching the supplied binary", async () => {
  const path = await file("valid.json", schema);
  for (const bad of [
    { ...schema, bffi: 2 },
    { ...schema, exportsHash: "18446744073709551616" },
    { ...schema, functions: [{ ...fn, out: "u32" }] },
    { ...schema, functions: [fn, fn] },
  ]) {
    const compare = await file("bad.json", bad);
    await expect(inspect(path, { compare, library: "missing.so" })).rejects.toThrow(
      /schema|exportsHash|out|duplicate/,
    );
  }
  const compare = await file("changed.json", { ...schema, functions: [{ ...fn, params: [] }] });
  expect((await inspect(path, { compare })).comparison?.changes.join("\n")).toContain(
    '$.exports["bffi_get"].params[0]',
  );
  const reordered = await file("reordered.json", Object.fromEntries(Object.entries(schema).toReversed()));
  expect((await inspect(path, { compare: reordered })).comparison?.equal).toBeTrue();
});

test("mixed descriptor keeps payload, TS nullability, receiver, out and loader groups", async () => {
  const stream = {
    ...fn,
    name: "watch",
    export: "watch",
    ret: { abi: "stream", ts: "AsyncIterableIterator<Item>" },
  };
  const cls = {
    name: "Store",
    docs: [],
    release: "release",
    constructor: { ...fn, export: "create", name: "constructor", ret: { abi: "handle", ts: "bigint" } },
    fields: [{ name: "count", docs: [], export: "count", ts: "number", out: "u32" }],
    methods: [stream],
  };
  const payload = { name: "RGB", docs: [], fields: [{ name: "red", docs: [], ts: "number" }] };
  const path = await file("mixed.json", {
    ...schema,
    classes: [cls],
    enums: [{ name: "Color", docs: [], variants: [payload] }],
  });
  const report = await inspect(path);
  expect(report.manifest.enums[0]?.variants).toEqual([payload]);
  expect(report.manifest.functions[0]?.params[0]?.ts).toBe("bigint | null");
  expect(report.features).toMatchObject({ async: true, stream: true });
  expect(report.declarations).toEqual(buildDeclarations(report.manifest, report.features));
  expect(report.declarations.watch?.args).toEqual(["u64", "u64", "u8", "pointer"]);
  expect(report.rustSignatures).toBeNull();
});

test("stable export identities, ABI, docs and positional record changes are classified separately", async () => {
  const extra = (name: string) => ({ ...fn, name, export: name });
  const old = await file("old.json", { ...schema, functions: [extra("gone"), fn, extra("note")] });
  const compare = await file("new.json", {
    ...schema,
    functions: [
      extra("added"),
      { ...fn, params: [{ ...fn.params[0], abi: "opt_i64" }] },
      { ...extra("note"), docs: ["new"] },
    ],
    records: [{ ...schema.records[0], fields: [{ name: "shade", docs: [], ts: "Color" }] }],
  });
  const diff = (await inspect(old, { compare })).comparison;
  expect(diff?.equal).toBeFalse();
  expect(diff?.structuredChanges.map((c) => [c.path, c.kind, c.classification, c.before, c.after])).toEqual([
    ['$.exports["added"]', "added", "added", null, expect.objectContaining({ export: "added" })],
    ['$.exports["bffi_get"].c.args[0]', "modified", "potentially-breaking", "u64", "i64"],
    ['$.exports["bffi_get"].params[0].abi', "modified", "potentially-breaking", "opt_u64", "opt_i64"],
    [
      '$.exports["gone"]',
      "removed",
      "potentially-breaking",
      expect.objectContaining({ export: "gone" }),
      null,
    ],
    ['$.exports["note"].docs[0]', "added", "metadata-only", null, "new"],
    ['$.records["Item"].fields[0].name', "modified", "unknown", "color", "shade"],
  ]);
  const reorder = await file("order.json", { ...schema, functions: [fn, extra("note"), extra("gone")] });
  expect((await inspect(old, { compare: reorder })).comparison?.structuredChanges.map((c) => c.path)).toEqual(
    ["$.order.exports"],
  );
});

test("full-1 inspection validates both inputs and reports positional and stable-ID changes without FFI", async () => {
  const { inspectContract } = await import("#bffi");
  const { sealFullContract, parseFullContract } = await import("../src/codegen/full.ts");
  const { fullSource, mockFullImage } = await import("./testdata/full-open.mock.ts");
  const path = join(dir, "full.json");
  const changed = join(dir, "changed-full.json");
  const parsed = parseFullContract(fullSource);
  const body: import("../src/codegen/full.ts").FullBody = JSON.parse(parsed.canonicalBody);
  const task = body.functions.find((row) => row.id === "task");
  if (task?.result.kind !== "map" || task.result.value.kind !== "tuple") throw new Error("fixture changed");
  task.result.value.items.reverse();
  await Bun.write(path, fullSource);
  const sealed = sealFullContract(body);
  await Bun.write(changed, sealed.source);
  const mock = mockFullImage();
  const open = spyOn(ffi, "dlopen").mockImplementation(mock.dlopen as never);
  try {
    const report = await inspectContract(path, { compare: changed });
    expect(report.verification).toBe("unchecked");
    expect(report.manifest.contractHash).toBe(parsed.contract.contractHash);
    expect(report.comparison?.otherHash).toBe(sealed.contract.contractHash);
    expect(sealed.contract.contractHash).not.toBe(parsed.contract.contractHash);
    expect(report.comparison?.changes).toContainEqual(
      expect.objectContaining({
        path: '$.functions["task"].result.value.items[0].kind',
        before: "fixed",
        after: "duration",
        classification: "incompatible",
      }),
    );
    expect(mock.counters.dlopen).toBe(0);
    const invalid = join(dir, "invalid-full.json");
    await Bun.write(invalid, JSON.stringify({ ...parsed.contract, extra: true }));
    await expect(inspectContract(invalid, { library: path })).rejects.toThrow("schema $.extra UNKNOWN_FIELD");
    await Bun.write(invalid, fullSource + "\n");
    await expect(inspectContract(path, { compare: invalid, library: path })).rejects.toThrow();
    expect(mock.counters.dlopen).toBe(0);
    expect((await inspectContract(path, { library: path })).verification).toBe("probe-and-contract");
    expect(mock.counters).toMatchObject({ dlopen: 1, probe: 1, open: 0, imageClose: 1 });
  } finally {
    open.mockRestore();
  }
});
