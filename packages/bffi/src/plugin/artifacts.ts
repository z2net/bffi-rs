// SPDX-License-Identifier: MIT
import { mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { version } from "../../package.json";
import { assetName, current, describe, filesFor, format, inventory, pointerPath } from "./cache.ts";
import { busy, directory, regular } from "./guard.ts";
import { declarations, facade } from "./bindings.ts";
import { failure, type Resolved, type Snapshot } from "./types.ts";

export async function nativeBytes(item: Resolved) {
  try {
    const file = Bun.file(item.artifact);
    const stat = lstatSync(item.artifact);
    if (!stat.isFile() || !stat.size) throw new Error("expected a nonempty regular host cdylib");
    if (item.assetBase === "embedded" && stat.size > 16 * 1024 * 1024)
      throw new Error("expected an embedded asset of 1 byte to 16 MiB");
    return await file.bytes();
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
function runtime(item: Resolved) {
  if (item.profile === "fast-1")
    return 'export { prepareFastBinding, type FastApi, type FastLoadOptions, type FastTypes } from "@z2net/bffi";\n';
  return item.abi === 2
    ? 'export { prepareFullBinding, type FullApi, type FullLoadOptions, type FullTypes } from "@z2net/bffi";\n'
    : 'export { initializeLib, makeLibDisposer, bindJsCallback } from "@z2net/bffi";\n';
}

export function buildIdentity(item: Resolved) {
  return [
    item.abi,
    item.abi === 2 ? (item.profile ?? "full-1") : "v1",
    item.package,
    item.binary,
    item.emitter,
    basename(item.target),
    item.config.rust,
    item.config.debug,
    "--release",
    process.env.RUSTFLAGS,
    process.env.CARGO_ENCODED_RUSTFLAGS,
  ];
}

export function snapshotId(item: Resolved, snapshot: Snapshot) {
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        format,
        version,
        Bun.version,
        process.platform,
        process.arch,
        item.alias,
        item.local,
        item.emitDts,
        ...buildIdentity(item),
        item.assetBase,
        runtime(item),
        snapshot.contractHash,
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
  const modules = join(target, "modules");
  const asset = assetName(item, id);
  const dir = join(modules, id);
  const entry = join(dir, "index.ts");
  const pointer = pointerPath(item);
  const previous = current(item)?.id;
  if (previous && previous !== id && busy(item, previous))
    throw new Error(`active snapshot ${previous} in use, retry after bundling`);
  directory(modules, true);
  const stage = await mkdtemp(join(modules, ".stage-"));
  const temp = join(stage, "pointer.tmp");
  const scratch = join(stage, "snapshot");
  let moved = false;
  try {
    directory(scratch, true);
    await writeFile(join(scratch, "runtime.ts"), runtime(item));
    const digest = new Bun.CryptoHasher("sha256").update(snapshot.bytes).digest("hex");
    const source = facade(item, asset, id, digest, snapshot.bytes.length);
    const staged = join(scratch, "index.ts");
    await writeFile(staged, source);
    await writeFile(join(scratch, "bindings.ts"), snapshot.bindings);
    await writeFile(join(scratch, "module.json"), snapshot.metadata);
    await writeFile(join(scratch, asset), snapshot.bytes);
    const dts = await declarations(item, staged, asset);
    if (dts !== undefined) await writeFile(join(scratch, "surface.d.ts"), dts);
    else
      await writeFile(join(scratch, asset + ".d.ts"), "declare const file: string; export default file;\n");
    const path = "./" + basename(target) + "/modules/" + id + (dts === undefined ? "/index.ts" : "/surface");
    await writeFile(join(scratch, inventory), describe(item, scratch, id, asset, item.emitDts));
    await writeFile(temp, `export * from "${path}";\n`, { flag: "wx" });
    // Commit an immutable directory before atomically publishing the type pointer.
    if (lstatSync(dir, { throwIfNoEntry: false })) {
      directory(dir);
      for (const file of [...filesFor(asset, item.emitDts), inventory]) {
        regular(join(dir, file));
        if (
          !Bun.deepEquals(
            await Bun.file(join(scratch, file)).bytes(),
            await Bun.file(join(dir, file)).bytes(),
          )
        ) {
          throw new Error(`snapshot mismatch at ${join(dir, file)}; remove the damaged cache`);
        }
      }
    } else {
      await rename(scratch, dir);
      moved = true;
    }
    if (previous !== id) await rename(temp, pointer);
    return {
      path: entry,
      artifact: {
        ...(item.profile === "fast-1" ? { profile: item.profile, contractHash: snapshot.contractHash } : {}),
        alias,
        id,
        pointer,
        manifest: join(dir, inventory),
        asset: join(dir, asset),
        declaration: join(dir, item.emitDts ? "surface.d.ts" : "index.ts"),
      },
    };
  } finally {
    await rm(temp, { force: true });
    if (!moved && lstatSync(scratch, { throwIfNoEntry: false })) {
      directory(scratch);
      for (const name of [...filesFor(asset, item.emitDts), inventory])
        await rm(join(scratch, name), { force: true });
      await rmdir(scratch);
    }
    await rmdir(stage);
  }
}

export async function publish(item: Resolved, snapshot: Snapshot, id: string) {
  try {
    return await commit(item, snapshot, id);
  } catch (cause) {
    if (cause instanceof Error && "stage" in cause) throw cause;
    throw failure(item.alias, "package artifact", item.target, cause);
  }
}
