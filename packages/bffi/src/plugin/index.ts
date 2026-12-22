// SPDX-License-Identifier: MIT
import type { BunPlugin } from "bun";
import { registry } from "./config.ts";
import { register } from "./resolver.ts";
import type { BffiPluginOptions, BffiRegistryOptions } from "./types.ts";

export type { BffiPluginOptions, BffiModule, BffiRegistryOptions } from "./types.ts";

/** Bind only explicitly trusted imports, preserving the single-crate bffi:local form. */
export function bffiPlugin(options: BffiPluginOptions | BffiRegistryOptions): BunPlugin {
  const entries = registry(options);
  return {
    name: "bffi-local",
    setup(builder) {
      register(builder, entries);
    },
  };
}
