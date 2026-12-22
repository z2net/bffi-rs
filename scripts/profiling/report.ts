// SPDX-License-Identifier: MIT
import { plan, streamLength, type ProfileOptions } from "./config.ts";
import { changes, summarize, type Reading, type Sample, type Snapshot } from "./metrics.ts";
import type { RawRun } from "./worker.ts";

type Failure = { stage: string; message: string };
interface Result {
  name: string;
  unit: "call" | "stream";
  status: "ok" | "failed" | "unavailable";
  samples: Sample[];
  statistics?: ReturnType<typeof summarize>;
  memory?: ReturnType<typeof changes>;
  error?: Failure;
}
export interface Run {
  options: ProfileOptions;
  environment: RawRun["environment"] | null;
  scenarios: Result[];
  endToEndMs?: number;
  workerEntryMs?: number;
  loadMs?: number;
  memory?: ReturnType<typeof changes> & {
    peakRssBytes: Reading;
    rssAfterDisposeBytes: Reading;
    heapAfterDisposeBytes: Reading;
  };
}

export function failure(options: ProfileOptions, stage: string, message: string, unavailable = false): Run {
  return {
    options,
    environment: null,
    scenarios: plan(options).map((row) => ({
      name: row.name,
      unit: row.kind === "stream" ? "stream" : "call",
      status: unavailable ? "unavailable" : "failed",
      samples: [],
      error: { stage, message },
    })),
  };
}

const metric = (v: Reading) => v === "unavailable" || (Number.isSafeInteger(v) && v >= 0);
function valid(snapshot: Snapshot) {
  return metric(snapshot.rss) && metric(snapshot.heap);
}

// The worker supplies measurements only. Validate before deriving any rates.
export function decode(
  output: string,
  options: ProfileOptions,
  endToEndMs: number,
  peakRssBytes: Reading,
): Run {
  const raw: RawRun & { afterDispose: Snapshot } = JSON.parse(output);
  const rows = plan(options);
  const env = raw.environment;
  if (
    raw.schemaVersion !== 2 ||
    JSON.stringify(raw.options) !== JSON.stringify(options) ||
    env.mode !== options.mode ||
    env.revision !== Bun.revision ||
    env.bunVersion !== Bun.version ||
    env.platform !== process.platform ||
    env.architecture !== process.arch ||
    !env.rustVersion.startsWith("rustc ") ||
    typeof env.cpuModel !== "string" ||
    typeof env.bffiVersion !== "string" ||
    !env.bffiVersion ||
    !/^[a-f0-9]{64}$/.test(env.artifactSha256) ||
    !/^\d+$/.test(env.exportsHash) ||
    !Number.isSafeInteger(env.abiVersion) ||
    env.abiVersion < 1 ||
    ![raw.enteredMs, raw.loadMs].every((t) => Number.isFinite(t) && t >= 0) ||
    ![raw.before, raw.after, raw.afterDispose].every(valid) ||
    !Array.isArray(raw.rows) ||
    raw.rows.length !== rows.length
  )
    throw new Error("incompatible worker or configuration, rebuild the fixture and worker");
  const scenarios = rows.map((row, i): Result => {
    const r = raw.rows[i];
    if (
      !r ||
      r.name !== row.name ||
      !Array.isArray(r.samples) ||
      r.samples.length > options.repeats ||
      (!r.error && r.samples.length !== options.repeats) ||
      (r.error && (typeof r.error.stage !== "string" || typeof r.error.message !== "string")) ||
      !valid(r.before) ||
      !valid(r.after) ||
      r.samples.some(
        (s) =>
          s.operations !== options.iterations ||
          s.bytes !== (row.bytes ? row.bytes * options.iterations : undefined) ||
          s.elements !== (row.kind === "stream" ? streamLength * options.iterations : undefined),
      )
    )
      throw new Error("invalid or incomplete result for " + row.name);
    return {
      name: row.name,
      unit: row.kind === "stream" ? "stream" : "call",
      status: r.error ? "failed" : "ok",
      samples: r.samples,
      statistics: r.samples.length ? summarize(r.samples) : undefined,
      memory: changes(r.before, r.after),
      error: r.error,
    };
  });
  return {
    options,
    environment: env,
    scenarios,
    endToEndMs,
    workerEntryMs: raw.enteredMs,
    loadMs: raw.loadMs,
    memory: {
      ...changes(raw.before, raw.after),
      peakRssBytes,
      rssAfterDisposeBytes: raw.afterDispose.rss,
      heapAfterDisposeBytes: raw.afterDispose.heap,
    },
  };
}

const mib = (v: Reading) => (typeof v === "number" ? (v / 1048576).toFixed(2) : v);
function memoryLine(m: ReturnType<typeof changes>) {
  return (
    "RSS " +
    mib(m.rssBeforeBytes) +
    " → " +
    mib(m.rssAfterBytes) +
    " (Δ " +
    mib(m.rssDeltaBytes) +
    ") | JS heap " +
    mib(m.heapBeforeBytes) +
    " → " +
    mib(m.heapAfterBytes) +
    " (Δ " +
    mib(m.heapDeltaBytes) +
    ")"
  );
}

export function human(runs: Run[]) {
  for (const { options: o, environment: e, scenarios, memory, endToEndMs, workerEntryMs, loadMs } of runs) {
    console.info(
      `${o.mode} ${o.scenario} | ${o.iterations} iterations × ${o.repeats} batches (+${o.warmup} warmup) | concurrency ${o.concurrency} | sizes ${o.bufferSizes.join(",")} B | timeout ${o.timeoutMs} ms`,
    );
    if (!e) continue;
    console.info(
      `bffi ${e.bffiVersion} | Bun ${e.bunVersion} | ${e.rustVersion} | ${e.platform}-${e.architecture} | ${e.cpuModel}`,
    );
    console.info(
      `worker ${endToEndMs?.toFixed(2)} ms | entry ${workerEntryMs?.toFixed(2)} ms | load ${loadMs?.toFixed(2)} ms`,
    );
    console.info("case             status   batches    batch ms (median / p90 / p95)     ns/op      op/s");
    for (const r of scenarios) {
      const s = r.statistics;
      const label = [r.name.padEnd(16), r.status.padEnd(8), String(r.samples.length).padStart(6)].join(" ");
      if (!s) {
        console.info(label);
        continue;
      }
      const extra = s.bytesPerSecond
        ? s.bytesPerSecond.toFixed() + " B/s"
        : s.elementsPerSecond
          ? s.elementsPerSecond.toFixed() + " elements/s, " + s.nsPerElement?.toFixed(1) + " ns/element"
          : "";
      console.info(
        label,
        [s.medianMs, s.p90Ms, s.p95Ms].map((v) => v.toFixed(4).padStart(10)).join(" "),
        s.nsPerOperation.toFixed(1).padStart(10),
        s.operationsPerSecond.toFixed().padStart(10),
        r.unit + "/s",
        extra,
      );
    }
    if (memory) {
      console.info("Memory (MiB) | worker peak RSS " + mib(memory.peakRssBytes));
      console.info("run".padEnd(16), memoryLine(memory));
      for (const r of scenarios) if (r.memory) console.info(r.name.padEnd(16), memoryLine(r.memory));
    }
  }
}
