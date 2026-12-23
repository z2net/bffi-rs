export type Stage =
  | "sync.call"
  | "async.attach"
  | "async.reject"
  | "stream.item"
  | "stream.next"
  | "stream.producer"
  | "wire.decode";
export type Category = "typed" | "framework" | "timeout" | "cancelled" | "resource" | "transport";

export class NativeErrorV2<P extends unknown[] = bigint[]> extends Error {
  readonly detailLevel: "typed" | "framework";
  readonly detailUnavailable: boolean;
  readonly secondaryReason?: string;
  readonly diagnostic?: { reason: string; path: string; limit?: bigint; observed?: bigint };
  readonly nativeStack?: string;
  constructor(
    readonly moduleId: string,
    readonly code: number,
    readonly stage: Stage,
    readonly category: Category,
    name: string,
    message: string,
    readonly errorId?: string,
    readonly payload?: P,
    cause?: Error,
    diagnostic?: NativeErrorV2["diagnostic"],
    missing = false,
  ) {
    super(message, { cause });
    this.name = name;
    this.diagnostic = diagnostic;
    this.detailLevel = category === "typed" ? "typed" : "framework";
    this.detailUnavailable = missing || code === 18;
    if (missing) this.secondaryReason = "storage-unavailable";
  }
}
