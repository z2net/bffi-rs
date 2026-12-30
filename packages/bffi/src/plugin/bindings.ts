// SPDX-License-Identifier: MIT
import { writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { embedded } from "./embedded.ts";
import { parseProfile } from "#bffi/codegen/full.ts";
import { renderFullModule } from "#bffi/codegen/render-full.ts";
import { renderModule } from "#bffi/codegen/generate.ts";
import { validateModule } from "#bffi/codegen/schema.ts";
import { readFullSource } from "#bffi/inspect/full.ts";
import { BFFI_ABI_VERSION } from "#bffi/loader/loader.ts";
import { failure, type Resolved } from "./types.ts";

export async function generate(item: Resolved, file: string) {
  let metadata: string;
  try {
    metadata = item.abi === 2 ? await readFullSource(file) : await Bun.file(file).text();
  } catch (cause) {
    throw failure(item.alias, "emit JSON", file, cause);
  }
  let contractHash: string;
  let render: () => string;
  try {
    if (item.abi === 2) {
      const projection = parseProfile(metadata, item.profile ?? "full-1");
      contractHash = projection.contract.contractHash;
      render = () => renderFullModule(projection, "./runtime.ts");
    } else {
      const json: unknown = JSON.parse(metadata);
      const schema = validateModule(json);
      if (
        !("abiVersion" in schema) ||
        schema.abiVersion !== BFFI_ABI_VERSION ||
        !("exportsHash" in schema) ||
        typeof schema.exportsHash !== "string"
      ) {
        throw new Error(`expected abiVersion ${BFFI_ABI_VERSION} and exportsHash`);
      }
      contractHash = schema.exportsHash;
      render = () => renderModule(json);
    }
  } catch (cause) {
    throw failure(
      item.alias,
      "validate schema",
      file,
      new Error(`invalid loader JSON from ${item.emitter}: ${String(cause)}`, { cause }),
    );
  }
  try {
    return { metadata, contractHash, bindings: render() };
  } catch (cause) {
    throw failure(item.alias, "generate bindings", file, cause);
  }
}

const fullSurface = `import { load, type Api } from "./bindings.ts";
export { contract, type Api, type Types } from "./bindings.ts";
export function open(): Api {
  return openAsset(load);
}
`;

const legacySurface = `import { createApiFromJson, moduleJson, type Api } from "./bindings.ts";
import { initializeLib, makeLibDisposer, bindJsCallback } from "./runtime.ts";
export type { Api } from "./bindings.ts";
type Callbacks = ReturnType<typeof makeLibDisposer> & {
  bind(sig: Parameters<typeof bindJsCallback>[1], fn: Parameters<typeof bindJsCallback>[2]): ReturnType<typeof bindJsCallback>;
};
export function open(): Api {
  return openAsset(createApiFromJson);
}
export function openCallbacks(): Callbacks {
  const lib = openAsset(path => initializeLib(moduleJson, path, { callbacks: true }));
  return { ...makeLibDisposer(lib), bind: (sig, fn) => bindJsCallback(lib, sig, fn) };
}
`;

export function facade(item: Resolved, asset: string, id = "", digest = "", size = 0) {
  const base = item.assetBase === "executable" ? "Bun.pathToFileURL(process.execPath)" : "import.meta.url";
  const install = item.assetBase === "embedded";
  const source = install
    ? embedded(asset, id, digest, size)
    : `import nativeFile from "./${asset}" with { type: "file" };
import { lstatSync, readFileSync } from "node:fs";
function verifiedSidecar(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size !== ${size} ||
      new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") !== "${digest}")
    throw new Error("sidecar integrity mismatch");
  return path;
}`;
  const path = install ? "installedPath()" : `Bun.fileURLToPath(new URL(nativeFile, ${base}))`;
  const verified = install ? "path" : "verifiedSidecar(path)";
  return `${source}
function openAsset<T>(create: (path: string) => T): T {
  let path = ${JSON.stringify(asset)};
  try {
    path = ${path};
    return create(${verified});
  } catch (cause) {
    throw Object.assign(new Error("bffi plugin ${item.alias} [load library] " + path + ": " + String(cause), { cause }), { stage: "load library" });
  }
}
${item.abi === 2 ? fullSurface : legacySurface}`;
}

export async function declarations(item: Resolved, entry: string, asset: string) {
  if (!item.emitDts) return undefined;
  // Bun DTS understands type:file, but needs the type of a base64 import.
  // Keep this shim in the private staging area only during type generation.
  const shim = join(dirname(entry), asset + ".d.ts");
  let created = false;
  try {
    if (item.assetBase === "embedded") {
      await writeFile(shim, "declare const data: string; export default data;\n", { flag: "wx" });
      created = true;
    }
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      dts: true,
      external: ["./runtime.ts", "./bindings.ts", "./" + asset],
    });
    const dts = result.outputs.find(
      (output) => output.path === "index.d.ts" || output.path === "./index.d.ts",
    );
    if (!dts) throw new Error("Bun DTS did not emit a declaration");
    return await dts.text();
  } catch (cause) {
    const detail = cause instanceof AggregateError ? cause.errors.map(String).join("\n") : String(cause);
    throw failure(item.alias, "generate bindings", entry, new Error(detail, { cause }));
  } finally {
    if (created) await unlink(shim);
  }
}
