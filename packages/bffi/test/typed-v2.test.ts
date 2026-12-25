import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRuntimeV2, renderRuntimeV2, inspectRuntimeV2, runtimeContract, CompatibilityError } from "#bffi";
import { Budget } from "#bffi/runtime/typed-v2.ts";

test("one directional budget across arguments, equality included", () => {
  const b = new Budget("fixture", { bytes: 6, depth: 1, children: 2, nodes: 3 });
  b.charge(2, "$.params.a");
  b.charge(4, "$.params.b");
  b.node("$");
  b.enter(1, 2, "$");
  for (const [reason, run] of [
    ["bytes", () => b.charge(1, "$.params.b")],
    ["depth", () => b.enter(2, 0, "$.params.b")],
    ["children", () => b.enter(1, 3, "$.params.b")],
    [
      "nodes",
      () => {
        b.node("$");
        b.enter(1, 2, "$.params.b");
      },
    ],
  ] as const) {
    expect(run).toThrow(
      expect.objectContaining({
        code: 18,
        diagnostic: expect.objectContaining({ path: "$.params.b", reason }),
      }),
    );
  }
});

const dir = join(import.meta.dir, "../../../target/typed/release");
const lib = join(
  dir,
  process.platform === "win32"
    ? "runtime_v2.dll"
    : process.platform === "darwin"
      ? "libruntime_v2.dylib"
      : "libruntime_v2.so",
);

test.skipIf(process.env.BFFI_TYPED_E2E !== "1")(
  "source descriptors drive generic and generated sync shims",
  async () => {
    const emitted = Bun.spawnSync([join(dir, "runtime-v2" + (process.platform === "win32" ? ".exe" : ""))]);
    expect(emitted.exitCode).toBe(0);
    const source = emitted.stdout.toString();
    const file = join(dir, "typed.json");
    await Bun.write(file, source);
    expect((await inspectRuntimeV2(file)).libraryCheck).toBe("unchecked");
    expect((await inspectRuntimeV2(file, { library: lib })).libraryCheck).toBe("abi-capabilities-and-hash");
    expect(runtimeContract(source).functions.find((f) => f.id === "sum.v1")?.name).toBe("add");
    expect(() => loadRuntimeV2(source, lib)).toThrow("PROFILE_MISMATCH");
    // The same symbols and a valid self-hash still cannot attest a different identity.
    const renamed = source.replaceAll('"sample.v1"', '"sample.v2"');
    const { contractHash, ...body } = JSON.parse(renamed);
    const digest =
      "sha256:" +
      new Bun.CryptoHasher("sha256").update("bffi.contract.v2\0").update(JSON.stringify(body)).digest("hex");
    expect(() => loadRuntimeV2(renamed.replace(contractHash, digest), lib, { typed: true })).toThrow(
      "CONTRACT_HASH_MISMATCH",
    );
    expect(() => renderRuntimeV2(source.replace('"repr":"i8"', '"repr":"u8"'))).toThrow(CompatibilityError);
    expect(() => loadRuntimeV2(source.replace('"typed-wire"', '"other"'), lib, { typed: true })).toThrow(
      CompatibilityError,
    );
    const gen = join(dir, "typed.gen.ts");
    await Bun.write(gen, renderRuntimeV2(source));
    const { load } = await import(pathToFileURL(gen).href);
    for (const api of [
      loadRuntimeV2(source, lib, { typed: true }),
      load(lib, { lifecycle: "owner-v1", limit: 2 }),
    ]) {
      try {
        const f = api.functions;
        expect(f.add(40, 2)).toBe(42);
        expect(f.widths(-128, 255, -32768, 65535, -2147483648, 4294967295)).toBe(true);
        expect(f.single(1 / 3)).toBe(Math.fround(1 / 3));
        expect(Object.is(f.double(-0), -0)).toBe(true);
        expect(f.noop()).toBeUndefined();
        expect(f.signed(-(1n << 63n))).toBe(-(1n << 63n));
        expect(f.unsigned((1n << 64n) - 1n)).toBe((1n << 64n) - 1n);
        expect(f.unsigned(null)).toBe(8n);
        expect(f.maybe_text(false)).toBeNull();
        expect(f.maybe_text(true)).toBe("");
        expect(f.maybe_bytes(false)).toBeNull();
        expect(f.maybe_bytes(true)).toEqual(new Uint8Array());
        for (const s of [null, "", "λ💡", "\uFEFFabc"]) expect(f.text(s)).toBe(s);
        expect(f.size(null)).toBe(-1);
        expect(f.size(new Uint8Array())).toBe(0);
        const bytes = new Uint8Array([0, 255, 1]);
        expect(f.size(bytes)).toBe(3);
        const copy = f.bytes(bytes);
        expect(copy).toEqual(bytes);
        expect(copy).not.toBe(bytes);
        const leaf = { delta: -32768, count: 65535, weights: null, chunks: [], children: [] };
        const event = {
          kind: "Data",
          sample: {
            ...leaf,
            weights: [-0, Math.fround(0.1), Infinity, NaN],
            chunks: [bytes, new Uint8Array()],
            children: [leaf],
          },
          timestamp: (1n << 64n) - 1n,
        };
        expect(f.echo([-128, 127], 65535, event)).toEqual(event);
        expect(f.echo([], null, { kind: "Start" })).toEqual({ kind: "Start" });
        const exact = f.tree(32);
        expect(f.mirror(exact)).toEqual(exact);
        const suffix = ".children[0]".repeat(32);
        const depth = (path: string) =>
          expect.objectContaining({
            code: 18,
            diagnostic: expect.objectContaining({ reason: "depth", limit: 64n, path: path + suffix }),
          });
        expect(() => f.tree(33)).toThrow(depth("$.result"));
        expect(f.add(1, 2)).toBe(3);
        const before = api.ownerStats()?.admitted;
        expect(() => f.mirror({ ...leaf, children: [exact] })).toThrow(depth("$.params.node"));
        expect(() => f.unsigned(-1n)).toThrow(RangeError);
        expect(() => f.text("a\0b")).toThrow(RangeError);
        expect(() => f.echo([128], 0, event)).toThrow("$.params.data[0]");
        expect(() => f.echo([], 0, { ...event, sample: { ...leaf, count: -1 } })).toThrow(
          "$.params.event.sample.count",
        );
        expect(api.ownerStats()?.admitted).toBe(before);
        expect(api.ownerStats()?.outstanding ?? 0n).toBe(0n);
      } finally {
        api.dispose();
      }
      expect(api.ownerStats()?.state ?? "closed").toBe("closed");
      expect(() => api.functions.add(1, 2)).toThrow("closed");
    }
  },
);
