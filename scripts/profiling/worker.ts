// SPDX-License-Identifier: MIT
import { cpus, release } from "node:os";
import { suffix } from "bun:ffi";
import { createApiFromLib, buildDeclarations, openStreamLib, type ModuleJson } from "@z2net/bffi";
import { parse, plan } from "./config.ts";
import { measure, type Fixture, type RawRow } from "./scenarios.ts";
import { memory } from "./metrics.ts";

const enteredMs = performance.now();
async function run() {
  const { options } = parse(process.argv.slice(2));
  if (
    options.mode === "aot" &&
    (!Bun.isStandaloneExecutable || !Bun.main.endsWith("worker.ts") || !Bun.version.startsWith("1.5."))
  )
    throw new Error("expected Bun 1.5 --compile --aot worker.ts, got " + Bun.main);
  const path = `target/profile/release/${suffix === "dll" ? "" : "lib"}profile_fixture.${suffix}`;
  const manifest: ModuleJson = await Bun.file("target/profile/module.json").json();
  if (manifest.module !== "profile_fixture" || !manifest.abiVersion || !manifest.exportsHash)
    throw new Error("missing profile fixture ABI or exportsHash");
  const start = performance.now();
  const lib = openStreamLib(
    path,
    buildDeclarations(manifest, { callbacks: true, stream: true, async: true }),
  );
  using api = createApiFromLib(manifest, lib) as unknown as Fixture;
  const loadMs = performance.now() - start;
  const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
  const [rustVersion, bffiVersion] = api.provenance().split("|");
  if (!rustVersion || !bffiVersion) throw new Error("missing fixture provenance");
  const rows: RawRow[] = [];
  const before = memory();
  for (const row of plan(options)) {
    rows.push(await measure(api, lib, row, options));
    if (row.kind === "async") await Bun.sleep(1);
  }
  const after = memory();
  const cpu = cpus();
  return {
    schemaVersion: 2,
    options,
    enteredMs,
    loadMs,
    rows,
    before,
    after,
    environment: {
      platform: process.platform,
      architecture: process.arch,
      release: release(),
      cpuModel: cpu[0]?.model ?? "unavailable",
      logicalCpus: cpu.length,
      bunVersion: Bun.version,
      revision: Bun.revision,
      rustVersion,
      bffiVersion,
      mode: options.mode,
      artifactSha256: sha256,
      exportsHash: manifest.exportsHash,
      abiVersion: manifest.abiVersion,
    },
  };
}

export type RawRun = Awaited<ReturnType<typeof run>>;
try {
  const result = await run();
  console.info(JSON.stringify({ ...result, afterDispose: memory() }));
} catch (error) {
  console.error("fixture or worker initialization failed: " + String(error));
  process.exitCode = 1;
}
