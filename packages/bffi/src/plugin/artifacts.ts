// SPDX-License-Identifier: MIT
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { version } from "../../package.json";
import { declarations, facade } from "./bindings.ts";
import { failure, type Resolved, type Snapshot } from "./types.ts";

export async function nativeBytes(item: Resolved) {
  try {
    return await Bun.file(item.artifact).bytes();
  } catch (cause) {
    throw failure(
      item.alias,
      "package artifact",
      item.artifact,
      new Error(`expected host cdylib, check Cargo target overrides: ${String(cause)}`, { cause }),
    );
  }
}

// Keep the generated declaration imports local even when Bun DTS resolves
// the runtime to workspace source files outside the snapshot.
const runtime = 'export { initializeLib, makeLibDisposer, bindJsCallback } from "@z2net/bffi";\n';

export function snapshotId(item: Resolved, snapshot: Snapshot) {
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        version,
        Bun.version,
        process.platform,
        process.arch,
        item.alias,
        item.legacy,
        item.emitDts,
        item.package,
        item.binary,
        item.emitter,
        item.assetBase,
        runtime,
        snapshot.metadata,
        snapshot.bindings,
        facade(item, basename(item.artifact)),
      ]),
    )
    .update(snapshot.bytes)
    .digest("hex");
}

async function commit(item: Resolved, snapshot: Snapshot, id: string) {
  const { alias, target } = item;
  const root = join(target, "..");
  const modules = join(target, "modules");
  const asset = id.slice(0, 24) + "-" + basename(item.artifact);
  const dir = join(modules, id);
  const entry = join(dir, "index.ts");
  const pointer = join(root, item.legacy ? "api.d.ts" : "alias-" + alias.slice(5) + ".d.ts");
  await mkdir(modules, { recursive: true });
  const stage = await mkdtemp(join(modules, ".stage-"));
  const temp = pointer + "." + crypto.randomUUID() + ".tmp";
  try {
    await writeFile(join(stage, "runtime.ts"), runtime);
    const source = facade(item, asset);
    const staged = join(stage, "index.ts");
    await writeFile(staged, source);
    await writeFile(join(stage, "bindings.ts"), snapshot.bindings);
    await writeFile(join(stage, "module.json"), snapshot.metadata);
    await writeFile(join(stage, asset), snapshot.bytes);
    const dts = await declarations(item, staged, asset);
    if (dts !== undefined) await writeFile(join(stage, "surface.d.ts"), dts);
    else await writeFile(join(stage, asset + ".d.ts"), "declare const file: string; export default file;\n");
    const path = "./" + basename(target) + "/modules/" + id + (dts === undefined ? "/index.ts" : "/surface");
    await writeFile(temp, `export * from "${path}";\n`);
    // Commit an immutable directory before atomically publishing the type pointer.
    if (await Bun.file(entry).exists()) {
      for (const file of [
        nameForTypes(dts, asset),
        "module.json",
        "runtime.ts",
        "index.ts",
        "bindings.ts",
        asset,
      ]) {
        if (
          !Bun.deepEquals(await Bun.file(join(stage, file)).bytes(), await Bun.file(join(dir, file)).bytes())
        ) {
          throw new Error(`snapshot mismatch at ${join(dir, file)}; remove the damaged cache`);
        }
      }
    } else await rename(stage, dir);
    await rename(temp, pointer);
    return { path: entry };
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(temp, { force: true });
  }
}

function nameForTypes(dts: string | undefined, asset: string) {
  return dts === undefined ? asset + ".d.ts" : "surface.d.ts";
}

export async function publish(item: Resolved, snapshot: Snapshot, id: string) {
  try {
    return await commit(item, snapshot, id);
  } catch (cause) {
    if (cause instanceof Error && "stage" in cause) throw cause;
    throw failure(item.alias, "package artifact", item.target, cause);
  }
}
