// SPDX-License-Identifier: MIT
import { realpathSync, readFileSync } from "node:fs";
import { isAbsolute, relative as relativePath, resolve } from "node:path";
import { version } from "../../package.json";
import { selectAbi, type Abi } from "#bffi/loader/full-options.ts";
import { validateConfig } from "#bffi/pipeline/config.ts";
import { localArtifactPath } from "#bffi/pipeline/pipeline.ts";
import {
  failure,
  type BffiModule,
  type BffiPluginOptions,
  type BffiRegistryOptions,
  type Registration,
  type Resolved,
} from "./types.ts";

function fields(alias: string, value: object, allowed: string[]) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw failure(alias, "configuration", key, "unsupported option");
  }
}

function directory(alias: string, field: string, path: unknown, relative = false): string {
  if (
    typeof path !== "string" ||
    !path.trim() ||
    path.includes("\0") ||
    (!relative && !isAbsolute(path)) ||
    (process.platform !== "win32" && path.includes("\\")) ||
    (process.platform === "win32" && (/^[a-z]:[^/\\]/i.test(path) || /^[\\/]/.test(path)))
  ) {
    throw failure(
      alias,
      "configuration",
      field,
      relative ? "expected a local path" : "expected an absolute local path",
    );
  }
  return path;
}

function abiOption(alias: string, abi: Abi | undefined): Abi {
  try {
    return selectAbi(abi);
  } catch (cause) {
    throw failure(alias, "configuration", "abi", cause);
  }
}

export function registry(options: BffiPluginOptions | BffiRegistryOptions): Registration[] {
  if (options?.trust !== "explicit")
    throw failure("registry", "configuration", "trust", 'requires trust: "explicit"');
  const assetBase = options.assetBase === undefined ? "module" : options.assetBase;
  if (assetBase !== "module" && assetBase !== "executable" && assetBase !== "embedded") {
    throw failure("registry", "configuration", "assetBase", "expected module, executable or embedded");
  }
  if (
    assetBase === "embedded" &&
    (process.platform !== "linux" || process.arch !== "x64" || !Bun.version.startsWith("1.5."))
  )
    throw failure("registry", "configuration", "assetBase", "embedded requires Linux x64 Bun 1.5.x");
  const local = !("modules" in options);
  fields("registry", options, [
    "trust",
    "abi",
    "assetBase",
    ...(local ? ["crateDir", "name", "binary", "emitJsonBin"] : ["root", "modules"]),
  ]);
  const defaultAbi = abiOption("registry", options.abi);
  const root = local
    ? directory("bffi:local", "crateDir", options.crateDir)
    : directory("registry", "root", options.root);
  const modules: BffiRegistryOptions["modules"] = local
    ? {
        "bffi:local": {
          crateDir: ".",
          package: options.name,
          binary: options.binary,
          emitter: options.emitJsonBin,
        },
      }
    : options.modules;
  if (!modules || typeof modules !== "object")
    throw failure("registry", "configuration", "modules", "expected a registry");
  const entries: readonly (readonly [string, BffiModule])[] = Array.isArray(modules)
    ? modules
    : Object.entries(modules);
  if (!entries.length) throw failure("registry", "configuration", "modules", "empty registry");
  const seen = new Set<string>();
  const result: Registration[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2)
      throw failure("registry", "configuration", "modules", "expected [alias, module]");
    const [alias, item] = entry;
    if (typeof alias !== "string" || !/^bffi:[A-Za-z_][A-Za-z0-9_-]*$/.test(alias)) {
      throw failure(String(alias), "configuration", "alias", "expected bffi:<identifier>");
    }
    if (seen.has(alias.toLowerCase())) throw failure(alias, "configuration", "alias", "duplicate alias");
    seen.add(alias.toLowerCase());
    if (!item || typeof item !== "object")
      throw failure(alias, "configuration", "modules", "missing definition");
    fields(alias, item, ["crateDir", "package", "binary", "emitter", "abi"]);
    for (const key of ["package", "binary", "emitter"] as const) {
      if (typeof item[key] !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(item[key])) {
        throw failure(alias, "configuration", key, "expected an explicit Cargo identifier");
      }
    }
    const crateDir = resolve(root, directory(alias, "crateDir", item.crateDir, true));
    result.push({
      alias,
      crateDir,
      package: item.package,
      binary: item.binary,
      emitter: item.emitter,
      abi: abiOption(alias, item.abi === undefined ? defaultAbi : item.abi),
      assetBase,
      ...(assetBase === "embedded" ? { embeddedRoot: root } : {}),
      local,
    });
  }
  return result;
}

// The single-crate JS path predates Bun DTS. Preserve the typed source
// facade for consumers without ambient Bun types. Never mask compiler errors.
function emitDeclarations(local: boolean, crateDir: string): boolean {
  if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) return false;
  if (!local) return true;
  try {
    Bun.resolveSync("@types/bun/package.json", crateDir);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND") return false;
    throw error;
  }
}

export function resolveModule(item: Registration): Resolved {
  const { alias, binary, package: name, emitter } = item;
  let manifest = resolve(item.crateDir, "Cargo.toml");
  try {
    const crateDir = realpathSync(item.crateDir);
    manifest = resolve(crateDir, "Cargo.toml");
    if (item.embeddedRoot) {
      const path = relativePath(realpathSync(item.embeddedRoot), crateDir);
      if (path === ".." || path.startsWith("../") || isAbsolute(path) || realpathSync(manifest) !== manifest)
        throw new Error("embedded crate and manifest must be inside project root");
    }
    const data = Bun.TOML.parse(readFileSync(manifest, "utf8")) as {
      package?: { name?: string };
      lib?: { name?: string; "crate-type"?: string[] };
    };
    if (data.package?.name !== name) throw new Error(`expected package ${name}, found ${data.package?.name}`);
    const kinds = data.lib?.["crate-type"];
    if (
      (data.lib?.name ?? name.replaceAll("-", "_")) !== binary ||
      !Array.isArray(kinds) ||
      !kinds.includes("cdylib")
    ) {
      throw new Error(`binary: expected [lib] cdylib ${binary}`);
    }
    const targetDir = `target/bffi-plugin/${process.platform}-${process.arch}`;
    const config = validateConfig({
      bffi: 1,
      abi: item.abi,
      module: binary,
      version,
      crate: { dir: ".", name, binary, emitJsonBin: emitter, targetDir },
      files: [`plugin-${crypto.randomUUID()}.json`],
    });
    return {
      ...item,
      crateDir,
      manifest,
      emitDts: item.assetBase === "embedded" || emitDeclarations(item.local, crateDir),
      config,
      target: resolve(crateDir, targetDir),
      artifact: localArtifactPath(config, crateDir),
    };
  } catch (cause) {
    throw failure(alias, "resolve", manifest, cause);
  }
}
