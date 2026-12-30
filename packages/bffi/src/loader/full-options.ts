import { CompatibilityError, type Projection } from "../codegen/full.ts";
import type { BuiltinFeatures } from "./loader.ts";

export type Abi = 1 | 2;
export type Profile = "full-1" | "fast-1";
export type Selection = { abi?: Abi; profile?: Profile };
export function selectProfile(request: Selection, config: Selection = {}) {
  const abi = selectAbi(request.abi, config.abi);
  const profile = request.profile ?? config.profile;
  for (const p of [request.profile, config.profile])
    if (p !== undefined && (abi === 1 || (p !== "full-1" && p !== "fast-1")))
      throw new TypeError("invalid ABI profile");
  if (request.profile !== undefined && config.profile !== undefined && request.profile !== config.profile)
    throw new TypeError("conflicting ABI profiles");
  return { abi, profile: abi === 1 ? undefined : (profile ?? "full-1") };
}
export interface FullLoadOptions {
  profile?: "full-1";
  abi?: 2;
  limit?: number;
  nativeStack?: boolean;
  required?: readonly string[];
  features?: BuiltinFeatures;
}
export interface LegacyLoadOptions {
  profile?: never;
  abi: 1;
  features?: BuiltinFeatures;
}
export type FastLoadOptions = Omit<FullLoadOptions, "profile"> & { profile: "fast-1" };
export type LoadOptions = FastLoadOptions | FullLoadOptions | LegacyLoadOptions;

export function selectAbi(requested: Abi | undefined, configured?: Abi): Abi {
  for (const value of [requested, configured]) {
    if (value !== undefined && value !== 1 && value !== 2) throw new TypeError("expected ABI 1 or 2");
  }
  if (requested !== undefined && configured !== undefined && requested !== configured)
    throw new TypeError(`ABI ${requested} conflicts with configured ABI ${configured}`);
  return requested ?? configured ?? 2;
}

/** Check project feature policy before opening an image or emitting a binding. */
export function checkFullFeatures(projection: Projection, features: BuiltinFeatures = {}) {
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
