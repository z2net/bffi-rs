// SPDX-License-Identifier: MIT
import type { BffiConfig } from "#bffi/pipeline/config.ts";

interface SharedOptions {
  /** Trust the selected Cargo projects, their dependencies and build environment. */
  trust: "explicit";
  /** executable is for a second-stage bun build --compile with sidecars. */
  assetBase?: "module" | "executable";
}

/** Original bffi:local contract. */
export interface BffiPluginOptions extends SharedOptions {
  crateDir: string;
  name: string;
  binary: string;
  emitJsonBin: string;
}

export interface BffiModule {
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
  alias: string;
  assetBase: "module" | "executable";
  legacy: boolean;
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
