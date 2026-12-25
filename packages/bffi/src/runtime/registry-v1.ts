// Generated loaders spread the API. Require both the original negotiated
// capabilities array and its matching ownerStats closure.
type Source = { capabilities: readonly string[]; ownerStats: () => unknown };
export interface Activity {
  registeredHandlers: bigint;
  taskErrors: bigint;
  streamItemErrors: bigint;
  streamProducerErrors: bigint;
  polling?: () => bigint;
}

type Reader = { activity?: Activity; stats: Source["ownerStats"]; read?: () => BigUint64Array };
let readers: WeakMap<Source["capabilities"], Reader> | undefined;

export function bindRegistry(api: Source, read?: Reader["read"], activity?: Activity) {
  (readers ??= new WeakMap()).set(api.capabilities, { stats: api.ownerStats, read, activity });
}

export type RegistrySnapshot =
  | {
      status: "unavailable";
      reason: "no-owner" | "not-enabled" | "missing-companion" | "retired" | "read-failed";
    }
  | {
      status: "available";
      scope: "owner-v1";
      classInstances: string;
      taskHandles: string;
      streamHandles: string;
      pushWakeSlots: string;
      callbacks: null;
      callbackReason: "no-owner-registry";
    };

export function readRegistry(api: Source | undefined, state: string): RegistrySnapshot {
  if (state === "error") return { status: "unavailable", reason: "read-failed" };
  if (!api || state === "unavailable") return { status: "unavailable", reason: "no-owner" };
  if (state === "closed") return { status: "unavailable", reason: "retired" };
  const binding = readers?.get(api.capabilities);
  if (!binding) return { status: "unavailable", reason: "not-enabled" };
  if (!binding.read) return { status: "unavailable", reason: "missing-companion" };
  try {
    if (binding.stats === api.ownerStats) {
      const [, classes, tasks, streams, wakes] = binding.read();
      if (
        classes !== undefined &&
        tasks !== undefined &&
        streams !== undefined &&
        wakes !== undefined &&
        wakes <= streams
      )
        return {
          status: "available",
          scope: "owner-v1",
          classInstances: String(classes),
          taskHandles: String(tasks),
          streamHandles: String(streams),
          pushWakeSlots: String(wakes),
          callbacks: null,
          callbackReason: "no-owner-registry",
        };
    }
  } catch {
    // Do not surface transport errors or identifiers in the report.
  }
  return { status: "unavailable", reason: "read-failed" };
}

export type ActivitySnapshot =
  | { status: "unavailable"; reason: "no-owner" | "not-enabled" | "read-failed" }
  | {
      status: "available";
      scope: "owner-v1";
      pollingFutures: string | null;
      pollingStatus: "available" | "retired" | "missing-companion" | "read-failed";
      registeredHandlers: string;
      taskErrors: string;
      streamItemErrors: string;
      streamProducerErrors: string;
    };

export function readActivity(api: Source | undefined, state: string): ActivitySnapshot {
  if (!api || state === "unavailable") return { status: "unavailable", reason: "no-owner" };
  const reader = readers?.get(api.capabilities);
  if (state === "error" || (reader && reader.stats !== api.ownerStats))
    return { status: "unavailable", reason: "read-failed" };
  const activity = reader?.activity;
  if (!activity) return { status: "unavailable", reason: "not-enabled" };
  const counts = {
    registeredHandlers: String(activity.registeredHandlers),
    taskErrors: String(activity.taskErrors),
    streamItemErrors: String(activity.streamItemErrors),
    streamProducerErrors: String(activity.streamProducerErrors),
  };
  const base = { status: "available", scope: "owner-v1", ...counts } as const;
  if (state === "closed") return { ...base, pollingFutures: null, pollingStatus: "retired" };
  if (!activity.polling) return { ...base, pollingFutures: null, pollingStatus: "missing-companion" };
  try {
    return { ...base, pollingFutures: String(activity.polling()), pollingStatus: "available" };
  } catch {
    return { ...base, pollingFutures: null, pollingStatus: "read-failed" };
  }
}
