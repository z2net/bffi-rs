// SPDX-License-Identifier: MIT
import { lstatSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { registry, resolveModule } from "./config.ts";
import { busy, directory, guarded, recover, regular } from "./guard.ts";
import { failure, type BffiPluginOptions, type BffiRegistryOptions, type Resolved } from "./types.ts";

export const format = "bffi-snapshot/1";
export const inventory = "snapshot.json";

export function pointerPath(item: Resolved) {
  return join(item.target, "..", item.legacy ? "api.d.ts" : "alias-" + item.alias.slice(5) + ".d.ts");
}

export function current(item: Resolved) {
  const path = pointerPath(item);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (regular(path).size > 256) throw new Error(`foreign declaration pointer ${path}`);
  const match = /^export \* from "\.\/([a-z0-9-]+)\/modules\/([a-f0-9]{64})\/(?:surface|index\.ts)";\n$/.exec(
    readFileSync(path, "utf8"),
  );
  if (!match || match[1] !== basename(item.target)) throw new Error(`foreign declaration pointer ${path}`);
  return match[2];
}

export function filesFor(asset: string, dts: boolean) {
  return [
    "index.ts",
    "bindings.ts",
    "runtime.ts",
    "module.json",
    asset,
    dts ? "surface.d.ts" : asset + ".d.ts",
  ];
}

export function describe(item: Resolved, dir: string, id: string, asset: string, dts: boolean) {
  const files = filesFor(asset, dts).map((name) => {
    const path = join(dir, name);
    regular(path);
    return { name, sha256: new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") };
  });
  return (
    JSON.stringify(
      {
        format,
        id,
        alias: item.alias,
        package: item.package,
        emitter: item.emitter,
        legacy: item.legacy,
        host: basename(item.target),
        assetBase: item.assetBase,
        dts,
        files,
      },
      null,
      2,
    ) + "\n"
  );
}

function prune(item: Resolved, id: string) {
  if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new Error("expected a snapshot id");
  const active = current(item);
  if (!active || active === id || busy(item, id)) throw new Error("no successor or snapshot in use");
  const modules = join(item.target, "modules");
  const dir = join(modules, id);
  directory(modules);
  directory(join(modules, active));
  regular(join(modules, active, "index.ts"));
  directory(dir);
  const info = join(dir, inventory);
  if (regular(info).size > 8192) throw new Error("invalid snapshot inventory");
  const contents = readFileSync(info, "utf8");
  const dts = JSON.parse(contents)?.dts === true;
  // Reconstruct the allowlist from trusted configuration. No path comes
  // from disk metadata, including the names in the inventory itself.
  const asset = id.slice(0, 24) + "-" + basename(item.artifact);
  const names = [...filesFor(asset, dts), inventory];
  if (readdirSync(dir).length !== names.length || describe(item, dir, id, asset, dts) !== contents) {
    throw new Error("unowned or changed snapshot");
  }
  const retired = join(modules, ".retired-" + crypto.randomUUID());
  renameSync(dir, retired);
  for (const name of names) unlinkSync(join(retired, name));
  rmdirSync(retired);
}

/** Offline only. Verify all external users and orphaned Cargo children have stopped. */
export async function maintainBffiCache(
  options: BffiPluginOptions | BffiRegistryOptions,
  alias: string,
  action: { offline: true; remove: string } | { offline: true; recover: string; reader?: string },
) {
  const entry = registry(options).find((item) => item.alias === alias);
  if (!entry || action?.offline !== true)
    throw failure(alias, "configuration", "maintenance", "requires registered alias and offline: true");
  const item = resolveModule(entry);
  try {
    if ("recover" in action) return recover(item, action.recover, action.reader);
    await guarded(item, async () => prune(item, action.remove));
  } catch (cause) {
    throw failure(alias, "package artifact", item.target, cause);
  }
}
