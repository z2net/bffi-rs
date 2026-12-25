// SPDX-License-Identifier: MIT
const cases = ["sync", "buffer", "callback", "async", "stream"] as const;
export type Scenario = (typeof cases)[number];
export interface ProfileOptions {
  scenario: Scenario | "all";
  mode: "jit" | "aot";
  iterations: number;
  warmup: number;
  repeats: number;
  concurrency: number;
  timeoutMs: number;
  bufferSizes: number[];
  json: boolean;
}

export const streamLength = 64;
export interface Plan {
  kind: Scenario;
  name: string;
  bytes: number;
}

export function plan(options: ProfileOptions): Plan[] {
  const rows: Plan[] = [];
  for (const kind of cases) {
    if (options.scenario !== "all" && options.scenario !== kind) continue;
    if (kind === "buffer") {
      for (const bytes of options.bufferSizes) rows.push({ kind, name: "buffer." + bytes, bytes });
    } else rows.push({ kind, name: kind, bytes: 0 });
  }
  return rows;
}

function integer(key: string, value: string, max: number) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max)
    throw new Error(key + " must be an integer from 1 to " + max);
  return Number(value);
}

export function parse(args: string[]) {
  const options: ProfileOptions = {
    scenario: "all",
    mode: "jit",
    iterations: 16,
    warmup: 1,
    repeats: 7,
    concurrency: 8,
    timeoutMs: 30000,
    bufferSizes: [64, 4096, 1048576],
    json: false,
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const split = arg.indexOf("=");
    const flag = split < 0 ? arg : arg.slice(0, split);
    const key = flag === "--repetitions" ? "--repeats" : flag;
    if (seen.has(key)) throw new Error("duplicate argument " + key);
    seen.add(key);
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--aot") continue;
    const value = split < 0 ? (args[++i] ?? "") : arg.slice(split + 1);
    switch (key) {
      case "--scenario":
        if (value !== "all" && !cases.some((c) => c === value)) throw new Error("invalid scenario " + value);
        options.scenario = value as ProfileOptions["scenario"];
        break;
      case "--mode":
        if (value !== "jit" && value !== "aot") throw new Error("invalid mode " + value);
        options.mode = value;
        break;
      case "--iterations":
        options.iterations = integer(key, value, 1000000);
        break;
      case "--warmup":
        options.warmup = integer(key, value, 10);
        break;
      case "--repeats":
        options.repeats = integer(key, value, 100);
        break;
      case "--concurrency":
        options.concurrency = integer(key, value, 64);
        break;
      case "--timeout-ms":
        options.timeoutMs = integer(key, value, 120000);
        break;
      case "--sizes": {
        const sizes = value.split(",");
        if (sizes.length > 16) throw new Error("at most 16 sizes");
        options.bufferSizes = sizes.map((v) => integer(key, v, 4194304));
        if (new Set(options.bufferSizes).size !== sizes.length) throw new Error("duplicate size");
        break;
      }
      default:
        throw new Error("invalid argument " + arg);
    }
  }
  const paired = seen.has("--aot");
  if (paired && seen.has("--mode")) throw new Error("choose --mode or paired --aot");
  const rows = plan(options);
  if (seen.has("--sizes") && !rows.some((r) => r.kind === "buffer"))
    throw new Error("--sizes requires buffer or all");
  if (seen.has("--concurrency") && !rows.some((r) => r.kind === "async"))
    throw new Error("--concurrency requires async or all");
  const total = options.iterations * (options.warmup + options.repeats);
  const workers = paired ? 2 : 1;
  const operations =
    workers * rows.reduce((sum, r) => sum + total * (r.kind === "stream" ? 1 + streamLength : 1), 0);
  const payloadBytes = workers * rows.reduce((sum, r) => sum + total * r.bytes, 0);
  if (operations > 5000000 || payloadBytes > 16 * 1024 ** 3)
    throw new Error("budget exceeded: " + operations + " operations, " + payloadBytes + " payload bytes");
  return { options, paired, budget: { operations, payloadBytes } };
}
