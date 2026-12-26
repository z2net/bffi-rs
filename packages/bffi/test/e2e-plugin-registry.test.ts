// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rename, rm, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bffiPlugin, maintainBffiCache, type BffiBuildManifest, type BffiModule } from "@z2net/bffi/plugin";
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
  if (process.platform === "linux" && process.arch === "x64" && Bun.version.startsWith("1.5.")) {
    const plugin = bffiPlugin({
      ...config,
      assetBase: "embedded",
      root: join(fixture, "src"),
      modules: { "bffi:local": { ...math, crateDir: ".." } },
    });
    const result = await Bun.build({
      entrypoints: [join(fixture, "main.ts.in")],
      loader: { ".in": "ts" },
      target: "bun",
      plugins: [plugin],
      throw: false,
    });
    expect(result.success).toBe(false);
    expect(result.logs.map(String).join()).toContain("inside project root");
  }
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
      // Keep Cargo intermediates separate for one crate. Its release alias
      // has no adjacent deps directory on the next Bun.build.
      await mkdir(join(root, "math/.cargo"));
      await Bun.write(
        join(root, "math/.cargo/config.toml"),
        '[build]\nbuild-dir = "{workspace-root}/intermediates"\n',
      );
      await cp(join(fixture, "mixed.rs"), join(root, "mixed/src/lib.rs"));
      await cp(join(fixture, "emit-legacy.rs"), join(root, "mixed/src/bin/emit.rs"));
      for (const file of ["registry", "worker"])
        await cp(join(fixture, file + ".ts.in"), join(root, file + ".ts"));
      await Bun.write(join(root, "second.ts"), 'export {open as again} from "bffi:math";');
      await Bun.write(join(root, "unused/build.rs"), 'compile_error!("unused module was built");');
      const modules = {
        "bffi:math": math,
        "bffi:mixed": { ...math, crateDir: "./mixed", abi: 1 } satisfies BffiModule,
        "bffi:unused": { ...math, crateDir: "unused" },
      };
      const reports: BffiBuildManifest[] = [];
      const options = { trust: "explicit", abi: 2, root, modules } as const;
      const plugin = bffiPlugin(options, (report) => {
        reports.push(report);
      });
      const bundle = (destination = outdir) =>
        Bun.build({
          target: "bun",
          entrypoints: [join(root, "registry.ts"), join(root, "worker.ts")],
          outdir: destination,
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
      const report = reports[0];
      if (!report) throw new Error("missing build report");
      expect(report.modules.map((m) => m.alias)).toEqual(["bffi:math", "bffi:mixed"]);
      for (const item of report.modules) {
        expect(await Bun.file(item.manifest).json()).toMatchObject({ alias: item.alias, id: item.id });
        expect(report.compilerOptions.paths[item.alias]).toEqual([item.declaration]);
        expect(await Bun.file(item.declaration).exists()).toBe(true);
      }
      async function check(build: BffiBuildManifest, include: string[]) {
        await Bun.write(
          join(root, "tsconfig.json"),
          JSON.stringify({
            extends: "../../tsconfig.json",
            include,
            compilerOptions: build.compilerOptions,
          }),
        );
        return Bun.spawnSync([process.execPath, "check", "--no-script", "-p", root], { cwd: parent });
      }
      if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
        const good = await check(report, ["*.ts"]);
        if (good.exitCode !== 0) throw new Error(good.stdout.toString() + good.stderr.toString());
        await Bun.write(
          join(root, "wrong.ts"),
          'import {open} from "bffi:mixed"; open().project({x:"bad"}, 1);',
        );
        const bad = await check(report, ["*.ts"]);
        expect(bad.exitCode).not.toBe(0);
        expect(bad.stdout.toString() + bad.stderr.toString()).toContain("wrong.ts");
      }
      // Fresh Bun.build sessions retain the last immutable declaration paths.
      const again = await bundle(join(root, "unchanged"));
      if (!again.success) throw new Error(again.logs.map(String).join("\n"));
      expect(reports[1]).toEqual(report);
      const previous = report.modules[0];
      if (!previous) throw new Error("missing math snapshot");
      const savedLibrary = await Bun.file(previous.asset).bytes();
      const savedPointer = await Bun.file(previous.pointer).text();
      const brokenBuild = join(root, "math/build.rs");
      await Bun.write(brokenBuild, 'compile_error!("deliberately interrupted fixture build");');
      const failed = await bundle(join(root, "failed"));
      expect(failed.success).toBe(false);
      expect(reports).toHaveLength(2);
      expect(await Bun.file(previous.pointer).text()).toBe(savedPointer);
      expect(await Bun.file(previous.asset).bytes()).toEqual(savedLibrary);
      await rm(brokenBuild);
      const source = Bun.file(join(root, "math/src/lib.rs"));
      await Bun.write(source, (await source.text()).replace("wrapping_add(1)", "wrapping_add(4)"));
      const changed = await bundle(join(root, "changed"));
      if (!changed.success) throw new Error(changed.logs.map(String).join("\n"));
      const latest = reports[2];
      if (!latest) throw new Error("missing updated report");
      expect(latest.modules[0]?.id).not.toBe(report.modules[0]?.id);
      expect(latest.modules[1]).toEqual(report.modules[1]);
      for (const item of latest.modules) {
        expect(latest.compilerOptions.paths[item.alias]).toEqual([item.declaration]);
        expect(await Bun.file(item.pointer).text()).toContain(item.id);
      }
      if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
        const updated = await check(latest, ["registry.ts", "worker.ts"]);
        if (updated.exitCode !== 0) throw new Error(updated.stdout.toString() + updated.stderr.toString());
      }
      const current = Bun.spawnSync([process.execPath, join(root, "changed/registry.js")], {
        cwd: parent,
        timeout: 15000,
      });
      expect(current.stdout.toString().trim()).toBe("45 43 true 42 42 42 1 true 1,2,3 42 42");
      // Change only a callback declaration. The emitted schema, typed
      // surface and snapshot must track the new call kind.
      await Bun.write(source, (await source.text()).replace("CallKind::Fn", "CallKind::Mut"));
      const changedKind = await bundle(join(root, "changed-kind"));
      if (!changedKind.success) throw new Error(changedKind.logs.map(String).join("\n"));
      const updatedKind = reports[3];
      const successor = updatedKind?.modules[0];
      if (!updatedKind || !successor) throw new Error("missing math successor");
      expect(successor.id).not.toBe(latest.modules[0]?.id);
      expect(updatedKind.modules[1]).toEqual(latest.modules[1]);
      const binding = await Bun.file(join(dirname(successor.manifest), "bindings.ts")).text();
      expect(binding).toContain('"callKind": "mut"');
      await Bun.write(
        join(root, "callback-kind.ts"),
        'import {contract} from "bffi:math"; const kind: "mut" = contract.callbacks[0].callKind; void kind;',
      );
      if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
        const typedKind = await check(updatedKind, ["callback-kind.ts"]);
        if (typedKind.exitCode !== 0)
          throw new Error(typedKind.stdout.toString() + typedKind.stderr.toString());
      }
      const parked = successor.asset + ".parked";
      await rename(successor.asset, parked);
      try {
        await expect(
          maintainBffiCache(options, previous.alias, { offline: true, remove: previous.id }),
        ).rejects.toThrow();
        expect(await Bun.file(previous.asset).bytes()).toEqual(savedLibrary);
      } finally {
        await rename(parked, successor.asset);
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
      expect(stale.stderr.toString()).toContain("sidecar integrity mismatch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
