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
import {
  applyDebug,
  debugLog,
} from "#bffi/pipeline/debug.ts";
import {
  findProjectRoot,
  loadConfigFile,
  type BffiConfig,
} from "#bffi/pipeline/config.ts";
import { buildCrate } from "#bffi/pipeline/build.ts";
import { DEFAULT_RUNTIME, renderModule } from "#bffi/codegen/generate.ts";
import { BFFI_DIR, joinOut, rootFromConfigPath } from "#bffi/pipeline/paths.ts";
import { validateModule } from "#bffi/codegen/schema.ts";
import { createApi } from "#bffi/loader/api.ts";

/** Options of [`bffi`] (the full pipeline). */
export interface BffiOptions {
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

/** Reads and validates the loader JSON working file
 * (`.bffi/<files[0]>`). */
async function readLoaderJson(
  root: string,
  config: BffiConfig,
): Promise<unknown> {
  const inputName = config.files[0] ?? "bffi.api.json";
  const path = joinOut(root, BFFI_DIR, inputName);
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new Error(
      `loader JSON not found: ${path}. Run the crate build first ` +
        "(its build step emits the file) or pass libraryPath.",
    );
  }
  return validateModule(JSON.parse(await file.text()));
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

  await buildCrate({ ...config, debug: options.debug ?? config.debug }, { root, skip: options.skipBuild });

  debugLog("generate bindings");
  await bffiGenerate({ root, config });

  const libraryPath =
    options.libraryPath ?? config.libraryPath ?? localArtifactPath(config, root);

  debugLog("load native ABI", process.platform, process.arch);
  // validateModule (in readLoaderJson) has checked the shape; the
  // generic call site is typed through the consumer's `T`.
  const rawModule = await readLoaderJson(root, config);
  return createApi(rawModule as never, libraryPath, config.features ?? {}) as T;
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
  return generateApiGen(config, root);
}

/** Only the cargo build step (uses `rust` from the config). */
export async function bffiBuild(options: {
  root?: string;
  cargo?: string;
  skip?: boolean;
} = {}): Promise<void> {
  const root = options.root ?? (await locateRoot({}));
  const config = await loadConfigFile(root);
  applyDebug(config.debug);
  await buildCrate(config, { root, cargo: options.cargo, skip: options.skip });
}

/**
 * The generation step of the pipeline: reads the loader JSON working
 * file (`.bffi/<files[0]>`, default `bffi.api.json`) and writes the
 * generated module (`.bffi/<generate.outFile>`, default
 * `api.gen.ts`) under `projectRoot`.
 *
 * The write is skipped when the content is byte-identical, so a
 * re-run does not invalidate module caches.
 *
 * Returns the absolute path of the generated file.
 */
async function generateApiGen(config: BffiConfig, projectRoot: string): Promise<string> {
  const dir = `${projectRoot.replace(/\/+$/, "")}/${BFFI_DIR}`;
  const inputName = config.files[0] ?? "bffi.api.json";
  const outName = config.generate?.outFile ?? "api.gen.ts";

  const input = joinOut(dir, inputName);
  let rendered: string;
  try {
    rendered = renderModule(await Bun.file(input).json(), DEFAULT_RUNTIME);
  } catch (cause) {
    const reason = cause instanceof SyntaxError ? "invalid JSON" : String(cause);
    throw new Error(`codegen ${input}: ${reason}. Check crate.emitJsonBin or build.rs`, { cause });
  }

  const outPath = `${dir}/${outName}`;
  const existing = await Bun.file(outPath).exists()
    ? await Bun.file(outPath).text()
    : undefined;
  if (existing !== rendered) {
    await Bun.write(outPath, rendered);
  }
  return outPath;
}
