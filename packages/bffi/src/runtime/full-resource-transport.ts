import type { FullProjection } from "../codegen/full.ts";
import type { FullDeliveryTransport } from "./full-delivery.ts";
import { fullCallbackTrampoline, fullReadCString } from "./full-trampoline.ts";

type ResourceControls = Pick<
  FullDeliveryTransport,
  "classes" | "callbacks" | "exclusiveCall" | "registry" | "activity"
>;

/** Select the resource controls from the same symbol table used to verify the full-1 image. */
export function fullResourceTransport(
  projection: FullProjection,
  symbols: Record<string, unknown>,
): ResourceControls {
  const declared = new Map(projection.operations.map((operation) => [operation.suffix, operation.symbol]));
  const get = <F>(suffix: string): F | undefined => {
    const symbol = declared.get(suffix);
    if (!symbol) return undefined;
    const value = symbols[symbol];
    if (typeof value !== "function") throw new TypeError("missing projected symbol " + symbol);
    return value as F;
  };
  const required = <F>(suffix: string): F => {
    const control = get<F>(suffix);
    if (control === undefined) throw new TypeError("missing projected control " + suffix);
    return control;
  };
  const classes: ResourceControls["classes"] = projection.contract.classes.length
    ? {
        release: required("release"),
        clone: get("instance_clone"),
        retain: get("instance_retain"),
        downgrade: get("instance_downgrade"),
        upgrade: get("weak_upgrade"),
        weakRelease: get("weak_release"),
        export: get("instance_export"),
        import: get("instance_import"),
        revokeExport: get("instance_revoke_export"),
        acquire: get("pool_acquire"),
        return: get("pool_return"),
      }
    : undefined;
  const callbacks: ResourceControls["callbacks"] = projection.callbacks.length
    ? {
        bind: get("callback_bind"),
        invoke: required("callback_invoke"),
        revoke: required("callback_revoke"),
        fail: get("callback_fail"),
        trampoline: fullCallbackTrampoline,
        cstring: fullReadCString,
      }
    : undefined;
  return {
    classes,
    callbacks,
    exclusiveCall: get("exclusive_call"),
    registry: get("registry"),
    activity: get("activity"),
  };
}
