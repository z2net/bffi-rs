// Run from the root with the release fixture. The same script works on
// the baseline by passing "before" with the identical fixture sources.
import { join } from "node:path";
import { suffix } from "bun:ffi";
const dir = join(process.cwd(), "target/runtime-v2/release");
const library = join(dir, (suffix === "dll" ? "" : "lib") + "runtime_v2." + suffix);
const fixtureProgram = join(dir, suffix === "dll" ? "runtime-v2.exe" : "runtime-v2");
if (process.argv[2] === "churn") {
  const { runOwnerChurn } = await import("./owner-churn.ts");
  await runOwnerChurn(process.argv[3], library, fixtureProgram);
} else {
  const emit = (...args: string[]) => Bun.spawnSync([fixtureProgram, ...args]).stdout.toString();
  const source = emit(),
    legacy = emit("legacy");
  const owned = process.argv[2] !== "before",
    count = Number(process.argv[3] ?? 2),
    rounds = Number(process.argv[4] ?? 100);
  const slow = process.argv[5] === "slow";
  interface Sample {
    begin: number;
    end: number;
    timings: number[];
    closeMs: number;
    stats?: { generation: bigint };
  }
  function send(worker: Worker, data: unknown) {
    return new Promise<Sample>((resolve, reject) => {
      worker.addEventListener(
        "message",
        (event) => {
          if (event.data.failure) reject(new Error(event.data.failure));
          else resolve(event.data);
        },
        { once: true },
      );
      worker.addEventListener("error", (event) => reject(event.error ?? new Error(event.message)), {
        once: true,
      });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker channel
      worker.postMessage(data);
    });
  }
  const workers = Array.from({ length: count }, () => new Worker(join(import.meta.dir, "owner-worker.ts")));
  const exits = workers.map(
    (worker) =>
      new Promise<void>((resolve) => worker.addEventListener("close", () => resolve(), { once: true })),
  );
  const timeout = setTimeout(() => {
    throw new Error("Worker timeout");
  }, 30000);
  await Promise.all(
    workers.map((worker, marker) =>
      send(worker, { source, legacy, library, marker, owned, rounds, slow: slow && marker === 0 }),
    ),
  );
  const rssStart = process.memoryUsage().rss;
  const samples = await Promise.all(workers.map((worker) => send(worker, "start")));
  await Promise.all(exits);
  clearTimeout(timeout);
  if (owned && new Set(samples.map((s) => s.stats?.generation)).size !== count)
    throw new Error("expected one shared native generation sequence");
  const wallMs = Math.max(...samples.map((s) => s.end)) - Math.min(...samples.map((s) => s.begin));
  const ms = samples.flatMap((s) => s.timings).toSorted((a, b) => a - b);
  const percentile = (p: number) => ms[Math.ceil(ms.length * p) - 1];
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        owned,
        count,
        rounds,
        slow,
        wallMs,
        rssStart,
        maxRSS: process.resourceUsage().maxRSS,
        throughput: (ms.length * 1000) / wallMs,
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        workers: samples.map((s) => ({
          durationMs: s.end - s.begin,
          closeMs: s.closeMs,
          stats: s.stats ?? null,
        })),
      },
      (_, v) => (typeof v === "bigint" ? String(v) : v),
    ),
  );
}
