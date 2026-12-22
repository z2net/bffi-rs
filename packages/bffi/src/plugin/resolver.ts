// SPDX-License-Identifier: MIT
import type { PluginBuilder } from "bun";
import { resolveModule } from "./config.ts";
import { prepare } from "./coordinator.ts";
import { failure, type Registration } from "./types.ts";

export function register(builder: PluginBuilder, entries: Registration[]) {
  const config = builder.config;
  const names = entries.map((item) => item.alias).join(", ");
  if (
    config.target !== "bun" ||
    config.compile ||
    config.publicPath ||
    (config.format && config.format !== "esm") ||
    config.splitting ||
    (typeof config.naming === "object" && config.naming.asset !== undefined)
  ) {
    throw failure(
      names,
      "configuration",
      "Bun.build",
      "requires target bun, ESM and default relative assets without compile or splitting",
    );
  }
  const pending = new Map<string, ReturnType<typeof prepare>>();
  let resolved: ReturnType<typeof resolveModule>[] | undefined;
  builder.onStart(() => {
    pending.clear();
    resolved = undefined;
  });
  for (const [index, item] of entries.entries()) {
    // Aliases are validated identifiers with no regexp metacharacters.
    builder.onResolve({ filter: new RegExp("^" + item.alias + "$") }, () => {
      if (
        process.env.CARGO_BUILD_TARGET ||
        !["linux", "darwin", "win32"].includes(process.platform) ||
        !["x64", "arm64"].includes(process.arch)
      ) {
        throw failure(
          item.alias,
          "configuration",
          "CARGO_BUILD_TARGET",
          "only native host builds are supported",
        );
      }
      // Preflight the entire registry before starting any Cargo process.
      resolved ??= entries.map(resolveModule);
      const existing = pending.get(item.alias);
      if (existing) return existing;
      const module = resolved[index];
      if (!module) throw failure(item.alias, "resolve", item.crateDir, "missing registration");
      const task = prepare(module);
      pending.set(item.alias, task);
      return task;
    });
  }
}
