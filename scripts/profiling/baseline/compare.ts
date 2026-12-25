// SPDX-License-Identifier: MIT
// Run at the root of a trusted checkout after preparing the comparison fixture.
import { renderModule } from "@z2net/bffi";
import { batchStatistics, repeats, warmup } from "./workloads.ts";
import type { execute } from "./worker.ts";

type Result = Awaited<ReturnType<typeof execute>>;
const dir = "target/profile";
const entry = dir + "/matrix.ts";
const binary = dir + "/matrix-aot" + (process.platform === "win32" ? ".exe" : "");
const digest = async (path: string) =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
if (process.argv.length !== 2 || !Bun.version.startsWith("1.5."))
  throw new Error("run compare.ts without arguments using Bun 1.5");
const counters = process.env.BFFI_COMPARE_COUNTERS === "1";
const jitOnly = counters || process.env.BFFI_COMPARE_JIT_ONLY === "1";
const requestedTransport = process.env.BFFI_BUFFER_COPY_RELEASE === "1" ? "copy-release-v1" : "pointer-free";
const callbackTarget = process.env.BFFI_COMPARE_CALLBACK === "1";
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
if (!jitOnly) command([process.execPath, "build", "--compile", "--aot", entry, "--outfile", binary], 60000);
const runs = [];
const order = counters ? ["jit/direct"] : ["jit/direct", "jit/generated", "jit/generic"];
if (!jitOnly) order.push("aot/direct", "aot/generated", "aot/generic");
let host: string | undefined;
const shapes = new Map<string, string>();
for (let round = 0; round < (counters ? 1 : 4); round++) {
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
      result.bufferTransport !== requestedTransport ||
      result.environment.exportsHash !== manifest.exportsHash ||
      result.environment.abiVersion !== manifest.abiVersion
    )
      throw new Error("incompatible results: " + variant);
    if (counters) {
      if (!result.mechanisms || result.rows.length !== 0) throw new Error("invalid counter result");
      runs.push({ round, ...result });
      continue;
    }
    if (result.mechanisms || result.rows.length < 4) throw new Error("missing timing rows");
    const hasCallback = result.rows.some((row) => row.name.startsWith("invokeCallback."));
    if (hasCallback !== (callbackTarget && loader === "direct"))
      throw new Error("callback workload mismatch");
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
        row.bufferTransport !== requestedTransport ||
        row.samples.length !== repeats ||
        row.verificationMs.length !== repeats ||
        row.samples.some(
          (sample) =>
            sample.operations !== row.samples[0]?.operations ||
            sample.bytes !== row.samples[0]?.bytes ||
            sample.elements !== row.samples[0]?.elements,
        ) ||
        !Bun.deepEquals(row.statistics, batchStatistics(row.samples))
      )
        throw new Error("bad batch " + row.name);
    }
    runs.push({ round, ...result, endToEndMs, peakRssBytes: child.resourceUsage?.maxRSS ?? "unavailable" });
  }
}
console.info(
  JSON.stringify({
    comparisonSchema: 1,
    series: counters ? "mechanisms" : "timing",
    jitOnly,
    ...(counters ? {} : { warmup, repeats }),
    manifestSha256: await digest(dir + "/module.json"),
    generatedSha256: await digest(dir + "/api.gen.ts"),
    ...(jitOnly ? {} : { aotSha256: await digest(binary) }),
    runs,
  }),
);
