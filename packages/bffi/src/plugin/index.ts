// SPDX-License-Identifier: MIT
import type { BunPlugin } from "bun";
import { failure } from "./types.ts";
import { registry } from "./config.ts";
import { register } from "./resolver.ts";
import type { BffiBuildManifest, BffiPluginOptions, BffiRegistryOptions } from "./types.ts";

export { maintainBffiCache } from "./cache.ts";
export type {
  BffiArtifact,
  BffiBuildManifest,
  BffiPluginOptions,
  BffiModule,
  BffiRegistryOptions,
} from "./types.ts";

/** Bind only explicitly trusted imports, preserving the single-crate bffi:local form. */
export function bffiPlugin(
  options: BffiPluginOptions | BffiRegistryOptions,
  onReady?: (manifest: BffiBuildManifest) => void | Promise<void>,
): BunPlugin {
  const entries = registry(options);
  return {
    name: "bffi-local",
    setup(builder) {
      // Bun forwards extra build keys even when it cannot watch Cargo inputs.
      for (const key of ["watch", "rebuild", "hot", "incremental"]) {
        if (Reflect.get(builder.config, key))
          throw failure("registry", "configuration", key, "use a fresh Bun.build for each rebuild");
      }
      let started = false;
      builder.onStart(() => {
        if (started) throw failure("registry", "configuration", "rebuild", "start a fresh Bun.build");
        started = true;
      });
      register(builder, entries, onReady);
    },
  };
}
