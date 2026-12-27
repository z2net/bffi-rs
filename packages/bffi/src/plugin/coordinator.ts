// SPDX-License-Identifier: MIT
import { lstatSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { directory, guarded, pin } from "./guard.ts";
import { basename, dirname, join } from "node:path";
import { buildCrate } from "#bffi/pipeline/build.ts";
import { buildIdentity, nativeBytes, publish, snapshotId } from "./artifacts.ts";
import { currentAsset } from "./cache.ts";
import { generate } from "./bindings.ts";
import { failure, type Resolved, type Snapshot } from "./types.ts";

// Coalesce identical requests. A different configuration queues behind the
// last writer of this directory, even if the previous operation failed.
export function coordinator<T>() {
  const pending = new Map<string, Promise<T>>();
  const writers = new Map<string, Promise<T>>();
  return (target: string, key: string, run: () => Promise<T>): Promise<T> => {
    const id = JSON.stringify([target, key]);
    const existing = pending.get(id);
    if (existing) return existing;
    const task = Promise.resolve(writers.get(target))
      .then(run, run)
      .finally(() => {
        pending.delete(id);
        if (writers.get(target) === task) writers.delete(target);
      });
    pending.set(id, task);
    writers.set(target, task);
    return task;
  };
}

// Only remove a verified Cargo release alias, never an arbitrary file
// placed at its expected path. Cargo may hard-link or copy its deps output.
async function dropReleaseAlias(item: Resolved) {
  const path = item.artifact;
  const parent = dirname(path);
  if (!lstatSync(parent, { throwIfNoEntry: false })) return;
  directory(parent);
  const alias = lstatSync(path, { throwIfNoEntry: false });
  if (!alias) return;
  const deps = join(parent, "deps");
  const source = join(deps, basename(path));
  const hasDeps = lstatSync(deps, { throwIfNoEntry: false });
  if (hasDeps) directory(deps);
  const original = hasDeps && lstatSync(source, { throwIfNoEntry: false });
  // Running the emitter can rebuild deps without updating the release alias.
  // In that case (or with external intermediates) require an exact match
  // against the fully verified, previously published snapshot.
  const matches = (reference?: string) => !!reference && readFileSync(reference).equals(readFileSync(path));
  if (
    !alias.isFile() ||
    (original && !original.isFile()) ||
    !(
      (original && alias.ino && alias.ino === original.ino && alias.dev === original.dev) ||
      (original && matches(source)) ||
      matches(currentAsset(item))
    )
  ) {
    throw new Error(`unrecognized Cargo release alias ${path}`);
  }
  await rm(path);
}

async function compile(item: Resolved): Promise<Snapshot> {
  const { crateDir, config } = item;
  const input = join(crateDir, ".bffi", config.files[0] ?? "bffi.api.json");
  let started = false;
  try {
    directory(join(crateDir, ".bffi"), true);
    if (lstatSync(input, { throwIfNoEntry: false })) throw new Error("emitter scratch path already exists");
    await dropReleaseAlias(item);
    started = true;
    await buildCrate(config, { root: crateDir });
    return { ...(await generate(item, input)), bytes: await nativeBytes(item) };
  } catch (cause) {
    if (cause instanceof Error && "stage" in cause) throw cause;
    const emit = cause instanceof Error && cause.message.startsWith("cargo emit-json");
    throw failure(
      item.alias,
      emit ? "emit JSON" : "cargo build",
      emit ? item.emitter + " " + input : item.manifest,
      cause,
    );
  } finally {
    if (started) await rm(input, { force: true });
  }
}

type Publication = Awaited<ReturnType<typeof publish>>;
type Pinned = Publication & { release: () => void };
const schedule = coordinator<Map<string, Pinned>>();
const batches = new Map<string, { token: string; requests: Map<string, Resolved> }>();

// Different aliases of a single native request share Cargo and metadata.
// Seal the batch after compilation. Later generations queue behind publication.
async function buildBatch(item: Resolved, requests: Map<string, Resolved>, seal: () => void) {
  const outputs = new Map<string, Pinned>();
  try {
    await guarded(item, async () => {
      const snapshot = await compile(item);
      seal();
      const published = new Map<string, Publication>();
      for (const [token, registration] of requests) {
        const id = snapshotId(registration, snapshot);
        const output = published.get(id) ?? (await publish(registration, snapshot, id));
        published.set(id, output);
        outputs.set(token, { ...output, release: pin(registration, id) });
      }
    });
    return outputs;
  } catch (cause) {
    for (const output of outputs.values()) output.release();
    throw cause;
  } finally {
    seal();
  }
}

export async function prepare(item: Resolved) {
  const { alias, crateDir } = item;
  if (!Bun.which(item.config.rust, { cwd: crateDir })) {
    throw failure(
      alias,
      "cargo build",
      item.manifest,
      "cargo not found on PATH. Install Rust and check cargo --version",
    );
  }
  try {
    Bun.resolveSync("@z2net/bffi", crateDir);
  } catch (cause) {
    throw failure(
      alias,
      "resolve",
      crateDir,
      new Error("install @z2net/bffi where this crate can resolve it", { cause }),
    );
  }
  if (item.emitDts) {
    try {
      Bun.resolveSync("@types/bun/package.json", crateDir);
    } catch (cause) {
      throw failure(
        alias,
        "generate bindings",
        crateDir,
        new Error("run bun add -d @types/bun@1.5.0 and include bun in compilerOptions.types", { cause }),
      );
    }
  }
  const key = JSON.stringify([
    item.manifest,
    ...buildIdentity(item),
    item.target,
    item.local,
    item.assetBase,
    item.emitDts,
  ]);
  const batch = batches.get(key) ?? { token: crypto.randomUUID(), requests: new Map<string, Resolved>() };
  const request = crypto.randomUUID();
  batch.requests.set(request, item);
  batches.set(key, batch);
  const seal = () => {
    if (batches.get(key) === batch) batches.delete(key);
  };
  const outputs = await schedule(item.target, batch.token, () => buildBatch(item, batch.requests, seal));
  const output = outputs.get(request);
  if (!output) throw failure(alias, "package artifact", item.target, "missing publication");
  return output;
}
