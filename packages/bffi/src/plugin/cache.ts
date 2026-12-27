// SPDX-License-Identifier: MIT
import { lstatSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { registry, resolveModule } from "./config.ts";
import { busy, directory, guarded, recover, regular } from "./guard.ts";
import { failure, type BffiPluginOptions, type BffiRegistryOptions, type Resolved } from "./types.ts";

export const format = "bffi-snapshot/2";
const legacyFormat = "bffi-snapshot/1";
export const inventory = "snapshot.json";

export function pointerPath(item: Resolved) {
  return join(item.target, "..", item.local ? "api.d.ts" : "alias-" + item.alias.slice(5) + ".d.ts");
}

export function current(item: Resolved) {
  const path = pointerPath(item);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (regular(path).size > 256) throw new Error(`foreign declaration pointer ${path}`);
  const match = /^export \* from "\.\/([a-z0-9-]+)\/modules\/([a-f0-9]{64})\/(surface|index\.ts)";\n$/.exec(
    readFileSync(path, "utf8"),
  );
  const [, host, id, declaration] = match ?? [];
  if (host !== basename(item.target) || !id || !declaration)
    throw new Error(`foreign declaration pointer ${path}`);
  return { id, declaration };
}

export function assetName(item: Resolved, id: string) {
  return id.slice(0, 24) + "-" + basename(item.artifact);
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

export function describe(
  item: Resolved,
  dir: string,
  id: string,
  asset: string,
  dts: boolean,
  schema = format,
) {
  const files = filesFor(asset, dts).map((name) => {
    const path = join(dir, name);
    regular(path);
    return { name, sha256: new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") };
  });
  return (
    JSON.stringify(
      {
        format: schema,
        id,
        alias: item.alias,
        package: item.package,
        emitter: item.emitter,
        legacy: item.local,
        ...(schema === format
          ? { abi: item.abi, profile: item.abi === 2 ? (item.profile ?? "full-1") : "v1" }
          : {}),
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

function validatedFiles(item: Resolved, dir: string, id: string, declaration?: string) {
  directory(dir);
  const info = join(dir, inventory);
  if (regular(info).size > 8192) throw new Error("invalid snapshot inventory");
  const contents = readFileSync(info, "utf8");
  const metadata = JSON.parse(contents) as {
    dts?: unknown;
    assetBase?: unknown;
    format?: unknown;
    abi?: unknown;
    profile?: unknown;
  } | null;
  const schema = metadata?.format;
  const abi = schema === legacyFormat ? 1 : metadata?.abi;
  if ((schema !== format && schema !== legacyFormat) || (abi !== 1 && abi !== 2))
    throw new Error("invalid snapshot profile");
  const dts = metadata?.dts === true;
  const assetBase = metadata?.assetBase;
  if (assetBase !== "module" && assetBase !== "executable" && assetBase !== "embedded")
    throw new Error("invalid snapshot asset base");
  // A successor can use another supported packaging mode. Derive all
  // paths from the trusted configuration and validate its complete inventory.
  const profile = metadata?.profile;
  if (abi === 2 && profile !== "full-1" && profile !== "fast-1") throw new Error("invalid snapshot profile");
  // An older snapshot can attest the previous Cargo alias during a profile switch.
  const expected: Resolved = {
    ...item,
    abi,
    profile: profile === "fast-1" ? "fast-1" : undefined,
    assetBase: declaration ? assetBase : item.assetBase,
  };
  if (declaration && declaration !== (dts ? "surface" : "index.ts"))
    throw new Error("successor declaration does not match its inventory");
  const asset = assetName(item, id);
  const names = [...filesFor(asset, dts), inventory];
  if (
    readdirSync(dir).length !== names.length ||
    describe(expected, dir, id, asset, dts, schema) !== contents
  ) {
    throw new Error("unowned or changed snapshot");
  }
  return names;
}

export function currentAsset(item: Resolved) {
  const active = current(item);
  if (!active) return;
  const modules = join(item.target, "modules");
  directory(modules);
  const dir = join(modules, active.id);
  validatedFiles(item, dir, active.id, active.declaration);
  return join(dir, assetName(item, active.id));
}

function prune(item: Resolved, id: string) {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new Error("expected a snapshot id");
  const active = current(item);
  if (!active || active.id === id || busy(item, id)) throw new Error("no successor or snapshot in use");
  const modules = join(item.target, "modules");
  const dir = join(modules, id);
  directory(modules);
  validatedFiles(item, join(modules, active.id), active.id, active.declaration);
  const names = validatedFiles(item, dir, id);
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
