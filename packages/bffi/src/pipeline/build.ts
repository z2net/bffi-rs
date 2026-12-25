/**
 * The Rust build step of the pipeline: spawns the configured cargo
 * executable against the configured crate. Existing crates may emit
 * loader JSON in their build.rs; scaffolded crates opt into a separate
 * descriptor emitter via crate.emitJsonBin.
 */
import { debugLog } from "#bffi/pipeline/debug.ts";
import { BFFI_DIR, joinOut } from "#bffi/pipeline/paths.ts";
import type { BffiConfig } from "#bffi/pipeline/config.ts";

/** Options of [`buildCrate`]. */
export interface BuildOptions {
  /** Project root (the directory containing `.bffi`). */
  root?: string;
  /** The cargo executable (default: config `rust`, then `"cargo"`). */
  cargo?: string;
  /** Skip the build entirely (the artifact is already fresh). */
  skip?: boolean;
}

/**
 * Builds the configured package via its manifest, including when a Bun
 * project has no top-level Cargo.toml. The target directory is shared
 * with localArtifactPath, and the optional emitter runs only after a
 * successful build, receiving the absolute configured JSON path.
 */
export async function buildCrate(config: BffiConfig, options: BuildOptions = {}): Promise<void> {
  if (options.skip) {
    debugLog("build skipped");
    return;
  }
  const cargo = options.cargo ?? config.rust;
  const root = joinOut(process.cwd(), options.root ?? ".");
  const crateRoot = joinOut(root, config.crate.dir);
  const manifest = joinOut(crateRoot, "Cargo.toml");
  const common = ["--release", "--manifest-path", manifest, "-p", config.crate.name];
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  if (config.debug) {
    env.BFFI_DEBUG = "1";
  }
  env.CARGO_TARGET_DIR = joinOut(root, config.crate.targetDir ?? joinOut(config.crate.dir, "target"));

  async function run(args: string[], label: string): Promise<void> {
    debugLog(label, "start");
    const started = performance.now();
    if (!Bun.which(cargo, { cwd: root })) {
      throw new Error(`${label}: executable not found for ${manifest}. Check PATH and the rust config field`);
    }
    const proc = Bun.spawn([cargo, ...args], {
      cwd: root,
      env,
      stdout: "inherit",
      stderr: "inherit",
      stdin: "ignore",
    });
    const code = await proc.exited;
    debugLog(label, `exit ${code}, ${Math.round(performance.now() - started)}ms`);
    if (code !== 0) {
      throw new Error(`${label} failed with exit code ${code} for ${manifest}. See Cargo diagnostics above`);
    }
  }

  await run(["build", ...common], "cargo build");
  if (config.crate.emitJsonBin !== undefined) {
    const jsonPath = joinOut(root, BFFI_DIR, config.files[0] ?? "bffi.api.json");
    await run(["run", ...common, "--bin", config.crate.emitJsonBin, "--", jsonPath], "cargo emit-json");
  }
}
