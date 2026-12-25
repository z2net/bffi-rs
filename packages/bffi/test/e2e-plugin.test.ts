// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rename, rm, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bffiPlugin, maintainBffiCache, type BffiArtifact, type BffiPluginOptions } from "@z2net/bffi/plugin";

const options = {
  trust: "explicit",
  name: "bffi-plugin-example",
  binary: "arithmetic",
  crateDir: join(import.meta.dir, "testdata/plugin-fixture"),
  emitJsonBin: "emit",
} as const;

test("require explicit trust and concrete local Cargo targets", () => {
  for (const bad of [
    undefined,
    {},
    { ...options, trust: true },
    { ...options, crateDir: "." },
    { ...options, name: "*" },
    { ...options, binary: "../other" },
    { ...options, emitJsonBin: "" },
    { ...options, abi: 3 },
  ]) {
    expect(() => bffiPlugin(bad as BffiPluginOptions)).toThrow("bffi plugin");
  }
});

test("reject non-Bun targets before reading a manifest", async () => {
  const entry = import.meta.path;
  const bundle = async () =>
    Bun.build({
      target: "browser",
      entrypoints: [entry],
      plugins: [bffiPlugin({ ...options, crateDir: join(options.crateDir, "missing") })],
    });
  await expect(bundle()).rejects.toThrow("requires target bun");
});

test("unsupported build modes fail during setup before Cargo", async () => {
  const plugin = bffiPlugin({ ...options, crateDir: join(options.crateDir, "missing") });
  for (const flags of [
    { watch: true },
    { rebuild: true },
    { incremental: true },
    { hot: true },
    { splitting: true },
    { naming: { asset: "native/[name].[ext]" } },
    { compile: true },
    { publicPath: "/native/" },
  ]) {
    const bundle = async () =>
      Bun.build({ entrypoints: [import.meta.path], target: "bun", ...flags, plugins: [plugin] });
    await expect(bundle()).rejects.toThrow("[configuration]");
  }
  expect(() => bffiPlugin({ ...options, target: "cross" } as BffiPluginOptions)).toThrow("target");
  if (!Bun.version.startsWith("1.5.") || process.platform !== "linux" || process.arch !== "x64")
    expect(() => bffiPlugin({ ...options, assetBase: "embedded" })).toThrow("Linux x64 Bun 1.5");
});

test("host builds reject an explicit Cargo target before resolving the crate", async () => {
  const previous = process.env.CARGO_BUILD_TARGET;
  try {
    process.env.CARGO_BUILD_TARGET = "cross";
    const result = await Bun.build({
      entrypoints: [join(options.crateDir, "main.ts.in")],
      loader: { ".in": "ts" },
      target: "bun",
      plugins: [bffiPlugin(options)],
      throw: false,
    });
    expect(result.success).toBe(false);
    expect(result.logs.map(String).join()).toContain("only native host builds are supported");
  } finally {
    if (previous === undefined) delete process.env.CARGO_BUILD_TARGET;
    else process.env.CARGO_BUILD_TARGET = previous;
  }
});

test.skipIf(process.env.BFFI_E2E !== "1")(
  "bundle a trusted local cdylib and run a relocated typed consumer",
  async () => {
    const parent = join(import.meta.dir, "../tmp");
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(join(parent, "plugin-"));
    const crateDir = join(dir, "fixture");
    try {
      for (const file of ["Cargo.toml", "Cargo.lock", "src", "tsconfig.json", "main.ts.in", "second.ts.in"]) {
        await cp(join(options.crateDir, file), join(crateDir, file.replace(/\.in$/, "")), {
          recursive: true,
        });
      }
      const config = { ...options, crateDir };
      const history: BffiArtifact[] = [];
      const plugin = bffiPlugin(config, (report) => {
        history.push(...report.modules);
      });
      const main = join(crateDir, "main.ts");
      const outdir = join(dir, "dist");
      const bundle = (use = plugin) =>
        Bun.build({
          entrypoints: [main],
          target: "bun",
          outdir,
          plugins: [use],
          throw: false,
        });
      const unused = join(dir, "plain.ts");
      await Bun.write(unused, 'console.log("plain");');
      expect((await Bun.build({ entrypoints: [unused], target: "bun", plugins: [plugin] })).success).toBe(
        true,
      );
      expect(await Bun.file(join(crateDir, "target/bffi-plugin/api.d.ts")).exists()).toBe(false);
      const bad = await bundle(bffiPlugin({ ...options, crateDir, name: "wrong" }));
      expect(bad.success).toBe(false);
      expect(bad.logs.map((log) => log.message).join()).toContain("expected package wrong");
      const builds = () => [...new Bun.Glob(".bffi/*.count").scanSync({ cwd: crateDir })].length;
      expect(builds()).toBe(0);
      for (const round of [1, 2, 3]) {
        const result = await bundle();
        if (!result.success) throw new Error(result.logs.map((log) => log.message).join("\n"));
        expect(builds()).toBe(round);
        expect(result.outputs.filter((file) => file.kind === "asset")).toHaveLength(1);
        const moved = join(dir, "relocated " + round);
        await rename(outdir, moved);
        const cache = join(crateDir, "target");
        await rename(cache, cache + "-hidden");
        // Preserve a bundle for the separate, advisory Linux compatibility step.
        if (round === 1 && process.env.BFFI_COMPAT_OUTPUT) {
          await cp(moved, process.env.BFFI_COMPAT_OUTPUT, {
            recursive: true,
            force: false,
            errorOnExist: true,
          });
        }
        const run = Bun.spawnSync([process.execPath, join(moved, "main.js")], { cwd: parent });
        await rename(cache + "-hidden", cache);
        if (run.exitCode !== 0) throw new Error(run.stderr.toString());
        expect(run.stdout.toString().trim()).toBe(`${round === 3 ? 43 : 42} true`);
        if (round === 1) {
          if (Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
            const check = Bun.spawnSync([process.execPath, "check", "--no-script", "-p", crateDir], {
              cwd: join(import.meta.dir, "../../.."),
            });
            if (check.exitCode !== 0) throw new Error(check.stdout.toString() + check.stderr.toString());
          }
        }
        if (round === 2) {
          const source = Bun.file(join(crateDir, "src/lib.rs"));
          await Bun.write(source, (await source.text()).replace("wrapping_add(1)", "wrapping_add(2)"));
        }
      }
      const [old, repeated, active] = history;
      if (!old || !active) throw new Error("missing snapshots");
      expect(repeated?.id).toBe(old.id);
      expect(active.id).not.toBe(old.id);
      const clean = (remove: string) => maintainBffiCache(config, "bffi:local", { offline: true, remove });
      await expect(clean(active.id)).rejects.toThrow("in use");
      await expect(clean("../other")).rejects.toThrow("snapshot id");
      const unowned = join(dirname(old.asset), "user.txt");
      await Bun.write(unowned, "mine");
      await expect(clean(old.id)).rejects.toThrow("changed snapshot");
      expect(await Bun.file(unowned).text()).toBe("mine");
      await rm(unowned);
      await clean(old.id);
      expect(await Bun.file(old.asset).exists()).toBe(false);
      expect(await Bun.file(active.asset).exists()).toBe(true);
      const rerun = Bun.spawnSync([process.execPath, join(dir, "relocated 1/main.js")], { cwd: parent });
      expect(rerun.stdout.toString().trim()).toBe("42 true");

      await cp(join(options.crateDir, "build.ts.in"), join(crateDir, "build.ts"));
      const unavailable = Bun.spawnSync([process.execPath, "build.ts", "absent"], {
        cwd: crateDir,
        env: { ...process.env, PATH: "" },
      });
      expect(unavailable.exitCode).not.toBe(0);
      expect(unavailable.stderr.toString()).toContain("cargo not found on PATH");

      const children = ["one", "two"].map((name) =>
        Bun.spawn([process.execPath, "build.ts", name], {
          cwd: crateDir,
          stderr: "inherit",
          stdout: "ignore",
        }),
      );
      try {
        const start = performance.now();
        for (const name of ["one", "two"]) {
          const ready = join(crateDir, name + ".ready");
          while (!existsSync(ready)) {
            if (children.some((child) => child.exitCode !== null) || performance.now() - start > 20000)
              throw new Error("concurrent build did not become ready");
            await Bun.sleep(25);
          }
          expect(await Bun.file(ready).text()).toBe(active.id);
        }
        const competing = await bundle(bffiPlugin({ ...config, assetBase: "executable" }));
        expect(competing.success).toBe(false);
        expect(competing.logs.map((log) => log.message).join()).toContain("in use");
        expect(await Bun.file(active.pointer).text()).toContain(active.id);
      } finally {
        await Bun.write(join(crateDir, "finish"), "done");
        expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0]);
      }
      for (const name of ["one", "two"]) {
        const run = Bun.spawnSync([process.execPath, join(crateDir, name, "main.js")], { cwd: parent });
        expect(run.stdout.toString().trim()).toBe("43 true");
      }
      if (process.platform === "linux" && Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
        const result = await bundle(bffiPlugin({ ...options, crateDir, assetBase: "executable" }));
        expect(result.success).toBe(true);
        const exe = join(outdir, "app");
        const compile = Bun.spawnSync([
          process.execPath,
          "build",
          "--compile",
          join(outdir, "main.js"),
          "--outfile",
          exe,
        ]);
        if (compile.exitCode !== 0) throw new Error(compile.stderr.toString());
        await rm(join(outdir, "main.js"));
        const moved = join(dir, "compiled app");
        await rename(outdir, moved);
        const run = Bun.spawnSync([join(moved, "app")], { cwd: parent });
        if (run.exitCode !== 0) throw new Error(run.stderr.toString());
        expect(run.stdout.toString().trim()).toBe("43 true");
      }
      const emitter = Bun.file(join(crateDir, "src/bin/emit.rs"));
      const original = await emitter.text();
      const pointer = Bun.file(join(crateDir, "target/bffi-plugin/api.d.ts"));
      const previous = await pointer.text();
      const reject = async (stage: string, detail: string) => {
        const failed = await bundle();
        expect(failed.success).toBe(false);
        const message = failed.logs.map((log) => log.message).join();
        expect(message).toContain("bffi:local [" + stage + "]");
        expect(message).toContain(detail);
        expect(await pointer.text()).toBe(previous);
      };
      await Bun.write(emitter, 'compile_error!("fixture cargo failure");');
      await reject("cargo build", "Cargo.toml");
      await Bun.write(emitter, "fn main() { std::process::exit(7); }");
      await reject("emit JSON", "exit code 7");
      // Remove only this temporary fixture's release alias after a valid emission.
      await Bun.write(
        emitter,
        original.replace(
          "fn main() {",
          `fn main() {
        let name = format!("{}arithmetic{}", std::env::consts::DLL_PREFIX, std::env::consts::DLL_SUFFIX);
        std::fs::remove_file(std::env::current_exe().unwrap().with_file_name(name)).unwrap();`,
        ),
      );
      await reject("package artifact", "arithmetic");
      await Bun.write(
        emitter,
        original.replace(
          "arithmetic::module_def::emit(&path)",
          'std::fs::write(&path, "{}")',
        ),
      );
      await reject("validate schema", "invalid loader JSON from emit");
      expect(history).toHaveLength(3);
      const host = dirname(dirname(dirname(active.manifest)));
      expect(
        (await readdir(host)).filter((name) => name === ".building" || name.startsWith(".using-")),
      ).toEqual([]);
      expect((await readdir(join(host, "modules"))).filter((name) => name.startsWith(".stage-"))).toEqual([]);
      expect((await readdir(join(crateDir, ".bffi"))).filter((name) => name.endsWith(".json"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  180_000,
);

test.skipIf(
  process.env.BFFI_E2E !== "1" ||
  process.platform !== "linux" ||
  process.arch !== "x64" ||
  !Bun.version.startsWith("1.5."),
)(
  "open full-1 from an offline embedded installation",
  async () => {
    const parent = join(import.meta.dir, "../tmp");
    await mkdir(parent, { recursive: true });
    const root = await mkdtemp(join(parent, "plugin-embedded-"));
    const crateDir = join(root, "fixture");
    const privateDir = join(root, "private");
    try {
      for (const file of ["Cargo.toml", "Cargo.lock", "src"])
        await cp(join(options.crateDir, file), join(crateDir, file), { recursive: true });
      await mkdir(privateDir, { mode: 0o700 });
      const entry = join(root, "app.ts");
      const bundle = join(root, "bundle");
      await Bun.write(
        entry,
        `import { installEmbedded, open } from "bffi:local";
if (process.argv.includes("--install")) installEmbedded({ offline: true });
else {
  using api = open();
  console.log(api.contract.profile, api.increment(41));
}
`,
      );
      const build = await Bun.build({
        entrypoints: [entry],
        target: "bun",
        outdir: bundle,
        plugins: [bffiPlugin({ ...options, crateDir, assetBase: "embedded" })],
      });
      expect(build.outputs.filter((file) => file.kind === "asset")).toHaveLength(0);
      const app = join(privateDir, "app");
      await Bun.$`${process.execPath} build --compile ${join(bundle, "app.js")} --outfile ${app}`.quiet();
      const run = (...args: string[]) => Bun.spawnSync([app, ...args], { cwd: root, timeout: 15000 });
      expect(run().exitCode).not.toBe(0);
      expect(run("--install").exitCode).toBe(0);
      const result = run();
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      expect(result.stdout.toString().trim()).toBe("full-1 42");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
