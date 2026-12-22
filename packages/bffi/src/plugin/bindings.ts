// SPDX-License-Identifier: MIT
import { renderModule } from "#bffi/codegen/generate.ts";
import { validateModule } from "#bffi/codegen/schema.ts";
import { BFFI_ABI_VERSION } from "#bffi/loader/loader.ts";
import { failure, type Resolved } from "./types.ts";

export async function generate(item: Resolved, file: string) {
  let metadata: string;
  try {
    metadata = await Bun.file(file).text();
  } catch (cause) {
    throw failure(item.alias, "emit JSON", file, cause);
  }
  let json: unknown;
  try {
    json = JSON.parse(metadata);
    const schema = validateModule(json);
    if (
      !("abiVersion" in schema) ||
      schema.abiVersion !== BFFI_ABI_VERSION ||
      !("exportsHash" in schema) ||
      typeof schema.exportsHash !== "string"
    ) {
      throw new Error(`expected abiVersion ${BFFI_ABI_VERSION} and exportsHash`);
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
    return { metadata, bindings: renderModule(json) };
  } catch (cause) {
    throw failure(item.alias, "generate bindings", file, cause);
  }
}

// The callback ABI is opt-in. Open it only when requested and leave thread
// registration and disposal to the same loader used by the generated API.
export function facade(item: Resolved, asset: string) {
  const base = item.assetBase === "executable" ? "Bun.pathToFileURL(process.execPath)" : "import.meta.url";
  return `import nativeFile from "./${asset}" with { type: "file" };
import { createApiFromJson, moduleJson, type Api } from "./bindings.ts";
import { initializeLib, makeLibDisposer, bindJsCallback } from "./runtime.ts";
export type { Api } from "./bindings.ts";
type Callbacks = ReturnType<typeof makeLibDisposer> & {
  bind(sig: Parameters<typeof bindJsCallback>[1], fn: Parameters<typeof bindJsCallback>[2]): ReturnType<typeof bindJsCallback>;
};
function load<T>(create: (path: string) => T): T {
  const path = Bun.fileURLToPath(new URL(nativeFile, ${base}));
  try {
    return create(path);
  } catch (cause) {
    throw Object.assign(new Error("bffi plugin ${item.alias} [load library] " + path + ": " + String(cause), { cause }), { stage: "load library" });
  }
}
export function open(): Api {
  return load(createApiFromJson);
}
export function openCallbacks(): Callbacks {
  const lib = load(path => initializeLib(moduleJson, path, { callbacks: true }));
  return { ...makeLibDisposer(lib), bind: (sig, fn) => bindJsCallback(lib, sig, fn) };
}
`;
}

export async function declarations(item: Resolved, entry: string, asset: string) {
  if (!item.emitDts) return undefined;
  try {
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
  }
}
