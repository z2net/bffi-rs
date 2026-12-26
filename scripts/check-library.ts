/** Bun 1.5 development probe. Never rewrites package exports or publishes. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import manifest from "../packages/bffi/package.json";

const root = join(import.meta.dir, "../packages/bffi/src");
const entries = Object.values(manifest.exports)
  .filter((file) => file.endsWith(".ts"))
  .map((file) => file.replace(/^\.\/src\//, ""));
const outdir = await mkdtemp(join(tmpdir(), "bffi-dts-"));
try {
  const result = await Bun.build({
    entrypoints: entries.map((file) => join(root, file)),
    root,
    outdir,
    target: "bun",
    dts: true,
    splitting: true,
    throw: false,
  });
  for (const log of result.logs) console.error(log.message);
  if (!result.success) throw new Error("Bun.build failed during the declaration probe");
  for (const file of entries) {
    for (const ext of [".js", ".d.ts", ".aot.ts"]) {
      const output = join(outdir, file.replace(/\.ts$/, ext));
      if (!(await Bun.file(output).exists())) throw new Error(`missing ${output}`);
    }
  }
  // Separate bundles can duplicate the per-library disposal registry.
  const load = (name: string) => import(pathToFileURL(join(outdir, name)).href);
  const api = await load("index.js");
  const runtime = await load("runtime/index.js");
  const lib = {};
  let calls = 0;
  runtime.registerDisposer(lib, () => {
    calls++;
  });
  api.makeLibDisposer(lib)[Symbol.dispose]();
  if (calls !== 1) throw new Error("root and /runtime have different disposal registries");
  console.info(`Bun ${Bun.version}: ${entries.length} entries, JS/DTS/AOT present, shared disposal verified`);
} finally {
  await rm(outdir, { recursive: true, force: true });
}
