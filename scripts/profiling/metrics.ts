// SPDX-License-Identifier: MIT
export interface Sample {
  durationMs: number;
  operations: number;
  bytes?: number;
  elements?: number;
}

export function summarize(samples: Sample[]) {
  const sorted = samples.map((s) => s.durationMs).toSorted((a, b) => a - b);
  const operations = samples[0]?.operations ?? 0;
  if (
    !Number.isSafeInteger(operations) ||
    operations < 1 ||
    !sorted.length ||
    samples.some((s) => s.operations !== operations || !Number.isFinite(s.durationMs) || s.durationMs <= 0)
  )
    throw new Error("invalid or unequal batches");
  const at = (i: number) => sorted[i] ?? NaN;
  const mid = (sorted.length - 1) / 2;
  const medianMs = (at(Math.floor(mid)) + at(Math.ceil(mid))) / 2;
  const percentile = (p: number) => at(Math.ceil(sorted.length * p) - 1);
  const seconds = medianMs / 1000;
  const first = samples[0];
  return {
    minMs: at(0),
    maxMs: at(sorted.length - 1),
    medianMs,
    p90Ms: percentile(0.9),
    p95Ms: percentile(0.95),
    nsPerOperation: (medianMs * 1e6) / operations,
    operationsPerSecond: operations / seconds,
    ...(first?.bytes ? { bytesPerSecond: first.bytes / seconds } : {}),
    ...(first?.elements
      ? { elementsPerSecond: first.elements / seconds, nsPerElement: (medianMs * 1e6) / first.elements }
      : {}),
  };
}

export type Reading = number | "unavailable";
export interface Snapshot {
  rss: Reading;
  heap: Reading;
}

export function memory(): Snapshot {
  try {
    const { rss, heapUsed } = process.memoryUsage();
    return {
      rss: Number.isFinite(rss) ? rss : "unavailable",
      heap: Number.isFinite(heapUsed) ? heapUsed : "unavailable",
    };
  } catch {
    return { rss: "unavailable", heap: "unavailable" };
  }
}

function delta(a: Reading, b: Reading): Reading {
  return typeof a === "number" && typeof b === "number" ? b - a : "unavailable";
}

export function changes(before: Snapshot, after: Snapshot) {
  return {
    rssBeforeBytes: before.rss,
    rssAfterBytes: after.rss,
    rssDeltaBytes: delta(before.rss, after.rss),
    heapBeforeBytes: before.heap,
    heapAfterBytes: after.heap,
    heapDeltaBytes: delta(before.heap, after.heap),
  };
}
