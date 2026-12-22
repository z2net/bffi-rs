// SPDX-License-Identifier: MIT
import { expect, test } from "bun:test";
import { existsSync, readFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "./config.ts";
import { summarize } from "./metrics.ts";
import type { collect } from "./profile.ts";

type Report = Awaited<ReturnType<typeof collect>>;
const cli = (...args: string[]) =>
  Bun.spawnSync([process.execPath, "--bun", "run", "profile", ...args], {
    cwd: join(import.meta.dir, "../.."),
  });

test("CLI validates the complete workload before creating a worker", () => {
  const request = parse([
    "--scenario",
    "all",
    "--mode",
    "jit",
    "--iterations",
    "1000",
    "--warmup",
    "3",
    "--repeats",
    "10",
  ]);
  expect(request.budget).toEqual({ operations: 71 * 13000, payloadBytes: (64 + 4096 + 1048576) * 13000 });
  for (const arg of [
    "--warmup=0",
    "--iterations=1e2",
    "--iterations=-1",
    "--iterations=1.5",
    "--repeats=0",
    "--timeout-ms=0",
    "--timeout-ms=120001",
    "--sizes=0",
    "--sizes=65,65",
    "--sizes=64,",
    "--sizes=4194305",
    "--concurrency=65",
    "--concurrency=0",
    "--mode=bytecode",
    "--scenario=gpu",
    "--json=yes",
    "--lib=custom",
  ]) {
    expect(() => parse([arg])).toThrow();
  }
  expect(() => parse(["--aot", "--mode=aot"])).toThrow();
  expect(() => parse(["--iterations=1000000", "--scenario=sync"])).toThrow("budget");
  expect(() => parse(["--repetitions=2", "--repeats", "2"])).toThrow();
  expect(() => parse(["--sizes=1048576", "--iterations=2000", "--aot"])).toThrow("budget");
  const bad = cli("--scenario", "buffer", "--sizes", "4194304", "--iterations", "1000", "--json");
  expect(bad.exitCode).toBe(1);
  expect(bad.stdout.length).toBe(0);
  expect(bad.stderr.toString()).toContain("budget");
});

test("series statistics use nearest ranks and the median batch rate", () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({ durationMs: 20 - i, operations: 10 }));
  expect(summarize(samples)).toMatchObject({
    minMs: 1,
    maxMs: 20,
    medianMs: 10.5,
    p90Ms: 18,
    p95Ms: 19,
    nsPerOperation: 1050000,
  });
  expect(summarize([4, 8, 2].map((durationMs) => ({ durationMs, operations: 5, bytes: 320 })))).toMatchObject(
    { operationsPerSecond: 1250, bytesPerSecond: 80000 },
  );
  expect(() => summarize([{ durationMs: 0, operations: 1 }])).toThrow();
  expect(() =>
    summarize([
      { durationMs: 2, operations: 1 },
      { durationMs: 2, operations: 2 },
    ]),
  ).toThrow();
});

// A private copy keeps process tests independent of real measurements and build artifacts.
async function isolated(worker: string, action: (entry: string, root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "bffi-profile-"));
  try {
    const dir = join(root, "scripts/profiling");
    mkdirSync(dir, { recursive: true });
    for (const file of ["profile.ts", "config.ts", "metrics.ts", "report.ts"])
      copyFileSync(join(import.meta.dir, file), join(dir, file));
    await Bun.write(join(dir, "worker.ts"), worker);
    await action(join(dir, "profile.ts"), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a missing AOT build and malformed worker never fall back or pass", async () => {
  await isolated('console.info("{}")', async (entry) => {
    for (const mode of ["aot", "jit"]) {
      const result = Bun.spawnSync([process.execPath, entry, "--json", "--mode", mode]);
      expect(result.exitCode).toBe(1);
      const report: Report = JSON.parse(result.stdout.toString());
      expect(report.runs).toHaveLength(1);
      expect(report.runs[0]?.scenarios).toHaveLength(7);
      for (const row of report.runs[0]?.scenarios ?? []) {
        expect(row.status).toBe(mode === "aot" ? "unavailable" : "failed");
        expect(row.error?.stage).toBe(mode === "aot" ? "aot" : "decode");
        expect(row.samples).toHaveLength(0);
        expect(row.statistics).toBeUndefined();
      }
    }
  });
});

for (const cancel of [false, true]) {
  test.skipIf(cancel && process.platform === "win32")(
    (cancel ? "SIGINT" : "timeout") + " reaps the waiting worker",
    async () => {
      await isolated(
        'await Bun.write("ready",String(process.pid)); await Bun.sleep(8000);',
        async (entry, root) => {
          const child = Bun.spawn(
            [process.execPath, entry, "--scenario=sync", "--json", "--timeout-ms=" + (cancel ? 4000 : 750)],
            { stdout: "pipe", stderr: "pipe" },
          );
          const ready = join(root, "ready");
          for (let i = 0; i < 200 && !existsSync(ready) && child.exitCode === null; i++) await Bun.sleep(10);
          if (cancel) child.kill("SIGINT");
          const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
          expect(code).toBe(cancel ? 130 : 1);
          const report: Report = JSON.parse(output);
          expect(report.runs[0]?.scenarios[0]).toMatchObject({
            status: "failed",
            samples: [],
            error: { stage: cancel ? "cancel" : "timeout" },
          });
          const pid = Number(readFileSync(ready, "utf8"));
          expect(pid).toBeGreaterThan(1);
          if (process.platform !== "win32") expect(() => process.kill(pid, 0)).toThrow();
        },
      );
    },
  );
}

const native = test.skipIf(process.env.BFFI_PROFILE_E2E !== "1");
native(
  "seven native workloads, memory and JSON through bun run profile",
  () => {
    const args = ["--iterations", "5", "--repeats", "3", "--warmup=2", "--concurrency", "2"];
    const paired = process.env.BFFI_PROFILE_AOT === "1";
    const result = cli(...args, ...(paired ? ["--aot"] : []), "--json");
    expect(result.exitCode).toBe(0);
    const report: Report = JSON.parse(result.stdout.toString());
    expect(report.schemaVersion).toBe(2);
    expect(report.runs.map((r) => r.options.mode)).toEqual(paired ? ["jit", "aot"] : ["jit"]);
    for (const run of report.runs) {
      expect(run.environment?.bunVersion).toBe(Bun.version);
      expect(run.environment?.rustVersion).toMatch(/^rustc /);
      expect(run.environment?.artifactSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(run.environment?.artifactSha256).toBe(report.runs[0]?.environment?.artifactSha256);
      expect(run.options).toMatchObject({ iterations: 5, warmup: 2, repeats: 3, concurrency: 2, json: true });
      expect(run.scenarios.map((r) => r.name)).toEqual([
        "sync",
        "buffer.64",
        "buffer.4096",
        "buffer.1048576",
        "callback",
        "async",
        "stream",
      ]);
      const peak = run.memory?.peakRssBytes;
      expect(peak === "unavailable" || typeof peak === "number").toBeTrue();
      for (const r of run.scenarios) {
        expect(r.status).toBe("ok");
        expect(r.samples).toHaveLength(3);
        expect(r.statistics).toEqual(summarize(r.samples));
        for (const s of r.samples) {
          expect(s.operations).toBe(5);
          if (r.name.startsWith("buffer.")) expect(s.bytes).toBe(5 * Number(r.name.split(".")[1]));
          if (r.name === "stream") expect(s.elements).toBe(320);
        }
        for (const field of ["heap", "rss"] as const) {
          const before = r.memory?.[`${field}BeforeBytes`],
            after = r.memory?.[`${field}AfterBytes`];
          expect(r.memory?.[`${field}DeltaBytes`]).toBe(
            typeof before === "number" && typeof after === "number" ? after - before : "unavailable",
          );
        }
      }
    }
    const solo = cli(
      "--scenario",
      "buffer",
      "--sizes",
      "32,1024",
      "--mode",
      paired ? "aot" : "jit",
      "--json",
    );
    const selected: Report = JSON.parse(solo.stdout.toString());
    expect(solo.exitCode).toBe(0);
    expect(selected.runs).toHaveLength(1);
    expect(selected.runs[0]?.scenarios.map((r) => r.name)).toEqual(["buffer.32", "buffer.1024"]);
    expect(cli("--scenario", "stream").stdout.toString()).toContain("elements/s");
  },
  15000,
);
