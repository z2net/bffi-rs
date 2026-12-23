// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { suffix } from "bun:ffi";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run after bun run build:native. A separate process keeps the test runner's
// cwd unchanged and closes the library before the fixture is removed.
test.skipIf(process.env.BFFI_E2E !== "1")(
  "createNative finds its own installed dependency outside cwd",
  async () => {
    const repo = join(import.meta.dir, "../../..");
    const dir = await mkdtemp(join(tmpdir(), "bffi-installed-"));
    const scope = join(dir, "app/node_modules/@z2net");
    try {
      for (const [source, name] of [
        ["native", "bffi-native"],
        ["bffi", "bffi"],
      ] as const) {
        const src = join(repo, "packages", source);
        const dest = join(scope, name);
        await mkdir(dest, { recursive: true });
        await cp(join(src, "package.json"), join(dest, "package.json"));
        await cp(join(src, "src"), join(dest, "src"), { recursive: true });
      }
      const binary = "target/release/" + (suffix === "dll" ? "" : "lib") + "bffi_native." + suffix;
      await Bun.$`${process.execPath} packages/bffi-cli/bin/bffi.ts pack --src ${binary} --out ${scope}`
        .cwd(repo)
        .quiet();
      const entry = join(dir, "app/main.ts");
      await Bun.write(
        entry,
        `
      import { createNative } from "@z2net/bffi-native";
      using api = await createNative();
      console.log(api.add(20, 22));
    `,
      );
      const output = await Bun.$`${process.execPath} --no-install ${entry}`.cwd(dir).text();
      expect(output.trim()).toBe("42");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
