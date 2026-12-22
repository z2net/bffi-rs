// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rename, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { bffiPlugin, type BffiModule } from "@z2net/bffi/plugin";
import { coordinator } from "../src/plugin/coordinator.ts";

const fixture = join(import.meta.dir, "testdata/plugin-fixture");
const math: BffiModule = {
  crateDir: "math",
  package: "bffi-plugin-example",
  binary: "arithmetic",
  emitter: "emit",
};

test("validate aliases, options and all manifests before starting Cargo", async () => {
  const config = { trust: "explicit", root: fixture } as const;
  const entry = ["bffi:math", math] as const;
  expect(() => bffiPlugin({ ...config, modules: [entry, entry] })).toThrow("duplicate alias");
  expect(() => bffiPlugin({ ...config, modules: { "bffi:../bad": math } })).toThrow("alias");
  expect(() => bffiPlugin({ ...config, modules: {} })).toThrow("modules");
  expect(() => bffiPlugin({ ...config, modules: { "bffi:math": { ...math, binary: "a/b" } } })).toThrow(
    "binary",
  );
  for (const [change, reason] of [
    [{ crateDir: "missing" }, "Cargo.toml"],
    [{ crateDir: ".", package: "wrong" }, "package wrong"],
    [{ crateDir: ".", binary: "other" }, "binary"],
  ] as const) {
    const plugin = bffiPlugin({ ...config, modules: { "bffi:local": { ...math, ...change } } });
    const result = await Bun.build({
      entrypoints: [join(fixture, "main.ts.in")],
      loader: { ".in": "ts" },
      target: "bun",
      plugins: [plugin],
      throw: false,
    });
    expect(result.success).toBe(false);
    expect(result.logs.map((log) => log.message).join()).toContain("bffi:local [resolve]");
    expect(result.logs.map((log) => log.message).join()).toContain(reason);
  }
});

test("shared jobs, independent targets and recovery after a rejected writer", async () => {
  const schedule = coordinator<number>();
  const a = Promise.withResolvers<number>();
  const events: string[] = [];
  const first = schedule("one", "a", () => {
    events.push("a");
    return a.promise;
  });
  expect(schedule("one", "a", async () => 0)).toBe(first);
  const second = schedule("one", "b", async () => {
    events.push("b");
    return 2;
  });
  expect(await schedule("other", "a", async () => 1)).toBe(1);
  expect(events).toEqual(["a"]);
  a.reject(new Error("failed"));
  await expect(first).rejects.toThrow("failed");
  expect(await second).toBe(2);
  expect(events).toEqual(["a", "b"]);
  expect(await schedule("one", "a", async () => 3)).toBe(3);
});

test.skipIf(process.env.BFFI_E2E !== "1")(
  "two same-name cdylibs, typed mixed API, Worker and mismatched binary",
  async () => {
    const parent = join(import.meta.dir, "../tmp");
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, "registry-"));
    const outdir = join(root, "dist");
    try {
      for (const dir of ["math", "mixed", "unused"]) {
        for (const file of ["Cargo.lock", "Cargo.toml", "src"]) {
          await cp(join(fixture, file), join(root, dir, file), { recursive: true });
        }
      }
      await cp(join(fixture, "mixed.rs"), join(root, "mixed/src/lib.rs"));
      for (const file of ["registry", "worker"])
        await cp(join(fixture, file + ".ts.in"), join(root, file + ".ts"));
      await Bun.write(join(root, "second.ts"), 'export {open as again} from "bffi:math";');
      await Bun.write(join(root, "unused/build.rs"), 'compile_error!("unused module was built");');
      const modules = {
        "bffi:math": math,
        "bffi:mixed": { ...math, crateDir: "./mixed" },
        "bffi:unused": { ...math, crateDir: "unused" },
      };
      const plugin = bffiPlugin({ trust: "explicit", root, modules });
      const bundle = () =>
        Bun.build({
          target: "bun",
          entrypoints: [join(root, "registry.ts"), join(root, "worker.ts")],
          outdir,
          plugins: [plugin],
          throw: false,
        });
      const result = await bundle();
      if (!result.success) throw new Error(result.logs.map((l) => l.message).join("\n"));
      const ext = process.platform === "win32" ? ".dll" : process.platform === "darwin" ? ".dylib" : ".so";
      const assets = (await readdir(outdir)).filter((f) => f.endsWith(ext));
      expect(assets).toHaveLength(2);
      expect(await Bun.file(join(root, "unused/target/bffi-plugin/alias-unused.d.ts")).exists()).toBe(false);
      for (const name of ["math", "mixed"]) {
        expect([...new Bun.Glob(".bffi/*.count").scanSync({ cwd: join(root, name) })]).toHaveLength(1);
      }
      if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
        await Bun.write(
          join(root, "tsconfig.json"),
          JSON.stringify({
            extends: "../../tsconfig.json",
            include: ["*.ts"],
            compilerOptions: {
              paths: {
                "bffi:math": ["./math/target/bffi-plugin/alias-math.d.ts"],
                "bffi:mixed": ["./mixed/target/bffi-plugin/alias-mixed.d.ts"],
              },
            },
          }),
        );
        const check = () =>
          Bun.spawnSync([process.execPath, "check", "--no-script", "-p", root], { cwd: parent });
        const good = check();
        if (good.exitCode !== 0) throw new Error(good.stdout.toString() + good.stderr.toString());
        await Bun.write(
          join(root, "wrong.ts"),
          'import {open} from "bffi:mixed"; open().project({x:"bad"}, 1);',
        );
        const bad = check();
        expect(bad.exitCode).not.toBe(0);
        expect(bad.stdout.toString() + bad.stderr.toString()).toContain("wrong.ts");
      }
      const moved = join(root, "moved app");
      await rename(outdir, moved);
      for (const dir of ["math", "mixed"]) await rename(join(root, dir, "target"), join(root, dir, "hidden"));
      const run = () =>
        Bun.spawnSync([process.execPath, join(moved, "registry.js")], { cwd: parent, timeout: 15000 });
      const ok = run();
      if (ok.exitCode !== 0) throw new Error(ok.stderr.toString());
      expect(ok.stdout.toString().trim()).toBe("42 43 true 42 42 42 1 true 1,2,3 42 42");
      const worker = await Bun.file(join(moved, "worker.js")).text();
      const mixed = assets.find((asset) => worker.includes(asset));
      const simple = assets.find((asset) => asset !== mixed);
      if (!mixed || !simple) throw new Error("could not identify native assets");
      await cp(join(moved, mixed), join(moved, simple));
      const stale = run();
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stderr.toString()).toContain("bffi:math [load library]");
      expect(stale.stderr.toString()).toContain("exports hash mismatch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
