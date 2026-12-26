import { CompatibilityError, type FullProjection } from "../codegen/full.ts";
import type { BuiltinFeatures } from "./loader.ts";

export type Abi = 1 | 2;
export interface FullLoadOptions {
  abi?: 2;
  limit?: number;
  nativeStack?: boolean;
  required?: readonly string[];
  features?: BuiltinFeatures;
}
export interface LegacyLoadOptions {
  abi: 1;
  features?: BuiltinFeatures;
}
export type LoadOptions = FullLoadOptions | LegacyLoadOptions;

export function selectAbi(requested: Abi | undefined, configured?: Abi): Abi {
  for (const value of [requested, configured]) {
    if (value !== undefined && value !== 1 && value !== 2) throw new TypeError("expected ABI 1 or 2");
  }
  if (requested !== undefined && configured !== undefined && requested !== configured)
    throw new TypeError(`ABI ${requested} conflicts with configured ABI ${configured}`);
  return requested ?? configured ?? 2;
}

/** Check project feature policy before opening an image or emitting a binding. */
export function checkFullFeatures(projection: FullProjection, features: BuiltinFeatures = {}) {
  const groups = {
    runtime: "owner",
    bufferCopyRelease: "copy-release",
    async: "async",
    callbacks: "callbacks",
    stream: "stream",
  } as const;
  for (const [group, bit] of Object.entries(groups)) {
    if (features[group as keyof typeof groups] === false && projection.required.includes(bit))
      throw new CompatibilityError("schema", `$.features.${group}`, "REQUIRED_FEATURE_DISABLED");
  }
}
