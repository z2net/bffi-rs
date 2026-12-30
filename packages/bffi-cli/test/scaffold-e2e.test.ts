/** Real init -> cargo -> JSON -> generated module -> native call.
 * The scaffold is tested against this checkout, never registry bffi.
 * The CI toolchain supplies cargo and ordinary third-party dependencies.
 */
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCrate, loadConfigFile, localArtifactPath } from "@z2net/bffi";
import { init } from "#cli/commands/init.ts";

const REPO = join(import.meta.dir, "../../..");
const CLI = join(import.meta.dir, "../bin/bffi.ts");

// Avoid shell escaping differences across platforms and capture useful
// failure output. The caller supplies only this test's temporary cwd.
async function cli(root: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`CLI ${args[0]} exited ${code}: ${stdout}\n${stderr}`);
  return stdout;
}

test.skipIf(process.env.BFFI_E2E !== "1")(
  "scaffold a nested standalone crate, build and import its generated API",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "bffi-scaffold-"));
    try {
      await cli(
        root,
        "init",
        "--module",
        "sample_module",
        "--crate-dir",
        "rust/native",
        "--crate-name",
        "example-rust",
        "--binary",
        "custom_lib",
      );
      const configPath = join(root, ".bffi", "bffi.json");
      const cfg = await loadConfigFile(root);
      cfg.crate.targetDir = "artifacts/custom";
      cfg.files[0] = "custom.api.json";
      await Bun.write(configPath, JSON.stringify(cfg));
      const manifest = join(root, "rust/native/Cargo.toml");
      // Patch registry resolution onto this checkout (including macro
      // crate), so the test can detect changes not yet published.
      const path = (part: string) => JSON.stringify(join(REPO, part).replaceAll("\\", "/"));
      await Bun.write(
        manifest,
        (await Bun.file(manifest).text()) +
          `\n[patch.crates-io]\nbffi = { path = ${path("crates/bffi")} }\nbffi-macros = { path = ${path("crates/bffi-macros")} }\n`,
      );
      const buildOutput = await cli(root, "build", "--config", ".bffi/bffi.json");
      expect(buildOutput).toContain("ok: artifact");
      const artifact = localArtifactPath(cfg, root);
      expect(await Bun.file(artifact).exists()).toBeTrue();
      expect(await Bun.file(join(root, "rust/native/.bffi/bffi.api.json")).exists()).toBeFalse();
      const json = await Bun.file(join(root, ".bffi/custom.api.json")).json();
      expect(json.module).toBe("sample_module");
      expect(json.profile).toBe("full-1");
      expect(json.contractHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(await Bun.file(join(root, ".bffi/api.gen.ts")).exists()).toBeTrue();

      // Real generated import, running in a fresh Bun process so the
      // native library is released before cleanup (important on Windows).
      const ns = join(root, "node_modules/@z2net");
      await mkdir(ns, { recursive: true });
      await symlink(join(REPO, "packages/bffi"), join(ns, "bffi"), "junction");
      const consumer = join(root, "consumer.ts");
      await Bun.write(
        consumer,
        `
import { load, type Api } from "./.bffi/api.gen.ts";
using api: Api = load(${JSON.stringify(artifact)});
if (api.hello() !== "hello from bffi") process.exit(1);
console.log(api.hello());
`,
      );
      const proc = Bun.spawnSync([process.execPath, consumer], { cwd: root });
      expect(proc.stderr.toString()).toBe("");
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout.toString()).toContain("hello from bffi");
      // Even an unavailable cargo executable cannot be invoked in skip mode.
      cfg.rust = "bffi-e2e-no-such-cargo";
      await Bun.write(configPath, JSON.stringify(cfg));
      expect(await cli(root, "build", "--skip-build")).toContain("ok: artifact");
      const check = await cli(root, "check");
      expect(check).toContain("ok");
      await cli(root, "codegen", ".bffi/custom.api.json", "-o", ".bffi/api.gen.ts");
      const generated = join(root, ".bffi/api.gen.ts");
      await Bun.write(generated, "// stale");
      await expect(cli(root, "check", "--diff")).rejects.toThrow(/stale.*first change/);
      cfg.libraryPath = artifact;
      await Bun.write(configPath, JSON.stringify(cfg));
      expect(await cli(root, "build")).toContain("ok: artifact");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  180000,
);

test.skipIf(process.env.BFFI_E2E !== "1")(
  "existing crate build.rs remains responsible for JSON without emitJsonBin",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "bffi-build-script-"));
    try {
      const dir = join(root, "nested");
      await Bun.write(
        join(dir, "Cargo.toml"),
        '[package]\nname = "old-crate"\nversion = "0.1.0"\nedition = "2024"\n',
      );
      await Bun.write(join(dir, "src/lib.rs"), "pub fn example() {}\n");
      const build = `fn main() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.bffi/bffi.api.json");
    std::fs::write(path, "custom build script manifest").unwrap();
}`;
      const buildPath = join(dir, "build.rs");
      await Bun.write(buildPath, build);
      await Bun.write(
        join(root, ".bffi/bffi.json"),
        JSON.stringify({
          bffi: 1,
          abi: 1,
          version: "0.2.3",
          module: "old",
          crate: { dir: "nested", name: "old-crate", binary: "old_crate" },
        }),
      );
      await buildCrate(await loadConfigFile(root), { root });
      expect(await Bun.file(buildPath).text()).toBe(build);
      expect(await Bun.file(join(root, ".bffi/bffi.api.json")).text()).toBe("custom build script manifest");
      expect(await Bun.file(join(dir, "target/release/libold_crate.rlib")).exists()).toBeTrue();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test("init preserves user files and does not create config on a source collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "bffi-init-conflict-"));
  try {
    const existing = join(root, "native/src/lib.rs");
    await Bun.write(existing, "// user code\n");
    expect(await init(["--root", root])).toBe(2);
    expect(await Bun.file(existing).text()).toBe("// user code\n");
    expect(await Bun.file(join(root, ".bffi/bffi.json")).exists()).toBeFalse();
    expect(await Bun.file(join(root, "native/Cargo.toml")).exists()).toBeFalse();
    // Existing ignore policy must not prevent scaffolding elsewhere.
    const customIgnore = join(root, "other/.gitignore");
    await Bun.write(customIgnore, "existing-ignore\n");
    expect(await init(["--root", root, "--crate-dir", "other"])).toBe(0);
    expect(await Bun.file(customIgnore).text()).toBe("existing-ignore\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
