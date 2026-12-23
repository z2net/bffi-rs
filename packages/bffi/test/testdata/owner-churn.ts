import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChurnInput, Command, Fixture, Notice, OwnerResult } from "./owner-worker.ts";

const profiles = {
  acceptance: { replacements: 8, batchesPerB: 20, targetMs: 60_000, reserveMs: 10_000 },
  soak: { replacements: 500, batchesPerB: 100, targetMs: 600_000, reserveMs: 10_000 },
};
const workerDrainMs = 5_000;
const clock = () => performance.timeOrigin + performance.now();
const rss = () => process.memoryUsage().rss;

type Success = Exclude<Notice, { type: "failure" }>;
type Received<T> = T & { receivedAtMs: number };
type Ready = Received<Extract<Success, { type: "ready" }>>;
type Progress = Received<Extract<Success, { type: "progress" }>>;
type Exit = { code: number; receivedAtMs: number };
type FinishedOwner = Received<Extract<Success, { type: "drained" }>> & { workerExit: Exit };
type Checkpoints = Record<"beforeOpen" | "afterReady" | "duringWork" | "beforeDrain" | "afterExit", Progress>;
type Window = ReturnType<typeof progressBetween>;
type Replacement = {
  cycle: number;
  generation: bigint;
  bTiming: {
    createdAtMs: number;
    ready: Ready;
    halfway: Progress;
    workDone: Progress;
    drainRequestedAtMs: number;
  };
  afterBWarmupBytes: number;
  afterReplacementBytes: number;
  aCheckpoints: Checkpoints;
  aProgress: {
    betweenReplacements: Window | null;
    acrossOpenAndWarmup: Window;
    acrossFirstHalf: Window;
    acrossSecondHalf: Window;
    acrossDrainAndExit: Window;
  };
};

class ChurnWorker {
  private worker: Worker;
  private notice = Promise.withResolvers<Received<Success>>();
  private hasNotice = false;
  private exit = Promise.withResolvers<Exit>();
  generation: bigint | undefined;
  lastNotice: Received<Notice> | undefined;
  lastCommand: Command["type"] | undefined;
  workerExit: Exit | undefined;
  readonly createdAtMs = clock();

  constructor(
    public readonly cycle: number,
    fixture: Fixture,
    rounds: number,
    exact: boolean,
    private readonly fail: (error: unknown) => void,
  ) {
    this.worker = new Worker(join(import.meta.dir, "owner-worker.ts"));
    this.worker.addEventListener("message", (event: MessageEvent<Notice>) => {
      try {
        const { data } = event;
        assert.equal(data.cycle, cycle, "wrong worker cycle");
        assert(!this.hasNotice, "unexpected second notice from the same worker");
        const message = { ...data, receivedAtMs: clock() };
        this.lastNotice = message;
        if (message.type === "failure") throw new Error(message.error);
        assert(message.generation > 0n, "invalid owner generation");
        if (this.generation !== undefined) assert.equal(message.generation, this.generation);
        else assert.equal(message.type, "ready");
        this.hasNotice = true;
        this.notice.resolve(message);
      } catch (error) {
        this.fail(error);
      }
    });
    this.worker.addEventListener("error", (event) => {
      event.preventDefault();
      this.fail(event.error ?? new Error(event.message));
    });
    this.worker.addEventListener(
      "close",
      (event) => {
        this.workerExit = { code: event.code, receivedAtMs: clock() };
        if (event.code !== 0) this.fail(new Error(`Worker cycle ${cycle} exited with code ${event.code}`));
        this.exit.resolve(this.workerExit);
      },
      { once: true },
    );
    this.post({ ...fixture, mode: "churn", cycle, rounds, exact });
  }

  post(message: ChurnInput | Command) {
    if ("type" in message) this.lastCommand = message.type;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker channel
    this.worker.postMessage(message);
  }

  async next<T extends Success["type"]>(type: T) {
    const message = await this.notice.promise;
    this.hasNotice = false;
    this.notice = Promise.withResolvers<Received<Success>>();
    assert.equal(message.type, type, `Worker cycle ${this.cycle}`);
    return message as Received<Extract<Success, { type: T }>>;
  }

  async drain(): Promise<FinishedOwner> {
    const timeout = setTimeout(() => {
      this.fail(new Error(`Worker cycle ${this.cycle} drain and close deadline exceeded`));
    }, workerDrainMs);
    try {
      this.post({ type: "drain" });
      // The close event can be queued independently of messages.
      const [row, workerExit] = await Promise.all([this.next("drained"), this.exit.promise]);
      assert.equal(workerExit.code, 0);
      return { ...row, workerExit };
    } finally {
      clearTimeout(timeout);
    }
  }

  diagnostic() {
    return {
      cycle: this.cycle,
      createdAtMs: this.createdAtMs,
      lastCommand: this.lastCommand ?? null,
      lastNotice: this.lastNotice ?? null,
      workerExit: this.workerExit ?? null,
    };
  }
}

async function emit(fixtureProgram: string, ...args: string[]) {
  const child = Bun.spawn([fixtureProgram, ...args], { stdout: "pipe", stderr: "inherit", timeout: 5000 });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  assert.equal(code, 0, "could not emit the release runtime-v2 fixture");
  assert(output.length > 0, "the release runtime-v2 fixture returned an empty descriptor");
  return output;
}

function progressBetween(from: Progress, to: Progress) {
  assert(from.completedAtMs !== null && to.completedAtMs !== null);
  const completedBatches = to.measuredBatches - from.measuredBatches;
  const elapsedBetweenBatchCompletionsMs = to.completedAtMs - from.completedAtMs;
  assert(completedBatches > 0, "A did not complete any new batches");
  assert(elapsedBetweenBatchCompletionsMs >= 0);
  return { completedBatches, elapsedBetweenBatchCompletionsMs };
}

export async function runOwnerChurn(profile: string | undefined, library: string, fixtureProgram: string) {
  assert(profile === "acceptance" || profile === "soak", "usage: owner-scale.ts churn acceptance|soak");
  const config = profiles[profile];
  const startedAtMs = clock();
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const generations = new Set<bigint>();
  const owners: FinishedOwner[] = [];
  let a: ChurnWorker | undefined;
  let b: ChurnWorker | undefined;
  let aReady: Ready | null = null;
  let aWarmupRssBytes: number | null = null;
  let finalRssBytes: number | null = null;
  let stopReason: "replacement-limit" | "time-limit" | null = null;
  const replacements: Replacement[] = [];
  const fatal = Promise.withResolvers<never>();

  function report(status: "PASS" | "FAIL", error?: unknown) {
    const aggregate = owners.reduce(
      (totals, owner: OwnerResult) => ({
        measuredBatches: totals.measuredBatches + owner.measuredBatches,
        warmupBatches: totals.warmupBatches + owner.warmupBatches,
        acceptedTasks: totals.acceptedTasks + owner.acceptedTasks,
        completedTasks: totals.completedTasks + owner.completedTasks,
        latencySamples: totals.latencySamples + owner.latencyMs.count,
        maxCloseMs: Math.max(totals.maxCloseMs, owner.closeMs),
        maxCompletionGapMs: Math.max(totals.maxCompletionGapMs, owner.maxCompletionGapMs),
      }),
      {
        measuredBatches: 0,
        warmupBatches: 0,
        acceptedTasks: 0,
        completedTasks: 0,
        latencySamples: 0,
        maxCloseMs: 0,
        maxCompletionGapMs: 0,
      },
    );
    const peak = process.resourceUsage().maxRSS;
    const record = {
      schemaVersion: 1,
      status,
      error: error instanceof Error ? (error.stack ?? error.message) : (error ?? null),
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
      profile,
      config: { ...config, workerDrainMs },
      startedAtMs,
      elapsedMs: elapsed(),
      stopReason,
      completedReplacements: replacements.length,
      aReady,
      aggregate,
      memory: {
        afterAWarmupBytes: aWarmupRssBytes,
        afterFinalDrainBytes: finalRssBytes,
        processPeakKiB: peak > 0 ? peak : null,
      },
      owners,
      replacements,
      activeOnFailure: status === "FAIL" ? [a?.diagnostic(), b?.diagnostic()].filter(Boolean) : null,
    };
    const json = JSON.stringify(record, (_, value) => (typeof value === "bigint" ? String(value) : value));
    writeFileSync(1, json + "\n");
  }

  async function ready(worker: ChurnWorker) {
    const message = await worker.next("ready");
    assert(!generations.has(message.generation), "owner generation was reused");
    generations.add(message.generation);
    worker.generation = message.generation;
    return message;
  }

  async function exercise() {
    const source = await emit(fixtureProgram);
    const legacy = await emit(fixtureProgram, "legacy");
    const fixture = { source, legacy, library };
    const activeA = new ChurnWorker(0, fixture, 0, profile === "acceptance", fatal.reject);
    a = activeA;
    aReady = await ready(activeA);
    aWarmupRssBytes = rss();
    activeA.post({ type: "run" });
    let checkpointId = 0;
    async function checkpoint() {
      const id = ++checkpointId;
      activeA.post({ type: "checkpoint", id });
      const message = await activeA.next("progress");
      assert.equal(message.id, id, "unexpected A checkpoint");
      assert(message.measuredBatches > 0 && message.completedAtMs !== null, "A did not complete a batch");
      return message;
    }

    let priorExit: Progress | undefined;
    for (let cycle = 1; cycle <= config.replacements; cycle++) {
      const beforeOpen = await checkpoint();
      if (elapsed() >= config.targetMs) {
        stopReason = "time-limit";
        break;
      }
      const activeB = new ChurnWorker(cycle, fixture, config.batchesPerB, true, fatal.reject);
      b = activeB;
      const bReady = await ready(activeB);
      const afterBWarmupBytes = rss();
      const afterReady = await checkpoint();
      activeB.post({ type: "run" });
      const halfway = await activeB.next("progress");
      assert.equal(halfway.id, 1);
      assert.equal(halfway.measuredBatches, config.batchesPerB / 2);
      const duringWork = await checkpoint();
      activeB.post({ type: "run" });
      const workDone = await activeB.next("progress");
      assert.equal(workDone.id, 2);
      assert.equal(workDone.measuredBatches, config.batchesPerB);
      const beforeDrain = await checkpoint();
      const drainRequestedAtMs = clock();
      const result = await activeB.drain();
      assert.equal(result.measuredBatches, config.batchesPerB);
      owners.push(result);
      b = undefined;
      const afterReplacementBytes = rss();
      const afterExit = await checkpoint();
      replacements.push({
        cycle,
        generation: result.generation,
        bTiming: { createdAtMs: activeB.createdAtMs, ready: bReady, halfway, workDone, drainRequestedAtMs },
        afterBWarmupBytes,
        afterReplacementBytes,
        aCheckpoints: { beforeOpen, afterReady, duringWork, beforeDrain, afterExit },
        aProgress: {
          betweenReplacements: priorExit ? progressBetween(priorExit, beforeOpen) : null,
          acrossOpenAndWarmup: progressBetween(beforeOpen, afterReady),
          acrossFirstHalf: progressBetween(afterReady, duringWork),
          acrossSecondHalf: progressBetween(duringWork, beforeDrain),
          acrossDrainAndExit: progressBetween(beforeDrain, afterExit),
        },
      });
      priorExit = afterExit;
      if (elapsed() >= config.targetMs) {
        stopReason = "time-limit";
        break;
      }
    }
    stopReason ??= "replacement-limit";
    owners.unshift(await activeA.drain());
    a = undefined;
    finalRssBytes = rss();
    assert(replacements.length > 0, "no B replacement completed");
    if (profile === "acceptance") assert.equal(replacements.length, config.replacements);
  }

  const watchdog = setTimeout(
    () => fatal.reject(new Error("Worker churn final deadline exceeded")),
    config.targetMs + config.reserveMs,
  );
  try {
    await Promise.race([fatal.promise, exercise()]);
    assert(elapsed() < config.targetMs + config.reserveMs, "Worker churn final deadline exceeded");
    report("PASS");
  } catch (error) {
    try {
      report("FAIL", error);
    } finally {
      process.exit(1);
    }
  } finally {
    clearTimeout(watchdog);
  }
}
