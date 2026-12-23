import { suffix } from "bun:ffi";
import { join } from "node:path";
import { loadRuntimeV2, manageSession } from "#bffi";
import { runtimeSnapshot } from "#bffi/diagnostics.ts";

const dir = join(import.meta.dir, "../../../../target/runtime-v2/release");
const library = join(dir, suffix === "dll" ? "runtime_v2.dll" : "libruntime_v2." + suffix);
const emit = Bun.spawnSync([join(dir, suffix === "dll" ? "runtime-v2.exe" : "runtime-v2")]);
if (emit.exitCode !== 0) throw Error("fixture unavailable");
const api = loadRuntimeV2(emit.stdout.toString(), library, {
  lifecycle: "owner-v1",
  limit: 8,
  diagnostics: "registry-v1",
});
const session = manageSession(api);
const find = api.functions.find;
if (!find || find(0n) !== 42) throw Error("unexpected fixture");
const options = { api, session };
const lean = { ...options, memory: false };
const registry = { ...lean, registries: true };
if (runtimeSnapshot(registry).registries?.status !== "available") throw Error("registry unavailable");
const cases = [
  ["baseline", () => 0],
  ["stats", () => api.ownerStats()?.pending],
  ["lean", () => runtimeSnapshot(lean).owner.status.length],
  ["registry", () => runtimeSnapshot(registry).registries?.status.length],
  ["full", () => runtimeSnapshot(options).owner.status.length],
  ["json", () => JSON.stringify(runtimeSnapshot(options)).length],
] as const;
const samples: Record<string, number[]> = {};
const iterations = 2000;
let sink = 0;
for (let round = -1; round < 10; round++) {
  for (let i = 0; i < cases.length; i++) {
    const entry = cases[(i + round + cases.length) % cases.length];
    if (!entry) throw Error("invalid rotation");
    const [name, read] = entry;
    const start = Bun.nanoseconds();
    for (let n = 0; n < iterations; n++) {
      if (find(0n) !== 42) throw Error("unexpected result");
      sink += read() ?? 0;
    }
    const ns = (Bun.nanoseconds() - start) / iterations;
    if (round >= 0) (samples[name] ??= []).push(ns);
  }
}
if ((await session.close({ timeoutMs: 2000, pump: api.pump })) !== "closed") throw Error("close pending");
console.log(
  JSON.stringify(
    {
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      iterations,
      sink,
      nsPerCall: samples,
      final: runtimeSnapshot(options),
    },
    null,
    2,
  ),
);
