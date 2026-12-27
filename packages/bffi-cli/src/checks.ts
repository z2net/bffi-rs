/**
 * Shared diagnostics for the `check` and `doctor` commands: each
 * check returns a uniform result the commands aggregate and print.
 *
 * `check` = project validation only (config, loader JSON, generated
 * file, artifact). `doctor` = that PLUS the environment (bun
 * runtime, cargo executable).
 */
import {
  bunVersionProblem,
  BFFI_ABI_VERSION,
  buildDeclarations,
  resolveFeatures,
  type ModuleJson,
  joinOut,
  localArtifactPath,
  loadConfigFile,
  validateModule,
  generate,
  checkFullFeatures,
  selectAbi,
  selectProfile,
  type Profile,
  parseFastContract,
  readFullSource,
  parseFullContract,
  type Abi,
  type BffiConfig,
} from "@z2net/bffi";
import { MIN_RUST_VERSION } from "./commands/abi.ts";
import { driftSummary } from "#cli/drift.ts";
import { describeError } from "#cli/output.ts";

/** The outcome of one diagnostic. */
export interface CheckResult {
  id: "bun" | "rustc" | "cargo" | "config" | "manifest" | "generated" | "artifact" | "project";
  /** Human-readable check name. */
  name: string;
  ok: boolean;
  /** Extra context (versions, paths, failure reasons). */
  detail: string;
}

/** The aggregate outcome of a check run. */
export interface CheckRun {
  results: CheckResult[];
  /** Whether every check passed. */
  allOk: boolean;
}

function result(id: CheckResult["id"], name: string, ok: boolean, detail = ""): CheckResult {
  return { id, name, ok, detail };
}

/** Bun runtime satisfies the 1.4.2 floor. */
export function checkBunRuntime(): CheckResult {
  const problem = bunVersionProblem(Bun.version);
  return problem === undefined
    ? result("bun", `bun runtime (${String(Bun.version)})`, true, ">= 1.4.2")
    : result("bun", "bun runtime", false, problem);
}

/** The configured cargo executable responds to `--version`. Uses
 * `Bun.which` first (a missing binary must fail fast, not hang) and
 * caps the spawn with a timeout. */
export function checkCargo(rust: string): CheckResult {
  if (Bun.which(rust) === null) {
    return result(
      "cargo",
      `cargo (${rust})`,
      false,
      "not found in PATH. Install Rust or set rust in .bffi/bffi.json",
    );
  }
  try {
    const proc = Bun.spawnSync([rust, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15000,
    });
    const out = proc.stdout.toString().match(/^cargo [0-9.]+/)?.[0] ?? "version probe completed";
    if (proc.exitCode === null || proc.signalCode) {
      return result(
        "cargo",
        `cargo (${rust})`,
        false,
        proc.signalCode
          ? `terminated by ${proc.signalCode}. Check cargo --version`
          : "spawn timed out after 15s",
      );
    }
    return proc.exitCode === 0
      ? result("cargo", `cargo (${rust})`, true, out)
      : result("cargo", `cargo (${rust})`, false, `exit code ${String(proc.exitCode)}`);
  } catch (error) {
    return result("cargo", `cargo (${rust})`, false, describeError(error));
  }
}

function checkRustMinimum(root: string): CheckResult {
  const name = "Rust compiler";
  const minimum = `>= ${MIN_RUST_VERSION}`;
  try {
    const probe = Bun.spawnSync([process.env.RUSTC ?? "rustc", "--version"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15000,
    });
    const version = /^rustc (\d+\.\d+\.\d+)(?=[ -])/.exec(probe.stdout.toString())?.[1];
    if (probe.exitCode !== 0 || !version) return result("rustc", name, false, `unable to verify ${minimum}`);
    const actual = version.split(".").map(Number);
    const required = MIN_RUST_VERSION.split(".").map(Number);
    let meetsMinimum = true;
    for (const [i, part] of actual.entries()) {
      const minimumPart = required[i];
      if (part === minimumPart) continue;
      meetsMinimum = minimumPart !== undefined && part > minimumPart;
      break;
    }
    return result("rustc", name, meetsMinimum, `${version} (requires ${minimum})`);
  } catch (error) {
    return result("rustc", name, false, `${minimum}: ${describeError(error)}`);
  }
}

/** The config at `<root>/.bffi/bffi.json` loads and validates.
 * Returns the config on success for follow-up checks. */
export async function checkConfig(root: string): Promise<CheckResult & { config?: BffiConfig }> {
  try {
    const config = await loadConfigFile(root);
    return {
      ...result("config", "config (.bffi/bffi.json)", true, `module "${config.module}", v${config.version}`),
      config,
    };
  } catch (error) {
    return result(
      "config",
      "config (.bffi/bffi.json)",
      false,
      `${root}/.bffi/bffi.json - ${describeError(error)}. Fix config or run bffi init in a new project`,
    );
  }
}

/** The loader JSON working file exists and passes schema validation. */
export async function checkLoaderJson(root: string, config: BffiConfig): Promise<CheckResult> {
  const path = joinOut(root, ".bffi", config.files[0] ?? "bffi.api.json");
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return result(
      "manifest",
      "loader JSON",
      false,
      `missing: ${path}. Run bffi build and check crate.emitJsonBin`,
    );
  }
  try {
    if (selectAbi(config.abi) === 2) {
      const projection = (config.profile === "fast-1" ? parseFastContract : parseFullContract)(
        await readFullSource(path),
      );
      checkFullFeatures(projection, config.features);
      return result(
        "manifest",
        "loader JSON",
        true,
        `module "${projection.contract.module}" (${projection.contract.profile})`,
      );
    }
    const module = validateModule(await file.json()) as unknown as ModuleJson;
    if ((module.abiVersion ?? 1) !== BFFI_ABI_VERSION) {
      throw new Error(`ABI version mismatch: expected ${BFFI_ABI_VERSION}, got ${module.abiVersion}`);
    }
    buildDeclarations(module, resolveFeatures(module, config.features));
    return result("manifest", "loader JSON", true, `module "${module.module}"`);
  } catch (error) {
    return result(
      "manifest",
      "loader JSON",
      false,
      `${path} - ${describeError(error)}. Fix descriptors and run bffi build`,
    );
  }
}

/** The generated api.gen.ts matches the manifest (when generation is enabled). */
export async function checkGenerated(root: string, config: BffiConfig, diff = false): Promise<CheckResult> {
  if (config.generate.apiGen === false) {
    return result("generated", "api.gen.ts", true, "generation disabled in config");
  }
  const path = joinOut(root, ".bffi", config.generate.outFile);
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return result("generated", "api.gen.ts", false, `missing: ${path} (run bffi build or bffiGenerate)`);
  }
  try {
    const input = joinOut(root, ".bffi", config.files[0] ?? "bffi.api.json");
    const abi = selectAbi(config.abi);
    const source = abi === 1 ? await Bun.file(input).text() : await readFullSource(input);
    const rendered = generate(source, {
      abi,
      profile: config.profile,
      runtime: config.generate.runtime,
      features: config.features,
    });
    const actual = (await file.text()).replaceAll("\r\n", "\n");
    const matches = actual === rendered;
    const extra = !matches && diff ? `. ${driftSummary(actual, rendered)}` : "";
    return result(
      "generated",
      "api.gen.ts",
      matches,
      matches ? path : `stale: ${path} (run bffi build)${extra}`,
    );
  } catch (error) {
    return result(
      "generated",
      "api.gen.ts",
      false,
      `${path}: ${describeError(error)}. Check permissions and run bffi build`,
    );
  }
}

/** The native artifact exists at the resolved local path. */
export async function checkArtifact(root: string, config: BffiConfig): Promise<CheckResult> {
  if (config.libraryPath !== null) {
    return (await Bun.file(joinOut(root, config.libraryPath)).exists())
      ? result("artifact", "artifact", true, config.libraryPath)
      : result("artifact", "artifact", false, `missing: ${config.libraryPath}. Check libraryPath`);
  }
  const path = localArtifactPath(config, root);
  return (await Bun.file(path).exists())
    ? result("artifact", "artifact", true, path)
    : result("artifact", "artifact", false, `missing: ${path} (run bffi build for ${config.crate.name})`);
}

/** Only compare generated output against a valid manifest. */
async function runChecks(
  root: string,
  doctor: boolean,
  diff: boolean,
  abi?: Abi,
  profile?: Profile,
): Promise<CheckRun> {
  const results: CheckResult[] = doctor ? [checkBunRuntime()] : [];
  const { config, ...status } = await checkConfig(root);
  results.push(status);
  if (config !== undefined) {
    const selected = { ...config, ...selectProfile({ abi, profile }, config) };
    if (doctor && !config.libraryPath) {
      results.push(checkCargo(config.rust));
      results.push(checkRustMinimum(root));
    }
    const loader = await checkLoaderJson(root, selected);
    results.push(loader);
    if (loader.ok) results.push(await checkGenerated(root, selected, diff));
    results.push(await checkArtifact(root, config));
  }
  return { results, allOk: results.every((r) => r.ok) };
}

export function runProjectChecks(
  root: string,
  diff = false,
  abi?: Abi,
  profile?: Profile,
): Promise<CheckRun> {
  return runChecks(root, false, diff, abi, profile);
}

export function runDoctorChecks(root: string, diff = false, abi?: Abi, profile?: Profile): Promise<CheckRun> {
  return runChecks(root, true, diff, abi, profile);
}
