/** Explicit, static-only reader. No reference to a loader, emitter or subprocess. */
import { parseContractV2 } from "#bffi/codegen/schema-v2.ts";

export interface InspectV2Options {
  compare?: string;
  /** No native profile exists for this metadata. */
  library?: never;
}

export interface Difference {
  path: string;
  kind: "added" | "removed" | "modified";
  before: unknown;
  after: unknown;
}

async function read(path: string) {
  if (!path || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.includes("\0"))
    throw new Error("expected local path");
  try {
    const file = Bun.file(Bun.fileURLToPath(Bun.pathToFileURL(path)));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
      throw new Error("expected regular metadata file up to 16 MiB");
    return parseContractV2(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.bytes()),
    );
  } catch (cause) {
    throw new Error(path + ": " + String(cause), { cause });
  }
}

export function compareV2<T extends { moduleId: string; contractHash: string }>(a: T, b: T) {
  if (a.moduleId !== b.moduleId) throw new Error("different moduleId families");
  const changes = differences(a, b);
  return { equal: changes.length === 0, otherHash: b.contractHash, changes };
}

export function differences(a: unknown, b: unknown) {
  const changes: Difference[] = [];
  function diff(path: string, x: unknown, y: unknown) {
    if (x === y) return;
    if (Array.isArray(x) && Array.isArray(y)) {
      // Class getters are named, record and payload fields are positional.
      if (
        typeof x[0] === "string" ||
        typeof y[0] === "string" ||
        path.endsWith(".params") ||
        (path.endsWith(".fields") && !path.startsWith("$.classes["))
      ) {
        for (let i = 0; i < Math.max(x.length, y.length); i++) diff(path + "[" + i + "]", x[i], y[i]);
      } else {
        const left = new Map(x.map((v) => [v.id, v]));
        const right = new Map(y.map((v) => [v.id, v]));
        for (const id of new Set([...left.keys(), ...right.keys()]))
          diff(path + "[" + id + "]", left.get(id), right.get(id));
      }
      return;
    }
    if (x && y && typeof x === "object" && typeof y === "object") {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (k !== "contractHash")
          diff(
            path + "." + k,
            Object.hasOwn(x, k) ? Reflect.get(x, k) : undefined,
            Object.hasOwn(y, k) ? Reflect.get(y, k) : undefined,
          );
      }
      return;
    }
    changes.push({
      path,
      kind: x === undefined ? "added" : y === undefined ? "removed" : "modified",
      before: x ?? null,
      after: y ?? null,
    });
  }
  diff("$", a, b);
  return changes;
}

/** Structural comparison in one family. Equality is not native verification. */
export async function inspectV2(path: string, options: InspectV2Options = {}) {
  if ("library" in options) throw new Error("experimental schema v2 is not loadable");
  const manifest = await read(path);
  return {
    version: 2,
    experimental: true,
    loadable: false,
    libraryCheck: "unchecked",
    negotiatedCapabilities: null,
    transportFidelity: "unknown",
    rustSignatures: null,
    manifest,
    comparison: options.compare === undefined ? null : compareV2(manifest, await read(options.compare)),
  } as const;
}
