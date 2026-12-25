import assert from "node:assert/strict";
import { dlopen } from "bun:ffi";
import {
  bindJsCallback,
  initializeLib,
  loadRuntimeV2,
  manageSession,
  pumpUntil,
  unsetJsThread,
  type TaskV2,
} from "#bffi";

export type Fixture = { source: string; legacy: string; library: string };
type Input = Fixture & { marker: number; owned: boolean; slow: boolean; rounds: number };
export type ChurnInput = Fixture & { mode: "churn"; cycle: number; rounds: number; exact: boolean };
export type Command = { type: "run" | "drain" } | { type: "checkpoint"; id: number };
type Mark = { measuredBatches: number; completedAtMs: number | null };
type Stats = NonNullable<ReturnType<ReturnType<typeof loadRuntimeV2>["ownerStats"]>>;
export type OwnerResult = Mark & {
  warmupBatches: number;
  acceptedTasks: number;
  completedTasks: number;
  latencyMs: { count: number; method: string; p50: number; p95: number; p99: number };
  maxCompletionGapMs: number;
  closeMs: number;
  closeStartedAtMs: number;
  closeEndedAtMs: number;
  stats: Stats;
};
type NoticeBody =
  | { type: "failure"; error: string }
  | ({ generation: bigint } & (
      | { type: "ready"; openedAtMs: number }
      | ({ type: "progress"; id: number } & Mark)
      | ({ type: "drained" } & OwnerResult)
    ));
export type Notice = NoticeBody & { cycle: number; sentAtMs: number };

const warmupBatches = 5;
const tasksPerBatch = 16;
const ownerLimit = 32;
const closeTimeoutMs = 3000;
const clock = () => performance.timeOrigin + performance.now();

function openWorkload({ source, legacy, library }: Fixture, marker: number, owned: boolean) {
  const lib = initializeLib(JSON.parse(legacy), library, { callbacks: true });
  const probe = dlopen(library, { fixture_marker: { args: ["u64"], returns: "i32" } }).symbols.fixture_marker;
  const callback = bindJsCallback(lib, { ret: "i32", params: ["i32"] }, (x) => marker + Number(x));
  const options = owned ? ({ lifecycle: "owner-v1", limit: ownerLimit } as const) : undefined;
  const api = loadRuntimeV2(source, library, options);
  const session = owned ? manageSession(api) : undefined;
  const { later, rows, find } = api.functions;
  assert(later && rows && find);
  let acceptedTasks = 0;
  let completedTasks = 0;

  const batch = async (record?: (latencyMs: number, now: number) => void, delay = false) => {
    assert.equal(probe(callback.handle), marker + 1);
    assert.equal(find(0n), 42);
    const stream = rows(0n) as AsyncIterableIterator<number>;
    try {
      assert.equal((await stream.next()).value, 7);
      const tasks = Array.from({ length: tasksPerBatch }, () => {
        const start = performance.now();
        const task = later(0n) as TaskV2;
        acceptedTasks++;
        return task.then((value) => {
          const now = performance.now();
          assert.equal(value, 42);
          completedTasks++;
          record?.(now - start, now);
          return value;
        });
      });
      if (delay) await Bun.sleep(25);
      await pumpUntil(Promise.all(tasks), api.pump);
      assert.equal((await stream.next()).value, 42);
    } finally {
      await stream.return?.();
    }
  };

  async function release() {
    const start = performance.now();
    callback.revoke();
    assert.equal(probe(callback.handle), -1);
    if (session) assert.equal(await session.close({ timeoutMs: closeTimeoutMs, pump: api.pump }), "closed");
    else api.dispose();
    const end = performance.now();
    const stats = owned ? api.ownerStats() : undefined;
    return {
      closeMs: end - start,
      closeStartedAtMs: performance.timeOrigin + start,
      closeEndedAtMs: performance.timeOrigin + end,
      acceptedTasks,
      completedTasks,
      stats,
    };
  }
  return { batch, release, ownerStats: api.ownerStats, unregister: () => unsetJsThread(lib) };
}

async function run(input: Input) {
  const { marker, owned, slow, rounds } = input;
  const workload = openWorkload(input, marker, owned);
  for (let i = 0; i < warmupBatches; i++) await workload.batch();
  const start = Promise.withResolvers<void>();
  addEventListener("message", () => start.resolve(), { once: true });
  postMessage({ ready: true });
  await start.promise;
  const timings: number[] = [];
  const begin = clock();
  for (let i = 0; i < rounds; i++) await workload.batch((latency) => timings.push(latency), slow && i === 0);
  const end = clock();
  const { closeMs, stats } = await workload.release();
  if (stats) {
    assert.equal(stats.outstanding, 0n);
    assert.equal(stats.undelivered, 0n);
    assert.equal(stats.pending + stats.retiring, 0);
    assert.equal(stats.delivered, BigInt((rounds + warmupBatches) * tasksPerBatch));
    assert(stats.peak <= stats.limit);
  }
  workload.unregister();
  postMessage({ begin, end, closeMs, timings, stats });
}

function measurements(exact: boolean) {
  const exactLimit = 65_536;
  let values: number[] | undefined = exact ? [] : undefined;
  const buckets = new Uint32Array(257);
  const minMs = 0.001;
  let count = 0;
  let last: number | undefined;
  let maxCompletionGapMs = 0;
  return {
    record(ms: number, now: number) {
      count++;
      if (values?.length === exactLimit) values = undefined;
      values?.push(ms);
      const bucket = Math.ceil(8 * Math.log2(Math.max(ms, minMs) / minMs));
      assert(bucket < buckets.length, "task latency exceeded histogram range");
      buckets[bucket] = (buckets[bucket] ?? 0) + 1;
      if (last !== undefined) maxCompletionGapMs = Math.max(maxCompletionGapMs, now - last);
      last = now;
    },
    summary() {
      const sorted = values?.toSorted((a, b) => a - b);
      const percentile = (fraction: number) => {
        const rank = Math.ceil(fraction * count);
        if (rank === 0) return 0;
        if (sorted) return sorted[rank - 1] ?? 0;
        let seen = 0;
        for (const [bucket, observations] of buckets.entries()) {
          seen += observations;
          if (seen >= rank) return minMs * 2 ** (bucket / 8);
        }
        throw new Error("latency histogram is incomplete");
      };
      return {
        maxCompletionGapMs,
        latencyMs: {
          count,
          method: sorted ? "exact-nearest-rank" : "log2-bucket-upper-bound",
          p50: percentile(0.5),
          p95: percentile(0.95),
          p99: percentile(0.99),
        },
      };
    },
  };
}

async function runChurn(input: ChurnInput, send: (body: NoticeBody) => void) {
  const { cycle, rounds, exact } = input;
  const workload = openWorkload(input, cycle, true);
  const openedAtMs = clock();
  const generation = workload.ownerStats()?.generation;
  assert(generation && generation > 0n);
  let measuredBatches = 0;
  let completedAtMs: number | null = null;
  const timings = measurements(exact);
  const progress = (id: number) => {
    assert.equal(workload.ownerStats()?.generation, generation);
    send({ type: "progress", id, generation, measuredBatches, completedAtMs });
  };
  const measure = async () => {
    await workload.batch(timings.record);
    measuredBatches++;
    completedAtMs = clock();
  };

  let slot = Promise.withResolvers<Command>();
  const control: { command?: Command } = {};
  const receive = (event: MessageEvent<Command>) => {
    control.command = event.data;
    slot.resolve(event.data);
  };
  const expect = async (type: "run" | "drain") => {
    assert.equal((await slot.promise).type, type);
    slot = Promise.withResolvers<Command>();
    delete control.command;
  };

  for (let i = 0; i < warmupBatches; i++) await workload.batch();
  addEventListener("message", receive);
  try {
    send({ type: "ready", generation, openedAtMs });
    await expect("run");
    if (cycle === 0) {
      // Only one checkpoint can be outstanding. Finish the current batch and
      // at least one started after seeing the request before acknowledging it.
      while (control.command?.type !== "drain") {
        const checkpoint = control.command;
        await measure();
        if (checkpoint?.type === "checkpoint") {
          delete control.command;
          progress(checkpoint.id);
        }
      }
    } else {
      const midpoint = Math.floor(rounds / 2);
      for (let i = 0; i < midpoint; i++) await measure();
      progress(1);
      await expect("run");
      for (let i = midpoint; i < rounds; i++) await measure();
      progress(2);
      await expect("drain");
    }

    const { stats, ...close } = await workload.release();
    assert(stats);
    assert.equal(stats.generation, generation);
    assert.equal(stats.state, "closed");
    assert.equal(stats.limit, BigInt(ownerLimit));
    assert.equal(stats.outstanding, 0n);
    assert.equal(stats.queued, 0n);
    assert.equal(stats.undelivered, 0n);
    assert.equal(stats.pending, 0);
    assert.equal(stats.retiring, 0);
    assert.equal(stats.cancelled, 0n);
    assert.equal(stats.lost, 0n);
    assert(stats.peak <= stats.limit);
    const expected = (measuredBatches + warmupBatches) * tasksPerBatch;
    assert.equal(stats.delivered, BigInt(expected));
    assert.equal(close.acceptedTasks, expected);
    assert.equal(close.completedTasks, expected);
    const metrics = timings.summary();
    assert.equal(metrics.latencyMs.count, measuredBatches * tasksPerBatch);
    workload.unregister();
    send({
      type: "drained",
      generation,
      warmupBatches,
      measuredBatches,
      completedAtMs,
      ...close,
      ...metrics,
      stats,
    });
  } finally {
    removeEventListener("message", receive);
  }
}

addEventListener(
  "message",
  (event: MessageEvent<Input | ChurnInput>) => {
    const input = event.data;
    if ("mode" in input) {
      const send = (body: NoticeBody) => postMessage({ ...body, cycle: input.cycle, sentAtMs: clock() });
      void runChurn(input, send).catch((error: unknown) =>
        send({
          type: "failure",
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }),
      );
    } else {
      void run(input).catch((error: unknown) => postMessage({ failure: String(error) }));
    }
  },
  { once: true },
);
