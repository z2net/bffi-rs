// SPDX-License-Identifier: MIT
import type { Abi, Profile } from "#bffi/loader/full-options.ts";
import type { BffiConfig } from "#bffi/pipeline/config.ts";

interface SharedOptions {
  /** Trust the selected Cargo projects, their dependencies and build environment. */
  trust: "explicit";
  /** Defaults to full-1. A registry entry can override this value. */
  abi?: Abi;
  profile?: Profile;
  /** executable is for a second-stage bun build --compile with sidecars.
   * embedded requires an offline installation on Bun 1.5 Linux x64. */
  assetBase?: "module" | "executable" | "embedded";
}

/** Original bffi:local contract. */
export interface BffiPluginOptions extends SharedOptions {
  crateDir: string;
  name: string;
  binary: string;
  emitJsonBin: string;
}

export interface BffiModule {
  abi?: Abi;
  profile?: Profile;
  crateDir: string;
  package: string;
  binary: string;
  emitter: string;
}

export interface BffiRegistryOptions extends SharedOptions {
  /** Absolute project root. Relative crate directories resolve from here. */
  root: string;
  modules: Readonly<Record<string, BffiModule>> | readonly (readonly [string, BffiModule])[];
}

export interface Registration extends BffiModule {
  selection?: Pick<BffiModule, "abi" | "profile">;
  alias: string;
  abi: Abi;
  assetBase: "module" | "executable" | "embedded";
  embeddedRoot?: string;
  local: boolean;
}

export interface Resolved extends Registration {
  manifest: string;
  emitDts: boolean;
  config: BffiConfig;
  target: string;
  artifact: string;
}

export interface Snapshot {
  bindings: string;
  metadata: string;
  contractHash: string;
  bytes: Uint8Array;
}

export type Stage =
  | "configuration"
  | "resolve"
  | "cargo build"
  | "emit JSON"
  | "validate schema"
  | "generate bindings"
  | "package artifact"
  | "load library";

// Match the runtime's Error + stage convention. Bun build logs retain the message.
export function failure(alias: string, stage: Stage, file: string, cause: unknown) {
  return Object.assign(new Error(`bffi plugin ${alias} [${stage}] ${file}: ${String(cause)}`, { cause }), {
    stage,
  });
}

/** Outputs of one imported alias. Absolute local paths never go into the bundle. */
export interface BffiArtifact {
  profile?: Profile;
  contractHash?: string;
  alias: string;
  id: string;
  declaration: string;
  pointer: string;
  manifest: string;
  asset: string;
}

export interface BffiBuildManifest {
  modules: BffiArtifact[];
  compilerOptions: { paths: Record<string, string[]> };
}
