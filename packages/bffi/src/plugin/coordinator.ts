// SPDX-License-Identifier: MIT
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildCrate } from "#bffi/pipeline/build.ts";
import { nativeBytes, publish, snapshotId } from "./artifacts.ts";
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

const schedule = coordinator<Snapshot>();
const packageFiles = coordinator<{ path: string }>();

async function compile(item: Resolved): Promise<Snapshot> {
  const { crateDir, config, target, artifact } = item;
  const input = join(crateDir, ".bffi", config.files[0] ?? "bffi.api.json");
  const lock = join(target, ".building");
  try {
    await mkdir(target, { recursive: true });
    await mkdir(lock);
  } catch (cause) {
    throw failure(item.alias, "cargo build", lock, cause);
  }
  try {
    // Drop only the release alias so a target override cannot select stale
    // output. Cargo keeps its dependency graph and incremental artifacts.
    await rm(artifact, { force: true });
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
    await Promise.all([rm(input, { force: true }), rm(lock, { recursive: true, force: true })]);
  }
}

export async function prepare(item: Resolved) {
  const key = JSON.stringify([item.manifest, item.package, item.binary, item.emitter, "release"]);
  const snapshot = await schedule(item.target, key, () => compile(item));
  const id = snapshotId(item, snapshot);
  return packageFiles(item.target, id, () => publish(item, snapshot, id));
}
