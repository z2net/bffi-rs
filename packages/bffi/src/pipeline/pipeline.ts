/**
 * The pipeline orchestrator: ONE call from the consumer.
 *
 * ```ts
 * import { bffi } from "#bffi";
 * import type { Api } from "#bffi/.bffi/api.gen.ts";
 *
 * const api: Api = await bffi(); // build -> json -> gen -> resolve -> dlopen
 * ```
 *
 * `bffiBuild()` / `bffiGenerate()` expose individual
 * pipeline steps for CI and scripts.
 */
import { applyDebug, debugLog } from "#bffi/pipeline/debug.ts";
import { findProjectRoot, loadConfigFile, type BffiConfig } from "#bffi/pipeline/config.ts";
import { buildCrate } from "#bffi/pipeline/build.ts";
import { DEFAULT_RUNTIME, renderModule } from "#bffi/codegen/generate.ts";
import { BFFI_DIR, joinOut, rootFromConfigPath } from "#bffi/pipeline/paths.ts";
import { validateModule } from "#bffi/codegen/schema.ts";
import { parseProfile } from "#bffi/codegen/full.ts";
import { renderFullModule } from "#bffi/codegen/render-full.ts";
import { createApi } from "#bffi/loader/api.ts";
import { openProjectedFullBinding } from "#bffi/loader/full.ts";
import { checkFullFeatures, selectProfile, type Profile, type Abi } from "#bffi/loader/full-options.ts";
import { readFullSource } from "#bffi/inspect/full.ts";
import type { ModuleJson } from "#bffi/loader/loader.ts";

/** Options of [`bffi`] (the full pipeline). */
export interface BffiOptions {
  abi?: Abi;
  profile?: Profile;
  /** Explicit path of `.bffi/bffi.json`; default: discovered from
   * the working directory upward. */
  config?: string;
  /** Skip the cargo build step (the artifact is already fresh). */
  skipBuild?: boolean;
  /** Override the config's debug flag. */
  debug?: boolean;
  /** Explicit path of the built cdylib to dlopen (overrides the
   * config's `libraryPath` and platform resolution). Trust-gated:
   * requires `trust: "explicit"`. */
  libraryPath?: string;
  /** Acknowledgement that an explicit `libraryPath` is a trust
   * decision. The ONLY accepted value is `"explicit"`. */
  trust?: "explicit";
}

/** Locates the project root: an explicit config file path wins,
 * otherwise `.bffi/bffi.json` is discovered from the working
 * directory upward. */
async function locateRoot(options: BffiOptions): Promise<string> {
  if (options.config !== undefined) {
    return rootFromConfigPath(options.config);
  }
  const found = await findProjectRoot();
  if (found === undefined) {
    throw new Error(
      "bffi config not found: no ancestor directory contains .bffi/bffi.json. " +
        "Create .bffi/bffi.json (see defineConfig) or pass { config } explicitly.",
    );
  }
  return found;
}

/**
 * The FULL pipeline: cargo build -> loader JSON -> api.gen generation
 * -> binary resolution -> dlopen. Returns the typed API (annotate the
 * call site with the generated `Api` type for exact signatures):
 *
 * ```ts
 * import type { Api } from "#bffi/.bffi/api.gen.ts";
 * const api: Api = await bffi();
 * ```
 */
export async function bffi<T = unknown>(options: BffiOptions = {}): Promise<T> {
  // The trust gate runs before ANY pipeline work: dlopen-ing a raw
  // path is an explicit trust decision, platform-package resolution
  // is the default.
  if (options.libraryPath !== undefined && options.trust !== "explicit") {
    throw new Error(
      'libraryPath is an explicit trust decision - pass trust: "explicit" to load ' +
        "a specific binary path (default: platform-package resolution)",
    );
  }
  const root = await locateRoot(options);

  const config = await loadConfigFile(root);
  applyDebug(options.debug ?? config.debug);

  const { abi, profile } = selectProfile(options, config);
  const installed = options.libraryPath ?? config.libraryPath;
  await buildCrate(
    { ...config, debug: options.debug ?? config.debug },
    {
      root,
      skip: options.skipBuild ?? installed !== null,
    },
  );
  const libraryPath = installed === null ? localArtifactPath(config, root) : joinOut(root, installed);
  const binding = await projectBinding(root, config, abi, profile);
  if (config.generate.apiGen) await writeBinding(config, root, binding.render());
  debugLog("load native ABI", process.platform, process.arch);
  return binding.load(libraryPath) as T;
}

/** The LOCAL artifact of the configured crate:
 * `<crate.dir>/<crate.targetDir|target>/release/[lib]<binary>.<ext>`
 * (the os config field overrides the running platform). */
export function localArtifactPath(config: BffiConfig, root: string): string {
  const os = config.os === "auto" || config.os === undefined ? process.platform : config.os;
  const { ext, prefix } =
    os === "win32"
      ? { ext: "dll", prefix: "" }
      : os === "darwin"
        ? { ext: "dylib", prefix: "lib" }
        : { ext: "so", prefix: "lib" };
  const targetDir = config.crate.targetDir ?? joinOut(config.crate.dir, "target");
  return joinOut(root, targetDir, "release", `${prefix}${config.crate.binary}.${ext}`);
}

/** Options of [`bffiGenerate`]. */
export interface GenerateOptions {
  abi?: Abi;
  profile?: Profile;
  /** Project root (default: discovered). */
  root?: string;
  /** Config override (default: `.bffi/bffi.json` under root). */
  config?: BffiConfig;
}

/** Only the generation step: loader JSON -> `.bffi/api.gen.ts`.
 * Returns the absolute path of the generated file. */
export async function bffiGenerate(options: GenerateOptions = {}): Promise<string> {
  const root = options.root ?? (await locateRoot({}));
  const config = options.config ?? (await loadConfigFile(root));
  const { abi, profile } = selectProfile(options, config);
  const binding = await projectBinding(root, config, abi, profile);
  if (!config.generate.apiGen) return bindingPath(config, root);
  return writeBinding(config, root, binding.render());
}

/** Only the cargo build step (uses `rust` from the config). */
export async function bffiBuild(
  options: {
    abi?: Abi;
    profile?: Profile;
    root?: string;
    cargo?: string;
    skip?: boolean;
  } = {},
): Promise<void> {
  const root = options.root ?? (await locateRoot({}));
  const config = await loadConfigFile(root);
  applyDebug(config.debug);
  selectProfile(options, config);
  await buildCrate(config, { root, cargo: options.cargo, skip: options.skip ?? config.libraryPath !== null });
}

async function projectBinding(root: string, config: BffiConfig, abi: Abi, profile?: Profile) {
  const input = joinOut(root, BFFI_DIR, config.files[0] ?? "bffi.api.json");
  const runtime = config.generate.runtime ?? DEFAULT_RUNTIME;
  try {
    if (abi === 1) {
      const raw = validateModule(JSON.parse(await Bun.file(input).text()));
      return {
        render: () => renderModule(raw, runtime),
        load: (library: string) => createApi(raw as unknown as ModuleJson, library, config.features),
      };
    }
    const projection = parseProfile(await readFullSource(input), profile ?? "full-1");
    checkFullFeatures(projection, config.features);
    return {
      render: () => renderFullModule(projection, runtime),
      load: (library: string) => openProjectedFullBinding(projection, library, { features: config.features }),
    };
  } catch (cause) {
    const reason = cause instanceof SyntaxError ? "invalid JSON" : String(cause);
    throw new Error(`codegen ${input}: ${reason}. Check crate.emitJsonBin or build.rs`, { cause });
  }
}

function bindingPath(config: BffiConfig, root: string): string {
  return joinOut(root, BFFI_DIR, config.generate.outFile);
}

async function writeBinding(config: BffiConfig, root: string, rendered: string): Promise<string> {
  const path = bindingPath(config, root);
  const file = Bun.file(path);
  if (!(await file.exists()) || (await file.text()) !== rendered) await Bun.write(path, rendered);
  return path;
}
