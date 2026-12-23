// SPDX-License-Identifier: MIT
// Run at the root of a trusted checkout after preparing the comparison fixture.
import { renderModule } from "@z2net/bffi";
import { repeats, warmup } from "./workloads.ts";
import type { execute } from "./worker.ts";
import { summarize } from "../metrics.ts";

type Result = Awaited<ReturnType<typeof execute>>;
const dir = "target/profile";
const entry = dir + "/matrix.ts";
const binary = dir + "/matrix-aot" + (process.platform === "win32" ? ".exe" : "");
const digest = async (path: string) =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
if (process.argv.length !== 2 || !Bun.version.startsWith("1.5."))
  throw new Error("run compare.ts without arguments using Bun 1.5");
const manifest = await Bun.file(dir + "/module.json").json();
if (!manifest.functions.some((fn: { name: string }) => fn.name === "reflect"))
  throw new Error("build with --features comparison");
const generated = renderModule(manifest);
await Bun.write(dir + "/api.gen.ts", generated);
await Bun.write(
  entry,
  `import {moduleJson,createApiFromJson} from "./api.gen.ts";
import {execute} from "../../scripts/profiling/baseline/worker.ts";
console.info(JSON.stringify(await execute(moduleJson,createApiFromJson)));
`,
);

function command(cmd: string[], timeout: number) {
  const child = Bun.spawnSync(cmd, { timeout, killSignal: "SIGKILL", stdout: "pipe", stderr: "pipe" });
  if (!child.success) throw new Error(cmd.join(" ") + " failed: " + child.stderr.toString());
  return child;
}
command([process.execPath, "build", "--compile", "--aot", entry, "--outfile", binary], 60000);
const runs = [];
const order = ["jit/direct", "jit/generated", "jit/generic", "aot/direct", "aot/generated", "aot/generic"];
let host: string | undefined;
const shapes = new Map<string, string>();
for (let round = 0; round < 4; round++) {
  for (const variant of round % 2 === 0 ? order : order.toReversed()) {
    const [mode = "", loader = ""] = variant.split("/");
    const start = performance.now();
    const child = command([...(mode === "jit" ? [process.execPath, entry] : [binary]), mode, loader], 15000);
    const endToEndMs = performance.now() - start;
    const result: Result = JSON.parse(child.stdout.toString());
    const env = JSON.stringify(result.environment);
    host ??= env;
    if (
      env !== host ||
      result.environment.revision !== Bun.revision ||
      result.mode !== mode ||
      result.loader !== loader ||
      result.environment.exportsHash !== manifest.exportsHash ||
      result.environment.abiVersion !== manifest.abiVersion
    )
      throw new Error("incompatible results: " + variant);
    const shape = result.rows.map((r) => [
      r.name,
      r.samples[0]?.operations,
      r.samples[0]?.bytes,
      r.samples[0]?.elements,
    ]);
    const common = JSON.stringify(shape.slice(0, 4));
    if (!shapes.has("common")) shapes.set("common", common);
    if (shapes.get("common") !== common) throw new Error("direct comparison workload mismatch");
    const key = loader === "direct" ? "direct" : "api";
    if (!shapes.has(key)) shapes.set(key, JSON.stringify(shape));
    if (shapes.get(key) !== JSON.stringify(shape)) throw new Error("workload mismatch");
    for (const row of result.rows) {
      if (
        row.samples.length !== repeats ||
        row.verificationMs.length !== repeats ||
        !Bun.deepEquals(row.statistics, summarize(row.samples))
      )
        throw new Error("bad batch " + row.name);
    }
    runs.push({ round, ...result, endToEndMs, peakRssBytes: child.resourceUsage?.maxRSS ?? "unavailable" });
  }
}
console.info(
  JSON.stringify({
    comparisonSchema: 1,
    warmup,
    repeats,
    generatedSha256: await digest(dir + "/api.gen.ts"),
    aotSha256: await digest(binary),
    runs,
  }),
);
