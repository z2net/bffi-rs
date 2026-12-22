// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { bffiPlugin, type BffiPluginOptions } from "@z2net/bffi/plugin";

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
      const plugin = bffiPlugin({ ...options, crateDir });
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
          "bffi::build::loader_json::write_to_file(&arithmetic::MODULE, &path)",
          'std::fs::write(&path, "{}")',
        ),
      );
      await reject("validate schema", "invalid loader JSON from emit");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  180_000,
);
