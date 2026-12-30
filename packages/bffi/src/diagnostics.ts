import {
  readActivity,
  type ActivitySnapshot,
  readRegistry,
  type RegistrySnapshot,
} from "./runtime/registry-v1.ts";
import type { loadRuntimeV2 } from "./loader/runtime-v2.ts";
import type { Category, Stage } from "./runtime/native-error-v2.ts";

type Runtime = ReturnType<typeof loadRuntimeV2>;
type State = "open" | "closing" | "closed" | "unknown";

export interface SnapshotOptions {
  /** Supply only the actual v2 loader result. Legacy callers can pass session alone. */
  api?: Pick<Runtime, "ownerStats" | "capabilities">;
  session?: { readonly state: string };
  error?: unknown;
  memory?: boolean;
  registries?: boolean;
  activity?: boolean;
}

const counters = [
  "limit",
  "outstanding",
  "queued",
  "peak",
  "admitted",
  "refused",
  "delivered",
  "cancelled",
  "undelivered",
  "lost",
  "waitNs",
  "maxWaitNs",
] as const;

export interface RuntimeSnapshot {
  version: 1;
  registries?: RegistrySnapshot;
  activity?: ActivitySnapshot;
  session: State | null;
  capabilities: Runtime["capabilities"] | null;
  owner:
    | { status: "unavailable" | "error" }
    | {
        status: "available";
        state: State;
        native: Record<(typeof counters)[number], string>;
        js: { pending: number; retiring: number; jsRefused: number };
      };
  memory:
    | { status: "disabled" | "unavailable" }
    | {
        status: "available";
        jsHeapUsedBytes: number;
        processRssBytes: number;
      };
  error: { stage: Stage | "unknown"; category: Category | "unknown" } | null;
}

function state(value: string): State {
  return value === "open" || value === "closing" || value === "closed" ? value : "unknown";
}

function readOwner(api: SnapshotOptions["api"]): RuntimeSnapshot["owner"] {
  try {
    const row = api?.ownerStats();
    if (!row) return { status: "unavailable" };
    const native = {} as Record<(typeof counters)[number], string>;
    for (const key of counters) {
      const value = row[key];
      if (typeof value !== "bigint" || value < 0n || value > 0xffff_ffff_ffff_ffffn)
        return { status: "error" };
      native[key] = value.toString();
    }
    const { pending, retiring, jsRefused } = row;
    if (![pending, retiring, jsRefused].every((n) => Number.isSafeInteger(n) && n >= 0))
      return { status: "error" };
    return { status: "available", state: state(row.state), native, js: { pending, retiring, jsRefused } };
  } catch {
    return { status: "error" };
  }
}

function memory(): RuntimeSnapshot["memory"] {
  try {
    const { heapUsed, rss } = process.memoryUsage();
    if (Number.isSafeInteger(heapUsed) && heapUsed >= 0 && Number.isSafeInteger(rss) && rss >= 0)
      return { status: "available", jsHeapUsedBytes: heapUsed, processRssBytes: rss };
  } catch {
    // Process metrics are optional.
  }
  return { status: "unavailable" };
}

const stages: readonly Stage[] = [
  "sync.call",
  "async.attach",
  "async.reject",
  "stream.item",
  "stream.next",
  "stream.producer",
  "wire.decode",
];
const categories: readonly Category[] = [
  "typed",
  "framework",
  "timeout",
  "cancelled",
  "resource",
  "transport",
];

function labels(error: unknown): RuntimeSnapshot["error"] {
  if (error === undefined) return null;
  try {
    const { stage, category } = error as { stage: unknown; category: unknown };
    return {
      stage: stages.find((x) => x === stage) ?? "unknown",
      category: categories.find((x) => x === category) ?? "unknown",
    };
  } catch {
    return { stage: "unknown", category: "unknown" };
  }
}

/** One synchronous observation. Never drives the loop or requests shutdown. */
export function runtimeSnapshot({
  api,
  session,
  error,
  memory: includeMemory = true,
  registries = false,
  activity = false,
}: SnapshotOptions = {}): RuntimeSnapshot {
  const known: Runtime["capabilities"] = [
    "typed-wire",
    "error-frame",
    "bounded",
    "async",
    "stream",
    "wake-revoke",
    "classes",
  ];
  const owner = readOwner(api);
  return {
    version: 1,
    session: session ? state(session.state) : null,
    capabilities: api ? known.filter((bit) => api.capabilities.includes(bit)) : null,
    owner,
    ...(activity
      ? { activity: readActivity(api, owner.status === "available" ? owner.state : owner.status) }
      : {}),
    ...(registries
      ? { registries: readRegistry(api, owner.status === "available" ? owner.state : owner.status) }
      : {}),
    memory: includeMemory ? memory() : { status: "disabled" },
    error: labels(error),
  };
}

type FullSession = ReturnType<typeof import("./runtime/full-delivery.ts").openFullSession>;
type FullReport = Readonly<Record<string, bigint>> | null;

function fullCounts(report: () => FullReport) {
  try {
    const row = report();
    if (!row) return { status: "unavailable" } as const;
    return {
      status: "available",
      counters: Object.fromEntries(
        Object.entries(row)
          .filter(([key]) => key !== "owner")
          .map(([key, value]) => [key, value.toString()]),
      ),
    } as const;
  } catch {
    return { status: "read-failed" } as const;
  }
}

/** Synchronous full-1 diagnostics. The session keeps its native owner validation. */
export function fullResourceSnapshot(
  api: Pick<FullSession, "state" | "registry" | "activity"> & { contract?: { profile: "full-1" | "fast-1" } },
) {
  return {
    scope: api.contract?.profile ?? ("full-1" as const),
    session: api.state,
    registries: fullCounts(() => api.registry()),
    activity: fullCounts(() => api.activity()),
  };
}
