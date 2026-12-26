// SPDX-License-Identifier: MIT
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generate, readFullSource } from "@z2net/bffi";

const mode = Bun.argv[2];
if (mode === "legacy") {
  // The historical fixture lives alongside the ABI 2 project config, outside its contract.
  const fixture = await readFile(join(import.meta.dir, "bffi.api.json"), "utf8");
  const legacy = generate(fixture, { abi: 1 });
  if (legacy !== (await readFile(join(import.meta.dir, "api.gen.ts"), "utf8"))) {
    throw new Error("generated ABI 1 bindings differ from the historical reference");
  }
  await writeFile(join(import.meta.dir, "../../../target/reference.gen.ts"), legacy);
} else if (mode === "write" || mode === "check") {
  const descriptor = join(import.meta.dir, "full.api.json");
  const shipped = join(import.meta.dir, "../../../packages/native/src");
  const source = await readFullSource(descriptor);
  const bindings = generate(source);
  for (const [name, contents] of [
    ["bffi.api.json", source],
    ["api.gen.ts", bindings],
  ] as const) {
    const path = join(shipped, name);
    if (mode === "write") await writeFile(path, contents);
    else if ((await readFile(path, "utf8").catch((cause: unknown) => {
      throw new Error(`missing generated reference artifact ${name}; run reference.ts write after emit-json`, { cause });
    })) !== contents) {
      throw new Error(`stale generated reference artifact ${name}; run reference.ts write after emit-json`);
    }
  }
} else {
  throw new Error("expected reference.ts write, check or legacy");
}
