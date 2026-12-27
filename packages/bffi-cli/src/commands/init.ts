/** `bffi init [--root <dir>] [--module <m>] [--crate-dir <d>]
 * [--crate-name <n>] [--binary <b>] [--abi 1|2] [--profile full-1|fast-1]`: scaffolds `.bffi/bffi.json`
 * plus a minimal Rust crate (cdylib + emit-json). Refuses to
 * overwrite existing configuration or Rust sources. */
import { mkdir, lstat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import packageJson from "../../package.json";
import {
  CONFIG_VERSION,
  defineConfig,
  joinOut,
  selectProfile,
  type Profile,
  validateFullModuleName,
  type Abi,
} from "@z2net/bffi";
import { flagString, parseArgs } from "#cli/args.ts";
import { profileFlag, abiFlag, MIN_RUST_VERSION } from "./abi.ts";
import { EXIT, writeErr, writeOut } from "#cli/output.ts";

// CLI and runtime can be released independently; scaffold the pinned stack.
const STACK_VERSION = packageJson.dependencies["@z2net/bffi"];

export const usage = `bffi init [--root <dir>] [--module <m>] [--crate-dir <d>] [--crate-name <n>] [--binary <b>] [--abi 1|2] [--profile full-1|fast-1]`;

export async function init(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const requested = profileFlag(args);
  const { abi } = selectProfile({ abi: abiFlag(args), profile: requested });
  const root = joinOut(process.cwd(), flagString(args, "root") ?? ".");
  const module = flagString(args, "module") ?? "native";
  const crateDir = flagString(args, "crate-dir") ?? module;
  const crateName = flagString(args, "crate-name") ?? `bffi-${module}`;
  const binary = flagString(args, "binary") ?? crateName.replaceAll("-", "_");

  // These names become Cargo/Rust identifiers or Rust string literals.
  // Reject invalid input before creating any files.
  if (
    !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(module) ||
    !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(crateName) ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(binary) ||
    /^(?:as|break|const|continue|crate|else|enum|extern|false|fn|for|if|impl|in|let|loop|match|mod|move|mut|pub|ref|return|self|Self|static|struct|super|trait|true|type|unsafe|use|where|while|async|await|dyn|abstract|become|box|do|final|macro|override|priv|typeof|unsized|virtual|yield|try|gen|_)$/.test(
      binary,
    )
  ) {
    writeErr(
      "init: module, crate-name and binary must be valid names; binary must be a non-keyword Rust identifier",
    );
    return EXIT.fail;
  }
  if (abi === 2) {
    try {
      validateFullModuleName(module);
    } catch {
      writeErr("init: full-1 module must be a safe JavaScript identifier (up to 128 ASCII characters)");
      return EXIT.fail;
    }
  }
  const emitJsonName = `${binary}_emit_json`;
  const bffiDir = joinOut(root, ".bffi");
  const configPath = joinOut(bffiDir, "bffi.json");
  if (await exists(configPath)) {
    writeErr(
      `init: config already exists: ${configPath} (not overwritten). Run bffi check or choose another --root`,
    );
    return EXIT.fail;
  }

  const config = defineConfig({
    bffi: CONFIG_VERSION,
    abi,
    ...(requested ? { profile: requested } : {}),
    version: STACK_VERSION,
    module,
    os: "auto",
    debug: false,
    bun: "bun",
    rust: "cargo",
    crate: { dir: crateDir, name: crateName, binary, emitJsonBin: emitJsonName },
    generate: { apiGen: true, outFile: "api.gen.ts" },
    files: ["bffi.api.json", "api.gen.ts"],
    libraryPath: null,
  });
  const files = scaffoldFiles(root, crateDir, crateName, binary, module, abi, requested);
  // Preflight all sources before writing anything. Existing .gitignore
  // files are left untouched, including a project's own ignore policy.
  for (const [path] of files) {
    if (await exists(path)) {
      writeErr(`init: file already exists: ${path} (not overwritten). Choose another --root or --crate-dir`);
      return EXIT.fail;
    }
  }
  for (const [path, content] of files) {
    await writeNew(path, content);
  }
  for (const [path, content] of [
    [joinOut(root, crateDir, ".gitignore"), "target/\n"],
    [joinOut(bffiDir, ".gitignore"), "bffi.api.json\napi.gen.ts\n"],
  ] as const) {
    if (!(await exists(path))) {
      await writeNew(path, content);
    }
  }
  await writeNew(configPath, `${JSON.stringify(config, null, 2)}\n`);

  writeOut(`init: created ${configPath}`);
  writeOut("init: next - implement your crate surface, then: bun bffi build");
  return EXIT.ok;
}

/** Writes the minimal crate skeleton: Cargo.toml (cdylib), lib.rs
 * with one sample `#[bffi]` function, module_def.rs and the
 * emit-json bin. */
function scaffoldFiles(
  root: string,
  crateDir: string,
  crateName: string,
  binary: string,
  module: string,
  abi: Abi,
  profile?: Profile,
): [string, string][] {
  const crateRoot = joinOut(root, crateDir);
  const emitJsonName = `${binary}_emit_json`;
  const libIdent = binary;

  const cargoToml = `[package]
name = "${crateName}"
version = "0.1.0"
edition = "2024"
rust-version = "${MIN_RUST_VERSION}"
license = "MIT"

[lib]
name = "${binary}"
crate-type = ["cdylib", "rlib"]

[[bin]]
name = "${emitJsonName}"
path = "src/bin/emit_json.rs"

[dependencies]
bffi = "=${STACK_VERSION}"
${abi === 2 ? 'sha2 = "0.10"\n' : ""}
# REQUIRED by the bffi boundary policy: release shims wrap every
# export in catch_unwind, which only works with unwinding panics.
# panic = "abort" here would abort the whole Bun host process on
# the first Rust panic. bffi doctor checks this.
[profile.release]
panic = "unwind"
`;

  const libRs =
    abi === 2
      ? `//! Sample ${profile ?? "full-1"} crate scaffolded by bffi init.
pub mod exports {${
          profile === "fast-1"
            ? `
    #[bffi::bffi_export]
    pub fn add(a:u32,b:u32)->u32 { a.wrapping_add(b) }`
            : ""
        }
    #[bffi::bffi_export]
    pub fn hello() -> String {
        "hello from bffi".to_owned()
    }
}

use sha2::{Digest, Sha256};

fn sha256(source: &[u8]) -> [u8; 32] {
    Sha256::digest(source).into()
}

bffi::bffi_module!(${profile === "fast-1" ? '\n    profile = "fast-1",' : ""}
    module = "${module}", id = "${module}", sha256 = sha256,
    functions = [${profile === "fast-1" ? "exports::add, " : ""}exports::hello], types = [], classes = [], callbacks = []
);
`
      : `//! Sample crate scaffolded by \`bffi init\`. Replace the sample
//! function with your real surface, aggregate it in \`module_def\`,
//! and keep the emit-json bin (it writes .bffi/bffi.api.json).

pub mod module_def;

bffi::bffi_runtime_abi!(module = crate::module_def::MODULE);

/// Sample export: replace with your surface.
#[bffi::bffi]
pub fn hello() -> String {
    "hello from bffi".to_owned()
}
`;

  const moduleDef = `use bffi::{FunctionDef, ModuleDef};

pub const FUNCTIONS: &[FunctionDef] = &[crate::bffi_meta_hello::FUNCTION];

pub const MODULE: ModuleDef = ModuleDef {
    name: "${module}",
    fns: FUNCTIONS,
    classes: &[],
    records: &[],
    enums: &[],
    errors: &[],
};
`;

  const emitJson = `fn main() {
    let Some(path) = std::env::args_os().nth(1).map(std::path::PathBuf::from) else {
        eprintln!("usage: emit-json <output-path>");
        std::process::exit(2);
    };
    if let Err(error) = ${
      abi === 2
        ? `${libIdent}::module_def::emit(&path)`
        : `bffi::build::loader_json::write_to_file(&${libIdent}::module_def::MODULE, &path)`
    }
    {
        eprintln!("emit-json: {error}");
        std::process::exit(1);
    }
    println!("written {}", path.display());
}
`;
  return [
    [joinOut(crateRoot, "Cargo.toml"), cargoToml],
    [joinOut(crateRoot, "src", "lib.rs"), libRs],
    ...(abi === 1
      ? [[joinOut(crateRoot, "src", "module_def.rs"), moduleDef] satisfies [string, string]]
      : []),
    [joinOut(crateRoot, "src", "bin", "emit_json.rs"), emitJson],
  ];
}

/** lstat detects existing dangling symlinks and directories too. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return false;
    throw error;
  }
}

/** Exclusive creation avoids clobbering even concurrent writers. Bun
 * implements these filesystem primitives; no Node runtime is required. */
async function writeNew(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { flag: "wx" });
}
