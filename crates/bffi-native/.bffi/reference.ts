// SPDX-License-Identifier: MIT
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generate, readFullSource } from "@z2net/bffi";

const mode = Bun.argv[2];
if (mode !== "write" && mode !== "check") throw new Error("expected reference.ts write or check");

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
