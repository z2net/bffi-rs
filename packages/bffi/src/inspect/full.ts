import {
  fullLimits,
  fullProbeDeclaration,
  parseFullContract,
  CompatibilityError,
  type FullProjection,
} from "../codegen/full.ts";
import { selectAbi, type Abi } from "../loader/full-options.ts";
import { inspect, type InspectOptions, type Inspection } from "./legacy.ts";
import type { Difference } from "./v2.ts";

export async function readFullSource(path: string): Promise<string> {
  if (!path || path.includes("\0") || /^[a-z][a-z0-9+.-]*:\/\//i.test(path))
    throw new CompatibilityError("parse", path, "LOCAL_FILE_REQUIRED");
  try {
    const file = Bun.file(path);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > fullLimits.metadataBytes)
      throw new CompatibilityError("parse", path, "METADATA_LIMIT_OR_FILE");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await file.slice(0, fullLimits.metadataBytes + 1).bytes(),
    );
  } catch (cause) {
    if (cause instanceof CompatibilityError) throw cause;
    throw new CompatibilityError("parse", path, "METADATA_READ_OR_ENCODING", cause);
  }
}

// Index and direct slot changes can occur when an earlier stable ID is added.
function indexed(projection: FullProjection) {
  const classes = projection.contract.classes;
  return Object.fromEntries(
    projection.rows.map(({ row, index, classIndex, entry }) => {
      let scope: string[];
      if (classIndex === null) scope = ["functions", row.id];
      else {
        const klass = classes[classIndex];
        if (!klass) throw new TypeError("invalid projected class index");
        scope = ["classes", klass.id, row.id];
      }
      return [
        JSON.stringify(scope),
        {
          index,
          entry,
          classIndex,
          symbol: row.route === "direct" ? `bffi_full1_direct_${index}` : `bffi_full1_${entry}`,
        },
      ];
    }),
  );
}

function compareFull(left: FullProjection, right: FullProjection) {
  if (left.contract.moduleId !== right.contract.moduleId)
    throw new CompatibilityError("schema", "$.moduleId", "MODULE_FAMILY_MISMATCH");
  const changes: (Difference & { classification: "incompatible" })[] = [];
  function diff(path: string, a: unknown, b: unknown) {
    if (Object.is(a, b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      // Contract tables have stable IDs. Fields, parameters, tuple items
      // and ABI slots are positional even when they carry names or IDs.
      const key = path.split(".").at(-1);
      if (
        key &&
        ["functions", "classes", "callbacks", "types", "methods", "getters", "variants"].includes(key)
      ) {
        type Row = { id: string };
        const x = new Map<string, Row>((a as Row[]).map((row) => [row.id, row]));
        const y = new Map<string, Row>((b as Row[]).map((row) => [row.id, row]));
        for (const id of [...new Set([...x.keys(), ...y.keys()])].toSorted())
          diff(`${path}[${JSON.stringify(id)}]`, x.get(id), y.get(id));
      } else {
        for (let i = 0; i < Math.max(a.length, b.length); i++) diff(`${path}[${i}]`, a[i], b[i]);
      }
      return;
    }
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].toSorted())
        diff(`${path}.${key}`, Reflect.get(a, key), Reflect.get(b, key));
      return;
    }
    changes.push({
      path,
      kind: a === undefined ? "added" : b === undefined ? "removed" : "modified",
      before: a ?? null,
      after: b ?? null,
      classification: "incompatible",
    });
  }
  diff("$", left.contract, right.contract);
  diff("$.dispatch", indexed(left), indexed(right));
  return { equal: changes.length === 0, otherHash: right.contract.contractHash, changes };
}

async function inspectFull(path: string, options: InspectOptions) {
  const projection = parseFullContract(await readFullSource(path));
  const comparison =
    options.compare === undefined
      ? null
      : compareFull(projection, parseFullContract(await readFullSource(options.compare)));
  if (options.library !== undefined) {
    const { openFullImage } = await import("../loader/full.ts");
    openFullImage(projection, options.library).close();
  }
  return {
    version: 3,
    manifest: projection.contract,
    limits: { ...fullLimits },
    rows: projection.rows,
    callbacks: projection.callbacks,
    operations: projection.operations,
    probe: fullProbeDeclaration,
    verification: options.library === undefined ? "unchecked" : "probe-and-contract",
    comparison,
  } as const;
}

export type FullInspection = Awaited<ReturnType<typeof inspectFull>>;
export type InspectContractOptions = InspectOptions & { abi?: Abi };

export function inspectContract(path: string, options: InspectOptions & { abi: 1 }): Promise<Inspection>;
export function inspectContract(
  path: string,
  options?: InspectOptions & { abi?: 2 },
): Promise<FullInspection>;
export function inspectContract(
  path: string,
  options: InspectContractOptions,
): Promise<Inspection | FullInspection>;
export async function inspectContract(path: string, options: InspectContractOptions = {}) {
  return selectAbi(options.abi) === 1 ? inspect(path, options) : inspectFull(path, options);
}
