// SPDX-License-Identifier: MIT
import { join } from "node:path";
import { parse, type ProfileOptions } from "./config.ts";
import { decode, failure, human, type Run } from "./report.ts";

const root = join(import.meta.dir, "../..");

async function launch(
  options: ProfileOptions,
  args: string[],
  deadline: number,
  signal: AbortSignal,
): Promise<Run> {
  const aot = options.mode === "aot";
  const executable = join(root, "target/profile/worker-aot" + (process.platform === "win32" ? ".exe" : ""));
  if (aot && (!Bun.version.startsWith("1.5.") || !(await Bun.file(executable).exists())))
    return failure(
      options,
      "aot",
      "requires Bun 1.5 and a prebuilt target/profile/worker-aot. See scripts/profiling/README.md",
      true,
    );
  if (signal.aborted) return failure(options, "cancel", "profile cancelled");
  const start = performance.now();
  if (start >= deadline) return failure(options, "timeout", "profile timeout");
  const command = aot ? [executable] : [process.execPath, "scripts/profiling/worker.ts"];
  const child = Bun.spawn([...command, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const cancel = () => child.kill("SIGKILL");
  signal.addEventListener("abort", cancel, { once: true });
  let expired = false;
  const timer = setTimeout(
    () => {
      expired = true;
      cancel();
    },
    Math.max(1, deadline - performance.now()),
  );
  try {
    const [code, output, diagnostics] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const end = performance.now();
    if (signal.aborted) return failure(options, "cancel", "profile cancelled");
    if (expired || end >= deadline) return failure(options, "timeout", "profile timeout");
    if (code !== 0)
      return failure(
        options,
        "worker",
        "exit " + code + " " + (child.signalCode ?? "") + " " + diagnostics.trim(),
      );
    if (diagnostics) process.stderr.write(diagnostics);
    try {
      let peak: number | undefined;
      try {
        peak = child.resourceUsage()?.maxRSS;
      } catch {
        /* No resource accounting on this host. */
      }
      return decode(
        output,
        options,
        end - start,
        peak && peak > 0 && Number.isFinite(peak) ? peak : "unavailable",
      );
    } catch (error) {
      return failure(options, "decode", "invalid worker result: " + String(error));
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    if (child.exitCode === null && !child.signalCode) {
      cancel();
      await child.exited;
    }
  }
}

export async function collect(args: string[], signal: AbortSignal) {
  const { options, paired, budget } = parse(args);
  const deadline = performance.now() + options.timeoutMs;
  const runs: Run[] = [];
  const modes: ProfileOptions["mode"][] = paired ? ["jit", "aot"] : [options.mode];
  for (const mode of modes) {
    const current = { ...options, mode };
    const flags = paired ? [...args.filter((a) => a !== "--aot"), "--mode=" + mode] : args;
    let run: Run;
    try {
      run = await launch(current, flags, deadline, signal);
    } catch (error) {
      run = failure(current, "spawn", String(error));
    }
    const first = runs[0]?.environment;
    const env = run.environment;
    if (
      first &&
      env &&
      (first.artifactSha256 !== env.artifactSha256 ||
        first.exportsHash !== env.exportsHash ||
        first.abiVersion !== env.abiVersion ||
        first.bffiVersion !== env.bffiVersion ||
        first.rustVersion !== env.rustVersion)
    )
      run = failure(current, "compare", "mismatched fixture, rebuild both workers");
    runs.push(run);
  }
  return { schemaVersion: 2, budget, runs };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.info(
        "bun run profile [--scenario all|sync|buffer|callback|async|stream] [--mode jit|aot | --aot] [--json]",
      );
      console.info(
        "[--iterations 16] [--warmup 1] [--repeats 7] [--sizes 64,4096,1048576] [--concurrency 8] [--timeout-ms 30000]",
      );
      console.info(
        "Build the trusted local fixture first. See scripts/profiling/README.md. --aot runs JIT then AOT.",
      );
    } else {
      const report = await collect(args, controller.signal);
      if (args.includes("--json")) console.info(JSON.stringify(report));
      else human(report.runs);
      for (const run of report.runs) {
        const messages = new Set<string>();
        for (const row of run.scenarios)
          if (row.error) {
            const label = run.environment ? run.options.mode + " " + row.name : run.options.mode;
            messages.add(label + " " + row.status + " at " + row.error.stage + ": " + row.error.message);
          }
        for (const message of messages) console.error(message);
        if (messages.size) process.exitCode = 1;
      }
      if (controller.signal.aborted) process.exitCode = 130;
    }
  } catch (error) {
    console.error(String(error));
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
