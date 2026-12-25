// SPDX-License-Identifier: MIT
import {
  CompatibilityError,
  isCallbackClass,
  isPush,
  isTyped,
  type RuntimeContract,
} from "#bffi/codegen/runtime-v2.ts";
import { inspect } from "./index.ts";
import { differences, type Difference } from "./v2.ts";

/** Claims are limited to the exact descriptor accepted by runtimeContract. */
export function evidence(m: RuntimeContract) {
  const typed = isTyped(m);
  return {
    module: m.module,
    moduleId: m.moduleId,
    profile: m.profile,
    surface: typed ? "typed" : "fixed",
    requiresOwner: !!m.classes.length || m.functions.some(isPush),
    abiVersion: m.abiVersion,
    wireVersion: m.wireVersion,
    errorVersion: m.errorVersion,
    contractHash: m.contractHash,
    required: m.required,
    functions: m.functions.map((f) => ({
      id: f.id,
      name: f.name,
      mode: f.mode,
      push: isPush(f),
      symbol: f.symbol,
      params: f.params.map((p) => ({ abi: p.abi, access: p.access, type: p.type })),
      result: f.result.abi,
      type: f.result.type,
      out: f.result.out,
      resource: f.result.resource,
      failures: f.failures,
      itemFailures: f.itemFailures,
    })),
    classes: typed
      ? [...m.classes].map((c) => ({
          id: c.id,
          constructor: c.constructor.symbol,
          ...(isCallbackClass(c) ? { callback: "registered-native" } : {}),
          methods: c.methods.map((f) => ({
            id: f.id,
            symbol: f.symbol,
            failures: f.failures,
            ...(f.mode === "task" ? { mode: f.mode, resource: f.result.resource } : {}),
          })),
          getters: c.fields.map((f) => f.id),
          release: c.release,
        }))
      : [],
    types: m.types.map((t) => ({ id: t.id, kind: t.kind })),
  } as const;
}

// A review hint, independent of the exact digest required at load time.
export function classify({ path, kind }: Difference) {
  if (kind === "added" && /^\$\.(functions|classes|types)\[[^\]]+\]$/.test(path)) return "added";
  if (path === "$.module" || path.endsWith(".name")) return "source-facing";
  return "potentially-breaking";
}

/** Only logical names and observable transports are comparable across schemas.
 * Keep raw v1 strings and documentation out of the report. */
export async function legacyProjection(m: RuntimeContract, file: string) {
  const { manifest: v1 } = await inspect(file).catch((cause) => {
    throw new CompatibilityError("semantics", "INVALID_V1_COMPARISON", "--compare-v1", { cause });
  });
  const a = m.functions.map((f) => ({
    id: f.name,
    params: f.params.map((p) => p.abi),
    result: f.result.abi,
    out: f.result.out,
  }));
  const b = v1.functions.map((f) => ({
    id: f.name,
    params: f.params.map((p) => p.abi),
    result: f.ret.abi,
    out: f.out ?? null,
  }));
  for (const rows of [a, b]) {
    if (
      new Set(rows.map((f) => f.id)).size !== rows.length ||
      rows.some((f) => !/^[A-Za-z0-9._-]{1,128}$/.test(f.id))
    )
      throw new CompatibilityError("semantics", "AMBIGUOUS_FUNCTION_NAME", "$.functions");
  }
  const left = { module: m.module, functions: a };
  const right = { module: v1.module, functions: b };
  const changes = differences(left, right);
  return {
    scope: "v2-to-v1-function-transports",
    projectionEqual: changes.length === 0,
    compatibility: "unknown",
    transportFidelity: "unknown",
    changes: changes.map(({ path, kind }) => ({ path, kind, classification: "unknown" })),
  } as const;
}
