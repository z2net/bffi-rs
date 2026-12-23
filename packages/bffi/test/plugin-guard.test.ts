// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { maintainBffiCache } from "@z2net/bffi/plugin";
import { registry, resolveModule } from "../src/plugin/config.ts";
import { guarded } from "../src/plugin/guard.ts";

test("offline recovery checks owner liveness and never clears a successor", async () => {
  const parent = join(import.meta.dir, "../tmp");
  await mkdir(parent, { recursive: true });
  const crateDir = await mkdtemp(join(parent, "owner-"));
  try {
    await copyFile(join(import.meta.dir, "testdata/plugin-fixture/Cargo.toml"), join(crateDir, "Cargo.toml"));
    const options = {
      trust: "explicit",
      crateDir,
      name: "bffi-plugin-example",
      binary: "arithmetic",
      emitJsonBin: "emit",
    } as const;
    const entry = registry(options)[0];
    if (!entry) throw new Error("expected fixture registration");
    const item = resolveModule(entry);
    const lock = join(item.target, ".building");
    const recover = (token: string) =>
      maintainBffiCache(options, entry.alias, { offline: true, recover: token });
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import { guarded } from "./guard.ts";
      import { registry,resolveModule } from "./config.ts";
      const item=resolveModule(registry(JSON.parse(process.env.FIXTURE))[0]);
      await guarded(item,async()=>process.exit(27));
    `,
      ],
      {
        cwd: join(import.meta.dir, "../src/plugin"),
        env: { ...process.env, FIXTURE: JSON.stringify(options) },
      },
    );
    expect(child.exitCode).toBe(27);
    const [token] = await readdir(lock);
    if (!token) throw new Error("missing owner");
    await recover(token);
    await guarded(item, async () => {
      const [live] = await readdir(lock);
      if (!live) throw new Error("missing live owner");
      await expect(recover(token)).rejects.toThrow();
      await expect(recover(live)).rejects.toThrow("still present");
      expect(await readdir(lock)).toEqual([live]);
    });
    await mkdir(lock);
    await Bun.write(join(lock, token), "not a guard");
    await expect(recover(token)).rejects.toThrow();
    expect(await Bun.file(join(lock, token)).text()).toBe("not a guard");
  } finally {
    await rm(crateDir, { recursive: true, force: true });
  }
});
